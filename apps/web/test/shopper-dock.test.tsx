// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ShopperDock } from '../src/components/ShopperDock';

const state = vi.hoisted(() => ({ view: 'active', isStreaming: false, send: vi.fn(), open: vi.fn(), toggle: vi.fn() }));
vi.mock('../src/components/PersonalShopperProvider', () => ({ useOptionalPersonalShopper: () => ({ isOpen: false, isStreaming: state.isStreaming, sendPrompt: state.send, open: state.open, toggle: state.toggle }) }));
vi.mock('../src/components/SessionProvider', () => ({ useOptionalSession: () => ({ view: state.view }) }));
vi.mock('../src/components/useCommerceI18n', () => ({ useCommerceI18n: () => ({ t: (key: string) => key }) }));

it('keeps a draft without an active session and submits once through the shared shopper when active', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.view = 'loading';
  let finish!: () => void;
  state.send.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ShopperDock />));
    const input = host.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'A gift');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(state.send).not.toHaveBeenCalled();
    expect(input.value).toBe('A gift');
    state.view = 'active';
    await act(async () => root.render(<ShopperDock />));
    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send).toHaveBeenCalledWith('A gift');
    expect(state.open).toHaveBeenCalled();
    await act(async () => finish());
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  }
});
