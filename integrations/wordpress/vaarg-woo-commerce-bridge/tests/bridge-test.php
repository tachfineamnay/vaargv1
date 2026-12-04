<?php
/**
 * Self-contained test for the VAARG WooCommerce Checkout Bridge.
 *
 * Run with: php integrations/wordpress/vaarg-woo-commerce-bridge/tests/bridge-test.php
 *
 * The harness stubs the small WordPress/WooCommerce surface the bridge uses and
 * reimplements WooCommerce's own JSON Web Token behaviour (HS256 over
 * "@" . wp_salt()), so the bridge is exercised against the real token rules.
 */

declare(strict_types=1);

namespace Automattic\WooCommerce\StoreApi\Utilities {
	final class JsonWebToken {
		public static function create( array $payload, string $secret ): string {
			$header  = self::b64( wp_json_encode_stub( array( 'alg' => 'HS256', 'typ' => 'JWT' ) ) );
			$payload = self::b64( wp_json_encode_stub( array_merge( $payload, array( 'iat' => time() ) ) ) );
			return $header . '.' . $payload . '.' . self::b64( hash_hmac( 'sha256', $header . '.' . $payload, $secret, true ) );
		}

		public static function validate( string $token, string $secret ): bool {
			$parts = explode( '.', $token );
			if ( count( $parts ) !== 3 ) {
				return false;
			}
			$expected = self::b64( hash_hmac( 'sha256', $parts[0] . '.' . $parts[1], $secret, true ) );
			return hash_equals( $expected, $parts[2] );
		}

		public static function get_parts( string $token ): object {
			$parts = explode( '.', $token );
			return (object) array(
				'header'  => json_decode( self::unb64( $parts[0] ) ),
				'payload' => json_decode( self::unb64( $parts[1] ) ),
			);
		}

		private static function b64( string $value ): string {
			return str_replace( array( '+', '/', '=' ), array( '-', '_', '' ), base64_encode( $value ) );
		}

		private static function unb64( string $value ): string {
			$value = str_replace( array( '-', '_' ), array( '+', '/' ), $value );
			return (string) base64_decode( $value . str_repeat( '=', ( 4 - strlen( $value ) % 4 ) % 4 ) );
		}
	}

	final class CartTokenUtils {
		/** Test hook: lets the harness mint a token that belongs to another store. */
		public static string $salt = '';

		public static function get_cart_token( string $customer_id ): string {
			return JsonWebToken::create(
				array( 'user_id' => $customer_id, 'exp' => time() + DAY_IN_SECONDS * 2, 'iss' => 'store-api' ),
				self::secret()
			);
		}

		public static function get_cart_link_token( string $customer_id ): string {
			return JsonWebToken::create(
				array( 'user_id' => $customer_id, 'exp' => time() + DAY_IN_SECONDS * 2, 'iss' => 'cart-link' ),
				self::secret()
			);
		}

		public static function get_cart_link_customer_id( string $token ): string {
			if ( ! JsonWebToken::validate( $token, self::secret() ) ) {
				return '';
			}
			$parts = JsonWebToken::get_parts( $token );
			if ( ! in_array( $parts->payload->iss ?? '', array( 'cart-link', 'store-api' ), true ) ) {
				return '';
			}
			return (string) ( $parts->payload->user_id ?? '' );
		}

		public static function get_cart_token_payload( string $token ): array {
			if ( ! JsonWebToken::validate( $token, self::secret() ) ) {
				return array( 'user_id' => '', 'exp' => 0, 'iss' => '' );
			}
			$parts = JsonWebToken::get_parts( $token );
			if ( 'store-api' !== ( $parts->payload->iss ?? '' ) ) {
				return array( 'user_id' => '', 'exp' => 0, 'iss' => '' );
			}
			$parts = JsonWebToken::get_parts( $token );
			return array(
				'user_id' => $parts->payload->user_id ?? '',
				'exp'     => $parts->payload->exp ?? 0,
				'iss'     => $parts->payload->iss ?? '',
			);
		}

		private static function secret(): string {
			return '@' . ( '' !== self::$salt ? self::$salt : VAARG_TEST_SALT );
		}
	}
}

namespace {
	define( 'ABSPATH', __DIR__ . '/' );
	define( 'VAARG_TEST_SALT', 'vaarg-bridge-test-salt' );
	define( 'DAY_IN_SECONDS', 86400 );

	function wp_json_encode_stub( $value ): string {
		return (string) json_encode( $value );
	}

	function wp_salt(): string {
		return VAARG_TEST_SALT;
	}

	function add_action( string $hook, $callback, int $priority = 10, int $accepted_args = 1 ): void {
		$GLOBALS['vaarg_test_hooks'][ $hook ] = $callback;
	}

	function register_rest_route( string $namespace, string $route, array $args ): void {
		$GLOBALS['vaarg_test_routes'][ $namespace . $route ] = $args;
	}

	function esc_html__( string $text ): string {
		return $text;
	}

	function esc_url_raw( string $url ): string {
		return $url;
	}

	function add_query_arg( string $key, string $value, string $url ): string {
		$separator = str_contains( $url, '?' ) ? '&' : '?';
		return $url . $separator . rawurlencode( $key ) . '=' . rawurlencode( $value );
	}

	function wc_api_hash( string $data ): string {
		return hash_hmac( 'md5', $data, 'vaarg-bridge-test-salt' );
	}

	function wc_get_checkout_url(): string {
		return 'https://woo.example/panier';
	}

	class WP_Error {
		public function __construct( public string $code, public string $message, public array $data = array() ) {}
	}

	class WP_REST_Request {
		public function __construct( private array $headers = array(), private array $params = array() ) {}

		public function get_header( string $name ): ?string {
			return $this->headers[ strtolower( $name ) ] ?? null;
		}

		public function get_param( string $name ): mixed {
			return $this->params[ $name ] ?? null;
		}
	}

	class WP_REST_Response {
		public function __construct( private array $data, private int $status = 200 ) {}

		public function get_data(): array {
			return $this->data;
		}

		public function get_status(): int {
			return $this->status;
		}
	}

	class FakeWpdb {
		public string $prefix = 'wp_';
		/** @var array<string,array{consumer_secret:string,permissions:string}> */
		public array $api_keys = array();

		public function prepare( string $sql, ...$args ): string {
			foreach ( $args as $arg ) {
				$sql = preg_replace( '/%s/', "'" . addslashes( (string) $arg ) . "'", $sql, 1 );
			}
			return $sql;
		}

		public function get_row( string $sql ): ?object {
			foreach ( $this->api_keys as $hash => $key ) {
				if ( str_contains( $sql, "'" . $hash . "'" ) ) {
					return (object) array( 'key_id' => 1, 'user_id' => 1, 'permissions' => $key['permissions'], 'consumer_secret' => $key['consumer_secret'] );
				}
			}
			return null;
		}
	}

	$wpdb = new FakeWpdb();

	require __DIR__ . '/../vaarg-woo-commerce-bridge.php';

	$failures = 0;
	$checks   = 0;
	function check( string $label, bool $condition ): void {
		global $failures, $checks;
		$checks++;
		if ( $condition ) {
			echo "ok   $label\n";
			return;
		}
		$failures++;
		echo "FAIL $label\n";
	}

	// The plugin registers its route on rest_api_init.
	$register = $GLOBALS['vaarg_test_hooks']['rest_api_init'] ?? null;
	if ( is_callable( $register ) ) {
		$register();
	}
	$route = $GLOBALS['vaarg_test_routes']['vaarg/v1/checkout-session'] ?? null;
	check( 'registers the checkout-session route', null !== $route && 'POST' === $route['methods'] );

	$consumer_key    = 'ck_synthetic';
	$consumer_secret = 'cs_synthetic';
	$wpdb->api_keys[ wc_api_hash( $consumer_key ) ] = array(
		'consumer_secret' => $consumer_secret,
		'permissions'     => 'read_write',
	);

	$bridge = 'VAARG_WooCommerce_Checkout_Bridge';

	// Authentication.
	$authorized = new WP_REST_Request(
		array( 'authorization' => 'Basic ' . base64_encode( $consumer_key . ':' . $consumer_secret ) ),
		array( 'cart_token' => 'irrelevant' )
	);
	check( 'accepts a valid WooCommerce API key', true === $bridge::authenticate( $authorized ) );

	$wrong_secret = new WP_REST_Request(
		array( 'authorization' => 'Basic ' . base64_encode( $consumer_key . ':cs_wrong' ) ),
		array( 'cart_token' => 'irrelevant' )
	);
	$rejected = $bridge::authenticate( $wrong_secret );
	check( 'rejects a wrong API secret', $rejected instanceof WP_Error && 401 === $rejected->data['status'] );

	$anonymous = new WP_REST_Request( array(), array( 'cart_token' => 'irrelevant' ) );
	$missing = $bridge::authenticate( $anonymous );
	check( 'rejects a missing API key', $missing instanceof WP_Error && 401 === $missing->data['status'] );

	// Token exchange.
	$cart_token = \Automattic\WooCommerce\StoreApi\Utilities\CartTokenUtils::get_cart_token( 't_guest_session' );
	$request    = new WP_REST_Request(
		array( 'authorization' => 'Basic ' . base64_encode( $consumer_key . ':' . $consumer_secret ) ),
		array( 'cart_token' => $cart_token )
	);
	$response = $bridge::create_checkout_session( $request );
	$body     = $response instanceof WP_REST_Response ? $response->get_data() : array();
	$url      = (string) ( $body['checkout_url'] ?? '' );

	check( 'returns a checkout url', '' !== $url );
	check( 'uses the merchant checkout page', str_starts_with( $url, 'https://woo.example/panier?' ) );
	check( 'never returns the store api cart token', ! str_contains( json_encode( $body ), $cart_token ) );

	parse_str( (string) parse_url( $url, PHP_URL_QUERY ), $query );
	$link = (string) ( $query['session'] ?? '' );
	check( 'carries a session token', '' !== $link );

	$parts    = \Automattic\WooCommerce\StoreApi\Utilities\JsonWebToken::get_parts( $link );
	$customer = \Automattic\WooCommerce\StoreApi\Utilities\CartTokenUtils::get_cart_link_customer_id( $link );
	check( 'session token is a cart-link token', 'cart-link' === ( $parts->payload->iss ?? '' ) );
	check( 'session token points at the cart session', 't_guest_session' === $customer );
	check(
		'cart-link token cannot be used as a store api token',
		'' === \Automattic\WooCommerce\StoreApi\Utilities\CartTokenUtils::get_cart_token_payload( $link )['user_id']
	);

	// A token from another store must not be accepted.
	\Automattic\WooCommerce\StoreApi\Utilities\CartTokenUtils::$salt = 'another-store-salt';
	$foreign = \Automattic\WooCommerce\StoreApi\Utilities\CartTokenUtils::get_cart_token( 't_other' );
	\Automattic\WooCommerce\StoreApi\Utilities\CartTokenUtils::$salt = '';
	$foreign_request = new WP_REST_Request(
		array( 'authorization' => 'Basic ' . base64_encode( $consumer_key . ':' . $consumer_secret ) ),
		array( 'cart_token' => $foreign )
	);
	check( 'rejects an invalid cart token', $bridge::create_checkout_session( $foreign_request ) instanceof WP_Error );

	echo "\n$checks checks, $failures failures\n";
	exit( $failures > 0 ? 1 : 0 );
}
