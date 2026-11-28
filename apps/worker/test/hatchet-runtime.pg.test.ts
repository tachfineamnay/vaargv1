import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  createHatchetSdkClient,
  createRealHatchetSdkDriver,
  getCatalogGeneration,
  hashToken,
  HatchetWorkflowDispatcher,
  importCatalogPage,
  issueCatalogDelegation,
  resolveHatchetSdkConfig,
  runMigrations,
  startCatalogSweep,
  type CommercePort,
} from '@vaarg/persistence';
import { Pool } from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHatchetWorkerHost, type HatchetWorkerHost } from '../src/hatchet/hatchet-worker-host.js';

const databaseUrl = process.env.FL07_HATCHET_TEST_DATABASE_URL;
const apiUrl = 'http://127.0.0.1:56619';
const hostPort = '127.0.0.1:56618';
const engineContainer = 'vaarg-fl07-unlock-engine';
const docker = promisify(execFile);
const logger = pino({ level: 'silent' });

if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== '127.0.0.1' || url.port !== '56617' || url.pathname !== '/vaarg_fl07_runtime') {
    throw new Error('FL07 Hatchet requires its dedicated loopback test database');
  }
}

it('uses the independently configured REST and gRPC addresses', () => {
  const { config } = resolveHatchetSdkConfig({
    HATCHET_CLIENT_API_URL: apiUrl,
    HATCHET_CLIENT_HOST_PORT: hostPort,
  });
  expect(config).toMatchObject({ apiUrl, hostPort });
});

(databaseUrl ? describe : describe.skip)('FL07 official Hatchet engine and PostgreSQL', () => {
  const storeId = randomUUID();
  const merchantId = randomUUID();
  const sessionId = randomUUID();
  const role = `fl07_hatchet_${storeId.replaceAll('-', '')}`;
  const password = randomUUID();
  const delegationSecret = randomUUID();
  const binding = {
    host: 'fl07.synthetic.test', storeId, country: 'FR', language: 'FR',
    currency: 'EUR', shopifyDomain: 'fl07-synthetic.myshopify.com', tokenEnv: 'FL07_SYNTHETIC',
  };
  const products = vi.fn<CommercePort['products']>();
  const collections = vi.fn<CommercePort['collections']>();
  const env = {
    HATCHET_ENABLED: 'true',
    HATCHET_CLIENT_TOKEN: process.env.FL07_HATCHET_TEST_TOKEN,
    HATCHET_CLIENT_HOST_PORT: hostPort,
    HATCHET_CLIENT_API_URL: apiUrl,
    HATCHET_CLIENT_TLS_STRATEGY: 'none',
    HATCHET_CLIENT_NAMESPACE: `fl07_${storeId.slice(0, 8)}`,
    HATCHET_WORKER_NAME: 'fl07-runtime-worker',
    HATCHET_WORKER_SLOTS: '2',
  };
  let admin: Pool;
  let pool: Pool;
  let host: HatchetWorkerHost;
  let dispatcher: HatchetWorkflowDispatcher;
  let driver: ReturnType<typeof createRealHatchetSdkDriver>;
  let supersedeBeforeImport: string | undefined;
  let workerGeneration = 0;

  const envelope = () => ({
    storeId,
    concurrencyKey: storeId,
    correlationId: randomUUID(),
    idempotencyKey: randomUUID(),
  });
  const newHost = () => createHatchetWorkerHost({
    pool,
    env: { ...env, HATCHET_WORKER_NAME: `${env.HATCHET_WORKER_NAME}-${++workerGeneration}` },
    bindings: [binding], rateClient: undefined, delegationSecret,
    readCatalogGeneration: getCatalogGeneration,
    async executeCatalogPage(scope, action, signal, generation, jobId) {
      if (action === 'start') return {
        status: 'products', completedAt: null, generation: await startCatalogSweep(pool, scope, jobId),
      };
      if (generation && generation === supersedeBeforeImport) {
        supersedeBeforeImport = undefined;
        await startCatalogSweep(pool, scope);
      }
      const page = await importCatalogPage(pool, { products, collections }, scope, signal, jobId, generation);
      return { status: page.phase, completedAt: page.completed_at, generation: page.generation };
    },
  }, logger);
  const catalogInput = (expiresAt = Date.now() + 180_000) => ({
    ...envelope(),
    country: binding.country,
    language: binding.language,
    currency: binding.currency,
    shopifyDomain: binding.shopifyDomain,
    tokenEnv: binding.tokenEnv,
    initiateNewSweep: true,
    maxPages: 1,
    maxContinuations: 1,
    delegationTicket: issueCatalogDelegation({
      host: binding.host, storeId, merchantUserId: merchantId, sessionId,
      jobId: randomUUID(), action: 'step', expiresAt,
    }, delegationSecret),
  });

  beforeAll(async () => {
    const config = resolveHatchetSdkConfig(env);
    if (config.status !== 'CONFIGURED') throw new Error(config.detail);
    await runMigrations(databaseUrl!);
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    await admin.query('INSERT INTO stores(store_id, slug, name) VALUES ($1, $2, $3)',
      [storeId, storeId, 'Synthetic FL07 Hatchet']);
    await admin.query('INSERT INTO merchant_users(merchant_user_id,store_id,email,password_hash) VALUES($1,$2,$3,$4)',
      [merchantId, storeId, `${merchantId}@synthetic.test`, 'synthetic']);
    await admin.query("INSERT INTO store_memberships(store_id,merchant_user_id,role) VALUES($1,$2,'owner')",
      [storeId, merchantId]);
    await admin.query(
      "INSERT INTO merchant_sessions(session_id,store_id,merchant_user_id,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')",
      [sessionId, storeId, merchantId, hashToken(randomUUID())],
    );
    const appUrl = new URL(databaseUrl!);
    appUrl.username = role;
    appUrl.password = password;
    pool = new Pool({ connectionString: appUrl.toString() });
    driver = createRealHatchetSdkDriver(createHatchetSdkClient(config.config));
    dispatcher = HatchetWorkflowDispatcher.fromEnv(pool, env);
  }, 60_000);

  afterAll(async () => {
    await host?.stop();
    await pool?.end();
    if (admin) {
      await admin.query('DELETE FROM stores WHERE store_id = $1', [storeId]);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  }, 60_000);

  it('retains completed runs across engine restart and executes queued work after worker restart', async () => {
    host = newHost();
    await host.start();
    expect(host.status).toBe('RUNNING');
    expect(host.registeredWorkflows).toContain('vaarg.experience.retention_cleanup');

    const input = envelope();
    const run = await dispatcher.submitWorkflow('vaarg.experience.retention_cleanup', input);
    expect(run.hatchetWorkflowRunId).toBeTruthy();
    expect((await dispatcher.submitWorkflow('vaarg.experience.retention_cleanup', input)).executionId)
      .toBe(run.executionId);
    await expect.poll(() => driver.findRunByExecutionId(run.executionId), { interval: 500, timeout: 30_000 })
      .toBe(run.hatchetWorkflowRunId);
    await expect.poll(() => driver.getRunStatus(run.hatchetWorkflowRunId!), { interval: 500, timeout: 45_000 })
      .toBe('COMPLETED');
    await host.stop();

    const { stdout } = await docker('docker', [
      'inspect', '--format', '{{index .Config.Labels "vaarg.lab"}} {{.Config.Image}}', engineContainer,
    ]);
    expect(stdout.trim()).toBe('fl07-unlock ghcr.io/hatchet-dev/hatchet/hatchet-lite:v0.114.2');
    await docker('docker', ['restart', engineContainer]);
    await expect.poll(() => driver.getRunStatus(run.hatchetWorkflowRunId!), { interval: 500, timeout: 45_000 })
      .toBe('COMPLETED');

    const queued = await dispatcher.submitWorkflow('vaarg.experience.retention_cleanup', envelope());
    expect(queued.status).toBe('submitted');
    host = newHost();
    await host.start();
    await expect.poll(() => dispatcher.getWorkflowExecution(storeId, queued.executionId), { interval: 500, timeout: 90_000 })
      .toMatchObject({ status: 'completed', resultSummary: { status: 'COMPLETED' } });
  }, 230_000);

  it('recovers a lost SDK acknowledgement from the worker lifecycle', async () => {
    const delayed = new HatchetWorkflowDispatcher(pool, {
      ...driver,
      async triggerWorkflow(name, input, metadata) {
        await driver.triggerWorkflow(name, input, metadata);
        await expect.poll(async () => {
          const result = await admin.query(
            'SELECT status FROM workflow_executions WHERE store_id=$1 AND execution_id=$2',
            [storeId, metadata.vaargExecutionId],
          );
          return result.rows[0]?.status;
        }, { interval: 500, timeout: 60_000 }).toBe('completed');
        throw new Error('SYNTHETIC_LOST_SDK_ACKNOWLEDGEMENT');
      },
    }, { status: 'READY', detail: 'Real engine with a lost local acknowledgement' });
    await expect(delayed.submitWorkflow('vaarg.experience.retention_cleanup', envelope()))
      .resolves.toMatchObject({ status: 'completed', resultSummary: { status: 'COMPLETED' } });
  }, 75_000);

  it('retries a Shopify failure and completes a generation-bound continuation', async () => {
    products.mockReset()
      .mockRejectedValueOnce(new Error('SYNTHETIC_SHOPIFY_TRANSIENT'))
      .mockResolvedValue({ items: [], nextCursor: null });
    collections.mockReset().mockResolvedValue({ items: [], nextCursor: null });
    const input = catalogInput();
    const run = await dispatcher.submitWorkflow('vaarg.catalog.sync', input);
    await expect.poll(() => dispatcher.getWorkflowExecution(storeId, run.executionId), { interval: 500, timeout: 70_000 })
      .toMatchObject({ status: 'completed', resultSummary: { status: 'COMPLETED' } });
    expect(products).toHaveBeenCalledTimes(2);
    expect(collections).toHaveBeenCalledTimes(1);
    const generation = await getCatalogGeneration(pool, binding);
    expect(generation).toBeTruthy();
    const next = await admin.query(
      'SELECT input_redacted, status FROM workflow_executions WHERE store_id=$1 AND idempotency_key=$2',
      [storeId, `${input.idempotencyKey}:cont:1`],
    );
    expect(next.rows).toEqual([expect.objectContaining({
      input_redacted: expect.objectContaining({ generation, initiateNewSweep: false }),
      status: 'completed',
    })]);
    supersedeBeforeImport = generation!;
    const superseded = await dispatcher.submitWorkflow('vaarg.catalog.sync', {
      ...catalogInput(), initiateNewSweep: false, generation: generation!, continuationIndex: 1,
    });
    await expect.poll(() => dispatcher.getWorkflowExecution(storeId, superseded.executionId), { interval: 500, timeout: 30_000 })
      .toMatchObject({ status: 'failed' });
    expect(await getCatalogGeneration(pool, binding)).not.toBe(generation);
    expect(products).toHaveBeenCalledTimes(2);
    expect(collections).toHaveBeenCalledTimes(1);
  }, 110_000);

  it('cancels a live page and persists authorization expiration without a Shopify call', async () => {
    let onAbort: (() => void) | undefined;
    products.mockReset().mockImplementation((_context, _cursor, signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          onAbort?.();
          reject(signal.reason);
        }, { once: true });
      }),
    );
    const aborted = new Promise<void>((resolve) => { onAbort = resolve; });
    const live = await dispatcher.submitWorkflow('vaarg.catalog.sync', catalogInput());
    await expect.poll(() => products.mock.calls.length, { interval: 250, timeout: 30_000 }).toBe(1);
    await expect(dispatcher.cancelWorkflowExecution(storeId, live.executionId))
      .resolves.toMatchObject({ status: 'cancelled' });
    await expect.poll(() => driver.getRunStatus(live.hatchetWorkflowRunId!), { interval: 500, timeout: 30_000 })
      .toBe('CANCELLED');
    await Promise.race([aborted, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Hatchet did not abort the running Shopify page')), 12_000).unref();
    })]);
    const expiresAt = Date.now() + 2_000;
    const expiringInput = catalogInput(expiresAt);
    await delay(Math.max(1, expiresAt - Date.now() + 25));
    const expired = await dispatcher.submitWorkflow('vaarg.catalog.sync', expiringInput);
    await expect.poll(() => dispatcher.getWorkflowExecution(storeId, expired.executionId), { interval: 500, timeout: 30_000 })
      .toMatchObject({ status: 'authorization_expired', resultSummary: { finalSyncStatus: 'authorization_expired' } });
    await expect(dispatcher.submitWorkflow('vaarg.catalog.sync', expiringInput))
      .resolves.toMatchObject({ executionId: expired.executionId, status: 'authorization_expired' });
    expect(products).toHaveBeenCalledTimes(1);
  }, 115_000);
});
