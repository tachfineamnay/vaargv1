import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  AppError,
  EventType,
  VAARG_AGUI_CUSTOM_EVENTS,
  adaptiveCompositionSchema,
  withinCompositionLimits,
  type PublishRunCompositionResult,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { lockActiveExperience, readExperienceConsent } from '../experience/experience-context.js';
import { appendAgentRunStreamEventInTransaction, hashPayloadSha256 } from './intelligence-repository.js';

export interface PublishActionProposalAtomicParams {
  storeId: string;
  sessionId: string;
  runId: string;
  proposalId?: string | undefined;
  expectedContextVersion?: number | undefined;
  idempotencyKey?: string | undefined;
}

/** Lock order: consent identity, session, run, proposal, experience revision. */
export async function publishActionProposalAtomic(
  pool: Pool,
  params: PublishActionProposalAtomicParams,
): Promise<PublishRunCompositionResult> {
  const { storeId, sessionId, runId, idempotencyKey } = params;
  const requestHash = hashPayloadSha256({
    runId,
    proposalId: params.proposalId ?? null,
    expectedContextVersion: params.expectedContextVersion ?? null,
  });
  const outcome = await scopedStoreTransaction(pool, storeId, async (client) => {
    const customerId = await lockActiveExperience(client, storeId, sessionId);
    const consent = await readExperienceConsent(client, storeId, sessionId, customerId);
    const prior = idempotencyKey ? (await client.query<{
      payload_hash: string;
      proposal_id: string;
    }>(
      `SELECT payload_hash, proposal_id FROM proposal_publications
       WHERE store_id=$1 AND session_id=$2 AND idempotency_key=$3`,
      [storeId, sessionId, idempotencyKey],
    )).rows[0] : undefined;
    if (prior && prior.payload_hash !== requestHash) {
      throw AppError.conflict('IDEMPOTENCY_KEY_CONFLICT: Publication request differs');
    }

    const run = (await client.query<{
      status: string;
      context_version: string;
      conversation_id: string;
      cancel_requested_at: Date | null;
    }>(
      `SELECT r.status, r.context_version, r.conversation_id, r.cancel_requested_at FROM agent_runs r
       JOIN conversations c ON c.store_id=r.store_id AND c.conversation_id=r.conversation_id
       WHERE r.store_id=$1 AND r.run_id=$2 AND r.session_id=$3 AND c.session_id=$3
         AND r.role='master' AND r.parent_run_id IS NULL AND r.retention_expires_at>clock_timestamp()
       FOR UPDATE OF r`,
      [storeId, runId, sessionId],
    )).rows[0];
    if (!run) throw AppError.notFound('Agent run not found');
    if (run.status !== 'completed' || run.cancel_requested_at) {
      throw AppError.conflict('RUN_NOT_COMPLETED: Proposal cannot be published');
    }

    const proposal = (await client.query<{
      proposal_id: string;
      status: string;
      context_version: string;
      expired: boolean;
      payload: unknown;
      applied_composition: unknown;
      applied_experience_revision: string | null;
    }>(
      `SELECT proposal_id, status, context_version, expires_at <= clock_timestamp() AS expired,
              payload, applied_composition, applied_experience_revision
       FROM action_proposals
       WHERE store_id=$1 AND session_id=$2 AND run_id=$3 AND conversation_id=$4
         AND proposal_type='experience_composition' AND ($5::uuid IS NULL OR proposal_id=$5)
       ORDER BY created_at DESC, proposal_id DESC LIMIT 1 FOR UPDATE`,
      [storeId, sessionId, runId, run.conversation_id, prior?.proposal_id ?? params.proposalId ?? null],
    )).rows[0];
    if (!proposal) throw AppError.notFound('COMPOSITION_PROPOSAL_NOT_FOUND');
    const proposalId = proposal.proposal_id;
    const composition = adaptiveCompositionSchema.safeParse(proposal.payload);
    if (!composition.success || composition.data.sessionId !== sessionId || !withinCompositionLimits(composition.data)) {
      throw AppError.unprocessable('INVALID_COMPOSITION_PROPOSAL');
    }
    const replayed = proposal.status === 'applied' && proposal.applied_experience_revision !== null;
    if (!replayed && !['proposed', 'pending_confirmation'].includes(proposal.status)) {
      throw AppError.conflict('PROPOSAL_NOT_PUBLISHABLE');
    }
    async function reject(code: string, forbidden = false) {
      if (!replayed) {
        await client.query(
          `UPDATE action_proposals SET status='stale', resolved_at=now(), updated_at=now()
           WHERE store_id=$1 AND proposal_id=$2`,
          [storeId, proposalId],
        );
      }
      return forbidden ? AppError.forbidden(code) : AppError.conflict(code);
    }
    if (proposal.expired) return reject('PROPOSAL_EXPIRED');
    if (composition.data.mode === 'adaptive' && !consent.personalization) {
      return reject('CONSENT_REQUIRED: Personalization consent is required', true);
    }

    const contextVersion = Number(run.context_version);
    if (params.expectedContextVersion !== undefined && params.expectedContextVersion !== contextVersion) {
      throw AppError.conflict('STALE_COMPOSITION_PROPOSAL: Expected context does not match the run');
    }
    const revision = (await client.query<{
      context_version: string; experience_revision: string; expired: boolean;
    }>(
      `SELECT context_version, experience_revision, expires_at <= clock_timestamp() AS expired
       FROM experience_revisions WHERE store_id=$1 AND session_id=$2 FOR UPDATE`,
      [storeId, sessionId],
    )).rows[0];
    if (revision?.expired || [proposal.context_version, composition.data.contextVersion,
      revision?.context_version ?? 0].some((version) => Number(version) !== contextVersion)) {
      return reject('STALE_COMPOSITION_PROPOSAL: Visitor context advanced; refresh before publishing');
    }

    if (!replayed && composition.data.experienceRevision !== Number(revision?.experience_revision ?? 0)) {
      return reject('STALE_COMPOSITION_PROPOSAL: A newer experience revision exists');
    }
    const experienceRevision = replayed
      ? Number(proposal.applied_experience_revision)
      : Number(revision?.experience_revision ?? 0) + 1;
    const applied = adaptiveCompositionSchema.parse(proposal.applied_composition ?? {
      ...composition.data, experienceRevision,
    });
    if (!replayed) {
      await client.query(
        `INSERT INTO experience_revisions
           (store_id, session_id, state, context_version, experience_revision, expires_at)
         VALUES ($1,$2,'{}',$3,$4,now()+interval '7 days')
         ON CONFLICT (store_id,session_id) DO UPDATE SET
           experience_revision=EXCLUDED.experience_revision, updated_at=now()`,
        [storeId, sessionId, contextVersion, experienceRevision],
      );
      await client.query(
        `UPDATE action_proposals SET status='applied', applied_experience_revision=$3,
           applied_composition=$4, resolved_at=now(), updated_at=now()
         WHERE store_id=$1 AND proposal_id=$2`,
        [storeId, proposalId, experienceRevision, JSON.stringify(applied)],
      );
      await client.query(
        'UPDATE agent_runs SET published_experience_revision=$3, updated_at=now() WHERE store_id=$1 AND run_id=$2',
        [storeId, runId, experienceRevision],
      );
      await client.query(
        `UPDATE messages SET structured_payload=jsonb_set(structured_payload, '{experienceRevision}', to_jsonb($3::bigint), true)
         WHERE store_id=$1 AND run_id=$2 AND role='assistant'`,
        [storeId, runId, experienceRevision],
      );
      await appendAgentRunStreamEventInTransaction(client, {
        storeId, runId, sourceKey: `publish:${proposalId}:${experienceRevision}`,
        event: {
          type: EventType.CUSTOM,
          name: VAARG_AGUI_CUSTOM_EVENTS.CONTEXT_SYNC,
          value: { sessionId, runId, proposalId, contextVersion, experienceRevision },
          timestamp: Date.now(),
        },
      });
    }

    const result = { published: true, replayed, runId, proposalId, contextVersion, experienceRevision };
    if (idempotencyKey && !prior) {
      await client.query(
        `INSERT INTO proposal_publications (store_id, publication_id, run_id, proposal_id,
           session_id, idempotency_key, payload_hash, status, experience_revision, context_version,
           result, retention_expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+interval '30 days')`,
        [storeId, randomUUID(), runId, proposalId, sessionId, idempotencyKey, requestHash,
          replayed ? 'replayed' : 'applied', experienceRevision, contextVersion, JSON.stringify(result)],
      );
    }
    return { ...result, composition: applied };
  });
  if (outcome instanceof AppError) throw outcome;
  return outcome;
}

export function proposalPublicationPayloadHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}
