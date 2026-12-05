import { integer, numeric, pgTable, text, timestamp, uuid, primaryKey } from 'drizzle-orm/pg-core';
import { stores } from './identity.js';

/**
 * VAARG 08 — tenant operational limits.
 * store_rate_limits: the request pacing applied to this store's commerce
 * provider traffic. store_ai_budgets: the monthly AI spend and call cap.
 */
export const storeRateLimits = pgTable(
  'store_rate_limits',
  {
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    requestsPerMinute: integer('requests_per_minute').notNull(),
    burst: integer('burst').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.storeId, table.provider] })],
);

export const storeAiBudgets = pgTable('store_ai_budgets', {
  storeId: uuid('store_id')
    .primaryKey()
    .references(() => stores.storeId, { onDelete: 'cascade' }),
  monthlyLimitUsd: numeric('monthly_limit_usd', { precision: 12, scale: 6 }).notNull(),
  monthlyCallLimit: integer('monthly_call_limit').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type StoreRateLimit = typeof storeRateLimits.$inferSelect;
export type StoreAiBudget = typeof storeAiBudgets.$inferSelect;
