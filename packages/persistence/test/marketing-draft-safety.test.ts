import { expect, it } from 'vitest';
import { resolveDraftGenerator } from '../src/marketing/draft-engine.js';

it('never selects synthetic marketing drafts implicitly or in production', () => {
  expect(resolveDraftGenerator({}).engine).toBe('marketing-agent');
  expect(resolveDraftGenerator({ NODE_ENV: 'production', MARKETING_DRAFT_ENGINE: 'synthetic-fixture-v1' }).engine).toBe('marketing-agent');
  expect(resolveDraftGenerator({ NODE_ENV: 'test', MARKETING_DRAFT_ENGINE: 'synthetic-fixture-v1' }).engine).toBe('synthetic-fixture-v1');
});
