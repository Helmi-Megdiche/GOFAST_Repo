<?php
/**
 * Receives the status changes and the price changes GOFAST sends.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** POST /wp-json/gofast/v1/events. Open to all, so nothing is read before the signature is checked (Standard Webhooks). */
final class Webhook {

	const ROUTE_NAMESPACE = 'gofast/v1';
	const ROUTE           = '/events';
	const MAX_AGE         = 300;
	const MAX_BYTES       = 65536;
	/** PROVISIONAL: how long the id of an event is remembered, in seconds. Twice the window its signature is good for. */
	const REMEMBER = 600;
	const SEEN     = 'gofast_event_';

	/** Registers the hooks. */
	public static function hooks() {
		add_action(
			'rest_api_init',
			static function () {
				register_rest_route(
					self::ROUTE_NAMESPACE,
					self::ROUTE,
					array(
						'methods'             => 'POST',
						'callback'            => array( __CLASS__, 'receive' ),
						'permission_callback' => array( __CLASS__, 'is_signed' ),
						'show_in_index'       => false,
					)
				);
			}
		);
	}

	/**
	 * Whether GOFAST signed this exact body, less than five minutes ago.
	 *
	 * @param \WP_REST_Request $request The request.
	 * @return true|\WP_Error
	 */
	public static function is_signed( \WP_REST_Request $request ) {
		$refused   = new \WP_Error( 'gofast_signature', 'Invalid signature.', array( 'status' => 401 ) );
		$c         = Settings::connection();
		$id        = (string) $request->get_header( 'webhook-id' );
		$timestamp = (string) $request->get_header( 'webhook-timestamp' );
		$body      = $request->get_body();
		if ( ! $c || '' === $id || strlen( $body ) > self::MAX_BYTES || ! preg_match( '/^\d{1,12}$/D', $timestamp ) || abs( time() - (int) $timestamp ) > self::MAX_AGE ) {
			return $refused;
		}
		// phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions.obfuscation_base64_decode -- The secret is given in base64.
		$secret = base64_decode( substr( $c['webhook_secret'], strlen( 'whsec_' ) ), true );
		if ( ! is_string( $secret ) || strlen( $secret ) < 24 ) {
			return $refused;
		}
		// phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions.obfuscation_base64_encode -- The signature is in base64.
		$expected = 'v1,' . base64_encode( hash_hmac( 'sha256', $id . '.' . $timestamp . '.' . $body, $secret, true ) );
		$ok       = false;
		foreach ( explode( ' ', (string) $request->get_header( 'webhook-signature' ) ) as $given ) {
			$ok = hash_equals( $expected, $given ) || $ok;
		}
		return $ok ? true : $refused;
	}

	/**
	 * Takes one event, once: its id is remembered, and a second delivery of the same id is answered 200 with nothing done. An event
	 * that could not be taken is not remembered, because GOFAST sends it again under the same id.
	 *
	 * @param \WP_REST_Request $request A signed request.
	 * @return \WP_REST_Response
	 */
	public static function receive( \WP_REST_Request $request ) {
		// Hashed: the name of a transient has a limited length.
		$seen = self::SEEN . md5( (string) $request->get_header( 'webhook-id' ) );
		if ( false !== get_transient( $seen ) ) {
			return new \WP_REST_Response( array( 'taken' => false ), 200 );
		}
		$response = self::take( $request );
		if ( 200 === $response->get_status() ) {
			set_transient( $seen, 1, self::REMEMBER );
		}
		return $response;
	}

	/**
	 * Does what an event asks. Any 2xx says it was received; another answer makes GOFAST send it again.
	 *
	 * @param \WP_REST_Request $request A signed request.
	 * @return \WP_REST_Response
	 */
	private static function take( \WP_REST_Request $request ) {
		$event   = json_decode( $request->get_body(), true );
		$data    = is_array( $event ) && isset( $event['data'] ) && is_array( $event['data'] ) ? $event['data'] : array();
		$at      = is_array( $event ) ? self::micros( $event['timestamp'] ?? null ) : 0;
		$type    = is_array( $event ) ? ( $event['type'] ?? '' ) : '';
		$weighed = 'order.weight_price_changed' === $type;
		if ( ! $at || ! isset( $data['order_id'] ) || ( ! $weighed && ( 'order.status_changed' !== $type || ! isset( $data['status'] ) || ! is_string( $data['status'] ) ) ) ) {
			return new \WP_REST_Response( array( 'taken' => false ), 200 );
		}
		// GOFAST tells about every order of the company: those made elsewhere are not in this shop.
		$id = Sender::find( $data['order_id'] );
		if ( ! $id ) {
			return new \WP_REST_Response( array( 'taken' => false ), 200 );
		}
		if ( $weighed ) {
			// The event holds no price: the background queue reads the order at GOFAST.
			as_enqueue_async_action( Sender::HOOK_SYNC, array( $id, 1 ), Sender::GROUP );
			return new \WP_REST_Response( array( 'taken' => true ), 200 );
		}
		$done = Sender::locked(
			$id,
			3,
			static function ( \WC_Order $order ) use ( $data, $at ) {
				if ( $data['order_id'] === $order->get_meta( Sender::ORDER_ID ) ) {
					Sender::apply( $order, $data['status'], $at );
				}
				return true;
			}
		);
		return new \WP_REST_Response( array( 'taken' => true === $done ), null === $done ? 503 : 200 );
	}

	/**
	 * An instant of the API in microseconds, or 0.
	 *
	 * @param mixed $iso For example 2026-12-24T14:00:00.123Z.
	 * @return int
	 */
	public static function micros( $iso ) {
		if ( ! is_string( $iso ) || ! preg_match( '/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/D', $iso ) ) {
			return 0;
		}
		$date = date_create_immutable( $iso );
		return $date ? $date->getTimestamp() * 1000000 + (int) $date->format( 'u' ) : 0;
	}
}
