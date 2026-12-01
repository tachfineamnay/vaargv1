// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const cart = vi.hoisted(() => ({
  locale: 'en', identity: 'visitor', busy: false, refresh: vi.fn(),
  cart: { status: 'READY', version: 7, lines: [] },
}));
vi.mock('../src/components/CartProvider', () => ({ useOptionalCart: () => cart }));
import { CartProposals } from '../src/components/CartProposals';

it('shows the proposed terms before sending the exact confirmed payload', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const proposal = {
    proposalId: '11111111-1111-4111-8111-111111111111',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    payload: {
      expectedVersion: 7, country: 'FR', language: 'FR', currency: 'EUR',
      command: { type: 'ADD', input: {
        productId: 'gid://shopify/Product/12', variantId: 'gid://shopify/ProductVariant/34',
        quantity: 2, expectedPrice: { amount: '42.00', currencyCode: 'EUR' },
      } },
    },
  };
  const fetchStub = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ status: 'EMPTY' })
    : Response.json({ proposals: [proposal] }));
  vi.stubGlobal('fetch', fetchStub);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<CartProposals />));
    expect(host.textContent).not.toContain('No proposals are available');
    await act(async () => { host.querySelector('button')!.click(); });
    expect(host.textContent).toContain('Add a piece');
    expect(host.textContent).toContain('42.00');
    expect(host.textContent).toContain('gid://shopify/ProductVariant/34');
    expect(host.querySelector('pre')).toBeNull();
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const confirm = [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('confirm these exact'));
    expect(confirm).toBeDefined();
    await act(async () => { confirm!.click(); });
    expect(JSON.parse(String(fetchStub.mock.calls[1]?.[1]?.body))).toEqual({ proposalId: proposal.proposalId, confirmed: true, payload: proposal.payload });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  }
});
