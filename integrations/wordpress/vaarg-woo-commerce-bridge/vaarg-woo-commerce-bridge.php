<?php
/**
 * Plugin Name:       VAARG WooCommerce Checkout Bridge
 * Description:       Hands a WooCommerce Store API cart to the native WooCommerce checkout without exposing the Store API cart token to the shopper.
 * Version:           1.1.0
 * Requires PHP:      8.0
 * Requires at least: 6.0
 * WC requires at least: 11.3
 * WC tested up to:  11.3
 * Text Domain:       vaarg
 *
 * VAARG keeps the Store API cart token server-side (it is a bearer credential).
 * This bridge exchanges it, server to server, for a WooCommerce cart-link
 * token: a copy-only token that WooCommerce itself accepts in the "session"
 * query argument to restore the cart in the shopper's browser session.
 */

declare(strict_types=1);

defined( 'ABSPATH' ) || exit;

final class VAARG_WooCommerce_Checkout_Bridge {
	private const REST_NAMESPACE = 'vaarg/v1';
	private const REST_ROUTE     = '/checkout-session';
	private const BRIDGE_ROUTE   = '/bridge';
	private const TOKEN_CLASS    = '\\Automattic\\WooCommerce\\StoreApi\\Utilities\\CartTokenUtils';
	private const VERSION        = '1.1.0';
	/** The cart-link token helpers (and therefore the bridge) need WooCommerce 11.3. */
	public const MIN_WC_VERSION  = '11.3';

	public static function init(): void {
		add_action( 'rest_api_init', array( self::class, 'register_routes' ) );
		add_action( 'admin_notices', array( self::class, 'admin_notice' ) );
	}

	public static function register_routes(): void {
		register_rest_route(
			self::REST_NAMESPACE,
			self::BRIDGE_ROUTE,
			array(
				'methods'             => 'GET',
				'callback'            => array( self::class, 'bridge_info' ),
				'permission_callback' => array( self::class, 'authenticate' ),
			)
		);
		register_rest_route(
			self::REST_NAMESPACE,
			self::REST_ROUTE,
			array(
				'methods'             => 'POST',
				'callback'            => array( self::class, 'create_checkout_session' ),
				'permission_callback' => array( self::class, 'authenticate' ),
				'args'                => array(
					'cart_token' => array(
						'type'     => 'string',
						'required' => true,
					),
				),
			)
		);
	}

	/**
	 * Bridge health and compatibility report. VAARG reads this endpoint to know
	 * whether the checkout handoff is usable before advertising it.
	 */
	public static function bridge_info(): WP_REST_Response {
		$wc_version     = defined( 'WC_VERSION' ) ? (string) WC_VERSION : '';
		$cart_supported = class_exists( self::TOKEN_CLASS )
			&& method_exists( self::TOKEN_CLASS, 'get_cart_link_token' )
			&& method_exists( self::TOKEN_CLASS, 'get_cart_link_customer_id' );
		$wc_supported   = '' !== $wc_version && version_compare( $wc_version, self::MIN_WC_VERSION, '>=' );
		return new WP_REST_Response(
			array(
				'bridge_version'      => self::VERSION,
				'wc_version'          => $wc_version,
				'php_version'         => PHP_VERSION,
				'min_wc_version'      => self::MIN_WC_VERSION,
				'cart_link_supported' => $cart_supported,
				'compatible'          => $cart_supported && $wc_supported,
			),
			200
		);
	}

	public static function admin_notice(): void {
		if ( class_exists( self::TOKEN_CLASS ) && function_exists( 'wc_get_checkout_url' ) ) {
			return;
		}
		echo '<div class="notice notice-error"><p>' . esc_html__( 'VAARG WooCommerce Checkout Bridge requires WooCommerce 11.3 or newer.', 'vaarg' ) . '</p></div>';
	}

	/**
	 * WooCommerce REST API key authentication: hashed consumer key lookup and a
	 * constant-time secret comparison, exactly like the WooCommerce REST API.
	 */
	public static function authenticate( WP_REST_Request $request ) {
		$credentials = self::basic_auth( $request );
		if ( null === $credentials ) {
			return new WP_Error( 'vaarg_checkout_unauthorized', 'WooCommerce API key required.', array( 'status' => 401 ) );
		}

		global $wpdb;
		$row = $wpdb->get_row(
			$wpdb->prepare(
				"SELECT key_id, user_id, permissions, consumer_secret FROM {$wpdb->prefix}woocommerce_api_keys WHERE consumer_key = %s LIMIT 1",
				wc_api_hash( $credentials[0] )
			)
		);

		if ( ! $row || ! hash_equals( (string) $row->consumer_secret, $credentials[1] ) ) {
			return new WP_Error( 'vaarg_checkout_unauthorized', 'Invalid WooCommerce API key.', array( 'status' => 401 ) );
		}
		if ( ! in_array( $row->permissions, array( 'read', 'read_write' ), true ) ) {
			return new WP_Error( 'vaarg_checkout_forbidden', 'Insufficient WooCommerce key permissions.', array( 'status' => 403 ) );
		}
		return true;
	}

	/**
	 * Exchange a Store API cart token for a native checkout URL.
	 */
	public static function create_checkout_session( WP_REST_Request $request ) {
		if ( ! class_exists( self::TOKEN_CLASS ) || ! function_exists( 'wc_get_checkout_url' ) ) {
			return new WP_Error( 'vaarg_checkout_unsupported', 'WooCommerce 11.3 or newer is required.', array( 'status' => 501 ) );
		}

		$token = (string) $request->get_param( 'cart_token' );
		if ( strlen( $token ) < 1 || strlen( $token ) > 4096 ) {
			return new WP_Error( 'vaarg_checkout_invalid_cart', 'Invalid cart token.', array( 'status' => 400 ) );
		}

		$customer_id = self::cart_customer_id( $token );
		if ( '' === $customer_id || ! method_exists( self::TOKEN_CLASS, 'get_cart_link_token' ) ) {
			return new WP_Error( 'vaarg_checkout_invalid_cart', 'Invalid cart token.', array( 'status' => 400 ) );
		}

		// A cart-link token can only copy the cart into a browser session; it is
		// not accepted as a Store API "Cart-Token".
		$link_token = call_user_func( array( self::TOKEN_CLASS, 'get_cart_link_token' ), $customer_id );
		$checkout_url = add_query_arg( 'session', $link_token, wc_get_checkout_url() );

		return new WP_REST_Response( array( 'checkout_url' => esc_url_raw( $checkout_url ) ), 200 );
	}

	/**
	 * Read the session id of a Store API cart token. The token signature is
	 * verified by WooCommerce, so tokens from another store are rejected.
	 */
	private static function cart_customer_id( string $token ): string {
		if ( method_exists( self::TOKEN_CLASS, 'get_cart_link_customer_id' ) ) {
			return (string) call_user_func( array( self::TOKEN_CLASS, 'get_cart_link_customer_id' ), $token );
		}
		$payload = call_user_func( array( self::TOKEN_CLASS, 'get_cart_token_payload' ), $token );
		return (string) ( $payload['user_id'] ?? '' );
	}

	/**
	 * @return array{0:string,1:string}|null
	 */
	private static function basic_auth( WP_REST_Request $request ) {
		$header = $request->get_header( 'authorization' );
		if ( ! is_string( $header ) || 0 !== stripos( $header, 'basic ' ) ) {
			return null;
		}
		$decoded = base64_decode( trim( substr( $header, 6 ) ), true );
		if ( ! is_string( $decoded ) || ! str_contains( $decoded, ':' ) ) {
			return null;
		}
		list( $key, $secret ) = explode( ':', $decoded, 2 );
		if ( '' === $key || '' === $secret ) {
			return null;
		}
		return array( $key, $secret );
	}
}

VAARG_WooCommerce_Checkout_Bridge::init();
