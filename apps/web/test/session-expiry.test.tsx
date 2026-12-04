// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const sessionApi = vi.hoisted(() => ({ getSession: vi.fn(), bootstrapSession: vi.fn(), rotateSession: vi.fn(), revokeSession: vi.fn() }));
vi.mock('../src/lib/session-client', () => sessionApi);
vi.mock('../src/lib/experience-client', () => ({ bindExperienceSession: vi.fn(), cancelExperience: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

import { SessionProvider, useSession } from '../src/components/SessionProvider';
import { StorefrontError } from '../src/lib/errors';

it('stops automatic recovery when the provider returns an already expired session', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const envelope = {
    session: { sessionId: '11111111-1111-4111-8111-111111111111', expiresAt: '2020-01-01T00:00:00Z' },
    tenant: { language: 'FR' },
  };
  sessionApi.getSession.mockResolvedValue({ ok: true, data: envelope });
  sessionApi.bootstrapSession
    .mockResolvedValueOnce({ ok: true, data: envelope })
    .mockResolvedValue({ ok: false, error: new StorefrontError('network', 'unavailable') });
  function Status() { return <output>{useSession().view}</output>; }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<SessionProvider><Status /></SessionProvider>); });
    expect(sessionApi.bootstrapSession).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('expired');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
