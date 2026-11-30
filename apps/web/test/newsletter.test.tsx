// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { StorefrontFooter } from '../src/components/StorefrontFooter';

it('requires explicit newsletter consent before sending an opt-in request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn(async () => Response.json({ status: 'PENDING_CONFIRMATION', confirmationIssued: true }));
  vi.stubGlobal('fetch', fetcher);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StorefrontFooter />));
    const consent = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(consent).not.toBeNull();
    expect(consent?.checked).toBe(false);
    const form = host.querySelector('form')!;
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('submits consent and reports that confirmation is pending', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn(async () => Response.json({ status: 'PENDING_CONFIRMATION', confirmationIssued: true }));
  vi.stubGlobal('fetch', fetcher);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StorefrontFooter />));
    const email = host.querySelector<HTMLInputElement>('input[type="email"]')!;
    const consent = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(email, 'visitor@example.test');
      email.dispatchEvent(new Event('input', { bubbles: true }));
      consent.click();
    });
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/marketing/optin');
    expect(JSON.parse(String(init.body))).toMatchObject({ email: 'visitor@example.test', explicitConsent: true });
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/confirm/i);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
