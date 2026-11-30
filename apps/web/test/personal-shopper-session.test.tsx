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

it('blocks another shared shopper submission while a run is starting', async () => {
  const storeId = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const stamp = '2026-11-27T12:00:00.000Z';
  session.id = '00000000-0000-4000-8000-0000000000aa';
  let finish!: (response: Response) => void;
  let runRequests = 0;
  let actionRequests = 0;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/runs')) { runRequests++; return pending; }
    if (url.endsWith('/agent/actions')) { actionRequests++; return Promise.resolve(Response.json({}, { status: 503 })); }
    return Promise.resolve(Response.json({ conversation: {
      conversationId, storeId, sessionId: session.id, customerId: null, hermesSessionId: 'test',
      status: 'active', messageSeq: 1, lastContextVersion: 1, retentionExpiresAt: stamp,
      createdAt: stamp, updatedAt: stamp, closedAt: null,
    }, messages: [] }));
  }));
  const host = document.createElement('div');
  const root = createRoot(host);
  let shopper!: ReturnType<typeof usePersonalShopper>;
  try {
    await act(async () => root.render(<CompareProvider><PersonalShopperProvider><Probe action={(value) => { shopper = value; }} /></PersonalShopperProvider></CompareProvider>));
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => { first = shopper.sendPrompt('First'); second = shopper.sendPrompt('Second'); });
    expect(runRequests).toBe(1);
    expect(shopper.isStarting).toBe(true);
    await act(async () => shopper.handleA2UiAction({ version: '1.0', action: { name: 'answer_guided_question', surfaceId: 'surface', sourceComponentId: 'question', timestamp: stamp, context: {} } }));
    expect(actionRequests).toBe(0);
    expect(host.textContent).toBe('First');
    await act(async () => { finish(Response.json({ message: 'unavailable' }, { status: 503 })); await Promise.all([first, second]); });
    expect(shopper.isStarting).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('does not start a prompt while a guided reply is being submitted', async () => {
  session.id = '00000000-0000-4000-8000-0000000000aa';
  const storeId = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const stamp = '2026-11-27T12:00:00.000Z';
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  let runs = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/agent/actions')) return pending;
    if (url.endsWith('/runs')) { runs++; return Promise.resolve(Response.json({}, { status: 503 })); }
    return Promise.resolve(Response.json({ conversation: {
      conversationId, storeId, sessionId: session.id, customerId: null, hermesSessionId: 'test',
      status: 'active', messageSeq: 1, lastContextVersion: 1, retentionExpiresAt: stamp,
      createdAt: stamp, updatedAt: stamp, closedAt: null,
    }, messages: [] }));
  }));
  const host = document.createElement('div');
  const root = createRoot(host);
  let shopper!: ReturnType<typeof usePersonalShopper>;
  try {
    await act(async () => root.render(<CompareProvider><PersonalShopperProvider><Probe action={(value) => { shopper = value; }} /></PersonalShopperProvider></CompareProvider>));
    let action!: Promise<void>;
    await act(async () => { action = shopper.handleA2UiAction({ version: '1.0', action: { name: 'answer_guided_question', surfaceId: 'surface', sourceComponentId: 'question', timestamp: stamp, context: {} } }); });
    expect(shopper.isStarting).toBe(true);
    await act(async () => shopper.sendPrompt('Another message'));
    expect(runs).toBe(0);
    await act(async () => { finish(Response.json({}, { status: 503 })); await action; });
    expect(shopper.isStarting).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
