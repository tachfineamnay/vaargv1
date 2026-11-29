import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ErrorState } from '../src/components/ErrorState';

it('shows a friendly error and request reference without exposing internal details', () => {
  const html = renderToString(<ErrorState error={{ kind: 'internal', message: 'API_BASE_URL is not configured', requestId: 'req-synthetic' }} />);
  expect(html).not.toContain('API_BASE_URL');
  expect(html).toContain('req-synthetic');
  expect(html).toContain('data-testid="error-copy"');
});
