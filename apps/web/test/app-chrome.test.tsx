// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pathname: '/products', open: false }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('../src/components/PersonalShopperProvider', () => ({ useOptionalPersonalShopper: () => ({ isOpen: state.open }) }));
vi.mock('../src/components/StorefrontHeader', () => ({ StorefrontHeader: () => <header data-testid="header" /> }));
vi.mock('../src/components/StorefrontFooter', () => ({ StorefrontFooter: () => <footer data-testid="footer" /> }));
vi.mock('../src/components/CompareTray', () => ({ CompareTray: () => <div data-testid="compare" /> }));
vi.mock('../src/components/ShopperDock', () => ({ ShopperDock: () => <aside data-testid="dock" /> }));
vi.mock('../src/components/PersonalShopperDrawer', () => ({ PersonalShopperDrawer: () => <aside data-testid="drawer" /> }));

import { AppChrome } from '../src/components/AppChrome';

function render() {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<AppChrome><p>Page content</p></AppChrome>);
  return host;
}

it('keeps the shopper available across the storefront and uses the salon composer or merchant workspace when appropriate', () => {
  state.pathname = '/products';
  state.open = false;
  let host = render();
  expect(host.querySelector('[data-testid="dock"]')?.closest('[hidden]')).toBeNull();
  expect(host.querySelector('[data-testid="header"]')).not.toBeNull();

  state.open = true;
  host = render();
  expect(host.querySelector('[data-testid="dock"]')?.closest('[hidden]')).not.toBeNull();
  expect(host.querySelector('[data-testid="drawer"]')).not.toBeNull();

  state.pathname = '/salon-prive';
  host = render();
  expect(host.querySelector('[data-testid="dock"]')).toBeNull();
  expect(host.querySelector('[data-testid="drawer"]')).not.toBeNull();

  state.pathname = '/merchant/customers';
  host = render();
  expect(host.querySelector('[data-testid="header"]')).toBeNull();
  expect(host.querySelector('[data-testid="footer"]')).toBeNull();
  expect(host.querySelector('[data-testid="dock"]')).toBeNull();
  expect(host.textContent).toContain('Page content');
});
