import { expect, it, vi } from 'vitest';
import { ConversationService } from '../src/intelligence/conversation.service.js';

it('rejects a direct shopper run when the published storefront disables it', async () => {
  const storeId = '00000000-0000-4000-8000-000000000001';
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('pg_roles')) return { rows: [{ unsafe: false }] };
    if (sql.includes('FROM storefront_configs')) return { rows: [{ config_id: storeId, revision: 1, status: 'active', config: { name: 'Maison', locale: 'fr', shopperEnabled: false }, created_at: new Date() }] };
    return { rows: [], command: sql === 'COMMIT' ? 'COMMIT' : undefined };
  });
  const release = vi.fn();
  const pool = { connect: async () => ({ query, release }) };
  const enforce = vi.fn();
  const service = new ConversationService({ getPool: () => pool } as never, {} as never, {} as never, {} as never, undefined, { enforce } as never);
  await expect(service.startRun({ storeId } as never, {} as never, {} as never, 'conversation', {})).rejects.toThrow('PERSONAL_SHOPPER_DISABLED');
  expect(enforce).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalled();
});
