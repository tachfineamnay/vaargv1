import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('loads the built persistence package from the compiled API CommonJS runtime', () => {
  expect(() => execFileSync(process.execPath, ['-e', "require('@vaarg/persistence')"], { cwd: process.cwd(), stdio: 'pipe' })).not.toThrow();
  // The package loads the whole persistence module graph: on a loaded machine
  // that takes minutes, not seconds.
}, 240_000);

it('constructs the compiled API module graph with required providers', () => {
  const script = "require('reflect-metadata'); const {NestFactory}=require('@nestjs/core'); const {FastifyAdapter}=require('@nestjs/platform-fastify'); const {AppModule}=require('./dist/app.module.js'); NestFactory.create(AppModule,new FastifyAdapter(),{logger:false,abortOnError:false}).then(app=>app.close()).catch(()=>process.exitCode=1)";
  expect(() => execFileSync(process.execPath, ['-e', script], { cwd: process.cwd(), stdio: 'pipe', timeout: 90000, env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1:1/synthetic', VALKEY_URL: 'redis://127.0.0.1:1', STOREFRONT_BINDINGS_JSON: '[]', HERMES_ENABLED: 'false', HATCHET_ENABLED: 'false' } })).not.toThrow();
}, 240_000);
