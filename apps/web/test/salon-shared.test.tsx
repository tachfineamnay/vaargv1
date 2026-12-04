// @vitest-environment jsdom
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { PersonalShopperDrawer } from '../src/components/PersonalShopperDrawer';
const state = vi.hoisted(() => ({ isOpen: false, enabled: true }));
vi.mock('../src/components/SessionProvider', () => ({ useOptionalSession: () => ({ view: 'active', session: { sessionId: 'session' } }) }));
vi.mock('../src/components/PersonalShopperProvider', () => ({ useOptionalPersonalShopper: () => state.enabled ? ({
  isOpen: state.isOpen, isStreaming: false, messages: [{ sequence: 1, messageId: '1', role: 'assistant', content: 'Shared conversation' }],
  streamingText: '', activeSteps: [], proposals: [], a2uiMessages: [], close: vi.fn(),
}) : null }));
it('shows the shared conversation in the salon and leaves the drawer as the only composer when opened', () => {
  state.isOpen = false;
  expect(renderToString(<PersonalShopperDrawer embedded />)).toContain('Shared conversation');
  expect(renderToString(<PersonalShopperDrawer />)).toBe('');
  state.isOpen = true;
  expect(renderToString(<PersonalShopperDrawer embedded />)).toBe('');
  expect(renderToString(<PersonalShopperDrawer />)).toContain('Shared conversation');
});

it('keeps the catalog accessible when the shopper is disabled', () => {
  state.enabled = false;
  const html = renderToString(<PersonalShopperDrawer embedded />);
  expect(html).toContain('href="/products"');
  expect(html).toContain('currently unavailable');
  state.enabled = true;
});
