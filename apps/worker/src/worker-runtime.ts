import pino from 'pino';
import { Redis } from 'ioredis';
import { createDb, executeCatalogStep, loadStorefrontBindings, resolveMerchantSessionId, resolveStorefrontBindingForHost, withStoreContext } from '@vaarg/persistence';
import { WorkerDependencies, type DependencyReport } from './infra/dependencies.js';
import { loadWorkerConfiguration } from './infra/worker-config.js';
import { JobRunner } from './jobs/job-runner.js';
import { createCatalogJob } from './jobs/catalog-job.js';
import { createEmbeddingJob } from './jobs/embedding-job.js';
import { createHatchetWorkerHost, type HatchetWorkerHost } from './hatchet/hatchet-worker-host.js';

export interface WorkerRuntime {
  logger: pino.Logger;
  dependencies: WorkerDependencies;
  runner: JobRunner;
  hatchet: HatchetWorkerHost;
  report(): Promise<DependencyReport>;
  shutdown(): Promise<void>;
}

export async function createWorkerRuntime(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkerRuntime> {
  const configuration = loadWorkerConfiguration(env);
  const logger = pino({
    level: configuration.app.logLevel,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: ['*.apiKey', '*.api_key', '*.token', '*.password'],
      censor: '[redacted]',
    },
  });

  const dependencies = new WorkerDependencies(configuration, logger);
  const report = await dependencies.check();
  logger.info(report, 'Worker dependency readiness');

  const bindings = loadStorefrontBindings(env);
  const delegationSecret = env.CATALOG_JOB_SIGNING_SECRET;
  if (delegationSecret && delegationSecret.length < 32) throw new Error('INVALID_CATALOG_JOB_SIGNING_SECRET');
  if (!delegationSecret) logger.warn('Catalog job delegation is not configured');
  // No keyPrefix: all worker and CLI instances share the same store pacing key.
  // The limiter is created whenever Valkey is configured: merchant-managed
  // stores have no static binding but still need request pacing.
  const rateClient = new Redis(configuration.valkey.url, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 5000 });
  rateClient.on('error', () => undefined);
  const pool = dependencies.database.getPool();
  const jobs = delegationSecret ? [createCatalogJob(bindings, delegationSecret,
    async (binding, merchantUserId, sessionId) => { const identity = await withStoreContext(createDb(pool), binding.storeId, tx => resolveMerchantSessionId(tx, binding.storeId, sessionId)); return identity?.merchantUserId === merchantUserId ? identity : null; },
    (binding, action, signal, jobId) => executeCatalogStep(pool, rateClient, binding, env, action, signal, jobId),
    (host) => resolveStorefrontBindingForHost(pool, host, bindings),
  )] : [];
  // Embeddings maintenance is registered unconditionally (FL05): without a
  // provider key the job reports NOT_CONFIGURED and performs no paid work.
  jobs.push(createEmbeddingJob(dependencies.database.getPool(), env));
  const runner = new JobRunner(jobs, logger);
  // FL09: prefixed Valkey connection (same prefix as the API) used only to
  // invalidate experience/customer-memory cache entries after erasure,
  // withdrawal and consolidation. Valkey is never authoritative.
  const cacheValkey = dependencies.valkey.getClient();
  const hatchet = createHatchetWorkerHost(
    {
      pool: dependencies.database.getPool(),
      env,
      bindings,
      delegationSecret,
      rateClient,
      cacheClient: {
        eval: (script, keys, ...args) => cacheValkey.eval(script, keys, ...args),
        get: (key) => cacheValkey.get(key),
        set: (key, value, _mode, ttl) => cacheValkey.set(key, value, 'EX', ttl),
        del: (key) => cacheValkey.del(key),
      },
    },
    logger,
  );

  return {
    logger,
    dependencies,
    runner,
    hatchet,
    report: () => dependencies.check(),
    shutdown: async () => {
      logger.info('Worker shutting down');
      await hatchet.stop();
      rateClient?.disconnect();
      await dependencies.close();
    },
  };
}

