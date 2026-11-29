import { expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { dispatchRecipientsBatch, resendUnknownIdempotent, type DispatchRuntime } from '../src/marketing/dispatch.js';

it('blocks sends before database admission when no unsubscribe issuer exists', async () => {
  const send = vi.fn();
  const runtime = {
    emailPort: { send, idempotencyRetentionHours: 24 },
    fromAddress: 'test@synthetic.test',
    unsubscribeBaseUrl: 'https://synthetic.test/api/marketing/unsubscribe',
    renderRecipientEmail: vi.fn(),
  } as unknown as DispatchRuntime;
  const pool = {} as Pool;
  expect(await dispatchRecipientsBatch(pool, '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 1, { limit: 1, runtime })).toMatchObject({ blockedReason: 'UNSUBSCRIBE_UNAVAILABLE', remaining: true });
  expect(await resendUnknownIdempotent(pool, '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 1, 'customer', runtime)).toMatchObject({ state: 'RECONCILIATION_REQUIRED' });
  const localRuntime = { ...runtime, issueUnsubscribeToken: vi.fn(), unsubscribeBaseUrl: 'https://localhost/api/marketing/unsubscribe' };
  expect(await dispatchRecipientsBatch(pool, '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 1, { limit: 1, runtime: localRuntime })).toMatchObject({ blockedReason: 'UNSUBSCRIBE_UNAVAILABLE' });
  expect(send).not.toHaveBeenCalled();
});
