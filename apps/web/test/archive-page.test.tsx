import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'synthetic.example' }) }));
const forward = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/transport', () => ({ forwardRequest: forward }));
import CoffreArchivesPage from '../src/app/coffre-archives/page';
import { CompareProvider } from '../src/components/CompareProvider';
import { productListFixture } from './support/stub-api';

it('renders only validated catalog search matches for gift and personalization examples', async () => {
  forward.mockResolvedValue({ status: 200, body: JSON.stringify({
    status: 'DEGRADED_LEXICAL', catalogStatus: 'STALE', mode: 'lexical', query: 'catalog',
    items: productListFixture().items, nextCursor: null,
    provenance: { channels: ['fts'], embedding: null, rrfK: 60, candidatePool: 100 },
    completedAt: '2026-11-20T12:00:00.000Z', generatedAt: '2026-11-27T10:00:00.000Z',
  }) });
  const html = renderToString(<CompareProvider>{await CoffreArchivesPage()}</CompareProvider>);
  expect(forward.mock.calls.filter(([request]) => request.path.startsWith('/v1/experience/catalog-search'))).toHaveLength(2);
  expect(forward.mock.calls.map(([request]) => request.path).join(' ')).toContain('coffret+cadeau');
  expect(forward.mock.calls.map(([request]) => request.path).join(' ')).toContain('personnalisation');
  expect(html).toContain('data-testid="product-card"');
  expect(html).not.toContain('Concorde Centenaire');
});
