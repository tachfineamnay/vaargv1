import type { PoolClient } from 'pg';
import { expect, it } from 'vitest';
import { buildCustomerDataExportTx } from '../src/customer/privacy.js';

it('does not overlap queries on the transaction client when exporting customer data', async () => {
  let active = false;
  let overlaps = 0;
  const client = {
    async query(sql: string) {
      if (active) overlaps += 1;
      active = true;
      await new Promise((resolve) => setTimeout(resolve, 1));
      active = false;
      return { rows: sql.includes('FROM customers WHERE') ? [{ customer_id: 'c', external_id: null, status: 'active', created_at: new Date(0) }] : [] };
    },
  } as unknown as PoolClient;
  const result = await buildCustomerDataExportTx(client, 'store', 'customer');
  expect(result.customer.customerId).toBe('c');
  expect(overlaps).toBe(0);
});
