// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CompareProvider } from '../src/components/CompareProvider';
import { PersonalShopperProvider, usePersonalShopper } from '../src/components/PersonalShopperProvider';

const session = vi.hoisted(() => ({ id: '00000000-0000-4000-8000-0000000000aa' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('../src/components/SessionProvider', () => ({
  useOptionalSession: () => ({ view: 'active', session: { sessionId: session.id } }),
}));

function Probe({ action }: { action: (shopper: ReturnType<typeof usePersonalShopper>) => void }) {
  const shopper = usePersonalShopper();
  action(shopper);
  return <output>{shopper.messages.map((message) => message.content).join(',')}</output>;
}

it('clears private A state and aborts a pending turn when active session rotates directly to B', async () => {
  const a = session.id;
  const b = '00000000-0000-4000-8000-0000000000bb';
  const storeId = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const stamp = '2026-11-27T12:00:00.000Z';
  let signal: AbortSignal | null | undefined;
  let finishTurn!: (response: Response) => void;
  const pendingTurn = new Promise<Response>((resolve) => { finishTurn = resolve; });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/runs')) {
      signal = init?.signal;
      return pendingTurn;
    }
    if (session.id === b) return Promise.resolve(Response.json({ conversation: null }));
    return Promise.resolve(Response.json({
      conversation: {
        conversationId, storeId, sessionId: a, customerId: null, hermesSessionId: 'test',
        status: 'active', messageSeq: 1, lastContextVersion: 1, retentionExpiresAt: stamp,
        createdAt: stamp, updatedAt: stamp, closedAt: null,
      },
      messages: [],
    }));
  }));
  const host = document.createElement('div');
  const root = createRoot(host);
  let shopper!: ReturnType<typeof usePersonalShopper>;
  const render = () => root.render(<CompareProvider><PersonalShopperProvider>
    <Probe action={(value) => { shopper = value; }} />
  </PersonalShopperProvider></CompareProvider>);
  try {
    await act(async () => render());
    let turning!: Promise<void>;
    await act(async () => { turning = shopper.sendPrompt('private A prompt'); });
    expect(host.textContent).toBe('private A prompt');
    session.id = b;
    await act(async () => render());
    expect(host.textContent).toBe('');
    expect(shopper.conversation).toBeNull();
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      finishTurn(Response.json({ message: 'old A response' }, { status: 500 }));
      await turning;
    });
    expect(shopper.errorBanner).toBeNull();
    expect(shopper.activeRunId).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
