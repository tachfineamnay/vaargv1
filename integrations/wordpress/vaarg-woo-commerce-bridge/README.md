# VAARG WooCommerce Checkout Bridge

Minimal WordPress plugin that lets a VAARG headless storefront hand a WooCommerce
Store API cart to the **native WooCommerce checkout**.

## Why it exists

The WooCommerce Store API returns a `Cart-Token`: a bearer credential that
identifies the shopper's cart session ([official docs](https://developer.woocommerce.com/docs/store-api/cart-tokens/)).
VAARG keeps that token server-side inside its encrypted, provider-bound cart
reference, so it must never be placed in a shopper URL.

WooCommerce restores a cart into a browser session through the `session` query
argument. A *cart-link* token may be used there; unlike a `Cart-Token` it can
only copy the cart and cannot read cart contents through the Store API. This
bridge mints that copy-only token for VAARG.

## Install

1. Copy `vaarg-woo-commerce-bridge.php` into `wp-content/plugins/vaarg-woo-commerce-bridge/`.
2. Activate **VAARG WooCommerce Checkout Bridge** in the WordPress admin.
3. Requirements: WooCommerce 11.3 or newer, PHP 8.0 or newer.

No extra configuration is required: the bridge authenticates VAARG with the
WooCommerce REST API key pair that is already stored in VAARG (Merchant Studio →
Connections → WooCommerce).

## Endpoint

`POST https://<store>/wp-json/vaarg/v1/checkout-session`

* `Authorization: Basic base64(<consumer_key>:<consumer_secret>)`
* Body: `{ "cart_token": "<store api cart token>" }`
* Response: `{ "checkout_url": "https://<store>/checkout?session=<cart link token>" }`

The returned URL is the merchant's own checkout page (WooCommerce resolves the
configured checkout slug). Opening it clones the Store API cart into the
shopper's WooCommerce session and shows the native checkout form.

## Behaviour

* The bridge never returns the Store API cart token, and never writes to the
  store.
* Only guest sessions are transferable; a logged-in shopper keeps their own
  WooCommerce session.
* Failed or expired tokens are rejected with HTTP 400/401.

## Tests

```sh
php integrations/wordpress/vaarg-woo-commerce-bridge/tests/bridge-test.php
```

The harness stubs the WordPress/WooCommerce surface the bridge uses and
reimplements WooCommerce's own JSON Web Token rules, then checks route
registration, key authentication, the token exchange, and that the returned
session token is a copy-only cart-link token that never leaks the Store API
bearer token.
