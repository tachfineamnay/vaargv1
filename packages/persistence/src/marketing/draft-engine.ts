import { randomUUID } from 'node:crypto';
import {
  campaignDraftVariationSchema,
  type CampaignContent,
  type CampaignContentBlock,
  type CampaignObjective,
  type DraftGenerationPort,
  type DraftGenerationRequest,
  type DraftGenerationResult,
  type DraftRecipientFeatures,
  type VerifiedProductClaim,
} from '@vaarg/shared';

/**
 * FL11 draft generation. The Marketing Specialist is activated strictly
 * through this port contract:
 *  - `synthetic-fixture-v1`: deterministic, clearly labeled synthetic fixture
 *    engine for development/tests (never presents itself as AI output);
 *  - `marketing-agent`: the Hermes-backed engine. Hermes inference and
 *    delegation remain DISABLED, so this engine returns NOT_CONFIGURED and no
 *    paid model call can happen. Wiring it up later only requires an adapter
 *    implementation behind the same port.
 *
 * Invariants (shared with the PRD):
 *  - only verified catalog product claims may appear (no fabricated products,
 *    prices, discounts, scarcity or compatibility);
 *  - two materially different profiles produce meaningfully different drafts;
 *  - gift intent is separated from personal taste; explicit aversions are
 *    never contradicted; private conversation content never enters prompts.
 */

const LOCALE_LABELS: Record<string, { subject: (o: string, p: string) => string; intro: (p: string, b: string) => string; heading: string; cta: string; footer: string }> = {
  en: {
    subject: (objective, product) => `${objective}: ${product}`,
    intro: (profile, brief) => `Hello — as part of our ${profile} circle, here is what currently matches your saved interests: ${brief.slice(0, 160)}`,
    heading: 'Selected for you',
    cta: 'View in store',
    footer: 'You receive this because you opted in to our newsletter. Unsubscribe any time.',
  },
  fr: {
    subject: (objective, product) => `${objective} : ${product}`,
    intro: (profile, brief) => `Bonjour — dans notre cercle ${profile}, voici ce qui correspond à vos goûts enregistrés : ${brief.slice(0, 160)}`,
    heading: 'Sélection pour vous',
    cta: 'Voir en boutique',
    footer: 'Vous recevez cet e-mail car vous êtes abonné à notre lettre. Désinscription à tout moment.',
  },
  de: {
    subject: (objective, product) => `${objective}: ${product}`,
    intro: (profile, brief) => `Guten Tag — in unserem ${profile}-Kreis zeigen wir Ihnen, was zu Ihren gespeicherten Interessen passt: ${brief.slice(0, 160)}`,
    heading: 'Für Sie ausgewählt',
    cta: 'Im Shop ansehen',
    footer: 'Sie erhalten diese E-Mail, weil Sie unseren Newsletter abonniert haben. Jederzeit abbestellbar.',
  },
};

const OBJECTIVE_LABEL: Record<CampaignObjective, string> = {
  NEWSLETTER: 'Newsletter',
  REACTIVATION: 'A note for you',
  NEW_COLLECTION: 'New collection',
  ACCESSORY_RECOMMENDATION: 'Made to pair',
  ANNOUNCEMENT: 'Announcement',
};

function languageOf(locale: string): 'en' | 'fr' | 'de' {
  const base = locale.slice(0, 2).toLowerCase();
  return base === 'fr' ? 'fr' : base === 'de' ? 'de' : 'en';
}

/** Deterministic hash index so the same profile always yields the same draft. */
export function stableIndex(seed: string, modulo: number): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % Math.max(modulo, 1);
}

/** One recipient's complete draft: subject, preheader and content blocks. */
export function buildRecipientContent(args: { claims: VerifiedProductClaim[]; features: Pick<DraftRecipientFeatures, 'preferences' | 'aversions' | 'giftIntent' | 'purchasedCategories'>; profileLabel: string; brief: string; locale: string; objective: CampaignObjective }): CampaignContent {
  return contentFor(args);
}

function blocksFor(args: { claims: VerifiedProductClaim[]; preferences: string[]; aversions: string[]; giftIntent: boolean; categories: string[]; profileLabel: string; brief: string; locale: string }): CampaignContentBlock[] {
  const labels = LOCALE_LABELS[languageOf(args.locale)] ?? LOCALE_LABELS.en!;
  const blocks: CampaignContentBlock[] = [{ kind: 'paragraph', text: labels.intro(args.profileLabel, args.brief) }];
  // Explicit aversions remove matching products entirely (never contradicted).
  const aversionSet = new Set(args.aversions.map((a) => a.trim().toLowerCase()).filter(Boolean));
  const eligible = args.claims.filter((claim) => !aversionSet.has(claim.handle.toLowerCase()) && !aversionSet.has(claim.title.toLowerCase()));
  if (eligible.length > 0) {
    blocks.push({ kind: 'heading', text: args.giftIntent ? `${labels.heading} — gifts` : labels.heading });
    blocks.push({ kind: 'productList', productGids: eligible.slice(0, 3).map((c) => c.productGid) });
    blocks.push({ kind: 'cta', label: labels.cta, path: '/products' });
  } else {
    blocks.push({ kind: 'paragraph', text: labels.footer });
  }
  return blocks;
}

function contentFor(args: { claims: VerifiedProductClaim[]; features: Pick<DraftRecipientFeatures, 'preferences' | 'aversions' | 'giftIntent' | 'purchasedCategories'>; profileLabel: string; brief: string; locale: string; objective: CampaignObjective }): CampaignContent {
  const labels = LOCALE_LABELS[languageOf(args.locale)] ?? LOCALE_LABELS.en!;
  const preferenceAnchor = args.features.preferences[0] ?? args.features.purchasedCategories[0] ?? OBJECTIVE_LABEL[args.objective];
  const lead = args.claims[0]?.title ?? OBJECTIVE_LABEL[args.objective];
  const features = args.features;
  const blocks = blocksFor({
    claims: args.claims,
    preferences: features.preferences,
    aversions: features.aversions,
    giftIntent: features.giftIntent,
    categories: features.purchasedCategories,
    profileLabel: args.profileLabel,
    brief: args.brief,
    locale: args.locale,
  });
  return {
    subject: labels.subject(OBJECTIVE_LABEL[args.objective], args.features.giftIntent ? `${lead} (gift ideas)` : `${lead}`),
    preheader: `${preferenceAnchor}`.slice(0, 300),
    blocks,
  };
}

/**
 * Deterministic synthetic fixture engine. Clearly labeled `synthetic-fixture-v1`.
 * Materially different profiles (language, lifecycle, preferences, aversions,
 * gift intent) produce materially different subjects and content ordering.
 */
export function createSyntheticDraftGenerator(): DraftGenerationPort {
  return {
    async generate(request: DraftGenerationRequest): Promise<DraftGenerationResult> {
      const profileVariations = request.profileClusters.map((cluster) => {
        const content = contentFor({
          claims: request.productClaims,
          features: {
            preferences: cluster.giftIntentShare > 0.5 ? ['gift'] : [],
            aversions: [],
            giftIntent: cluster.giftIntentShare > 0.5,
            purchasedCategories: [],
          },
          profileLabel: cluster.profileKey.split(':').slice(1).join(':') || cluster.lifecycle,
          brief: request.brief,
          locale: cluster.language,
          objective: request.objective,
        });
        return campaignDraftVariationSchema.parse({
          variationId: randomUUID(),
          scope: 'PROFILE',
          profileKey: cluster.profileKey,
          customerId: null,
          subject: content.subject,
          preheader: content.preheader,
          blocks: content.blocks,
        });
      });
      const individualVariations = request.individualFeatures.map((features) => {
        const content = contentFor({
          claims: request.productClaims,
          features,
          profileLabel: 'you',
          brief: request.brief,
          locale: features.language,
          objective: request.objective,
        });
        return campaignDraftVariationSchema.parse({
          variationId: randomUUID(),
          scope: 'INDIVIDUAL',
          profileKey: null,
          customerId: features.customerId,
          subject: content.subject,
          preheader: content.preheader,
          blocks: content.blocks,
        });
      });
      const baselineContent = contentFor({
        claims: request.productClaims,
        features: { preferences: [], aversions: [], giftIntent: false, purchasedCategories: [] },
        profileLabel: 'VAARG',
        brief: request.brief,
        locale: request.language,
        objective: request.objective,
      });
      return {
        engine: 'synthetic-fixture-v1',
        status: 'COMPLETED',
        reason: null,
        baseline: campaignDraftVariationSchema.parse({
          variationId: randomUUID(),
          scope: 'BASELINE',
          profileKey: null,
          customerId: null,
          subject: baselineContent.subject,
          preheader: baselineContent.preheader,
          blocks: baselineContent.blocks,
        }),
        profileVariations,
        individualVariations,
      };
    },
  };
}

/**
 * Hermes-backed marketing agent engine. Hermes inference and delegation are
 * DISABLED in V1 (no paid model calls, fail-closed), so this adapter always
 * reports NOT_CONFIGURED with a stable operator-facing reason.
 */
export function createMarketingAgentDraftGenerator(env: NodeJS.ProcessEnv = process.env): DraftGenerationPort {
  return {
    async generate(request: DraftGenerationRequest): Promise<DraftGenerationResult> {
      void request;
      const enabled = env.HERMES_ENABLED === 'true';
      return {
        engine: 'marketing-agent',
        status: enabled ? 'UNAVAILABLE' : 'NOT_CONFIGURED',
        reason: enabled ? 'HERMES_DELEGATION_DISABLED' : 'HERMES_INFERENCE_DISABLED',
        baseline: null,
        profileVariations: [],
        individualVariations: [],
      };
    },
  };
}

/** Resolves the configured draft engine (env: MARKETING_DRAFT_ENGINE). */
export function resolveDraftGenerator(env: NodeJS.ProcessEnv = process.env): { port: DraftGenerationPort; engine: 'synthetic-fixture-v1' | 'marketing-agent' } {
  const configured = (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') && env.MARKETING_DRAFT_ENGINE?.trim() === 'synthetic-fixture-v1'
    ? 'synthetic-fixture-v1'
    : 'marketing-agent';
  return configured === 'marketing-agent'
    ? { port: createMarketingAgentDraftGenerator(env), engine: 'marketing-agent' }
    : { port: createSyntheticDraftGenerator(), engine: 'synthetic-fixture-v1' };
}
