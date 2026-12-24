<?php
/**
 * The calls to the GOFAST partner API.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** One HTTPS call at a time, with the key of the merchant. Nothing here writes the key or a customer's data in a log. */
final class Api {

	const TIMEOUT      = 20;
	const READ_TIMEOUT = 8; // A person may be waiting for the page.

	/**
	 * One call. A status of 0 means no answer: the call may have been received.
	 *
	 * @param string $key             The API key; '' for a public route.
	 * @param string $method          GET, POST or DELETE.
	 * @param string $path            From /v1 on.
	 * @param string $body            JSON, or ''.
	 * @param string $idempotency_key A UUID, or ''.
	 * @return array{status: int, data: array, retry_after: int, at: int}
	 */
	public static function call( $key, $method, $path, $body = '', $idempotency_key = '' ) {
		$none = array(
			'status'      => 0,
			'data'        => array(),
			'retry_after' => 0,
			'at'          => 0,
		);
		if ( 0 !== strpos( GOFAST_SITE_URL, 'https://' ) ) {
			return $none;
		}
		$headers = array( 'Accept' => 'application/json' );
		if ( '' !== $key ) {
			$headers['Authorization'] = 'Bearer ' . $key;
		}
		if ( '' !== $body ) {
			$headers['Content-Type'] = 'application/json';
		}
		if ( '' !== $idempotency_key ) {
			$headers['Idempotency-Key'] = $idempotency_key;
		}
		$args = array(
			'method'      => $method,
			'timeout'     => 'GET' === $method ? self::READ_TIMEOUT : self::TIMEOUT,
			// The key never follows a redirect to another address.
			'redirection' => 0,
			'user-agent'  => 'GOFAST-WooCommerce/' . GOFAST_PLUGIN_VERSION,
			'headers'     => $headers,
		);
		if ( '' !== $body ) {
			$args['body'] = $body;
		}
		$answer = wp_remote_request( rtrim( GOFAST_SITE_URL, '/' ) . $path, $args );
		if ( is_wp_error( $answer ) ) {
			return $none;
		}
		$data = json_decode( wp_remote_retrieve_body( $answer ), true );
		$date = strtotime( (string) wp_remote_retrieve_header( $answer, 'date' ) );
		return array(
			'status'      => (int) wp_remote_retrieve_response_code( $answer ),
			'data'        => is_array( $data ) ? $data : array(),
			'retry_after' => max( 0, (int) wp_remote_retrieve_header( $answer, 'retry-after' ) ),
			// The second the server answered, on ITS clock: what happened before is in the answer.
			'at'          => $date ? $date * 1000000 : 0,
		);
	}

	/**
	 * The first refused field of an answer, as "field:reason"; else the error code.
	 *
	 * @param array $answer An answer of call().
	 * @return string
	 */
	public static function reason( array $answer ) {
		$error = isset( $answer['data']['error'] ) && is_array( $answer['data']['error'] ) ? $answer['data']['error'] : $answer['data'];
		$field = isset( $error['fields'][0] ) && is_array( $error['fields'][0] ) ? $error['fields'][0] : array();
		if ( isset( $field['name'], $field['reason'] ) && is_string( $field['name'] ) && is_string( $field['reason'] ) ) {
			return substr( $field['name'] . ':' . $field['reason'], 0, 120 );
		}
		return isset( $error['code'] ) && is_string( $error['code'] ) ? substr( $error['code'], 0, 60 ) : 'HTTP ' . $answer['status'];
	}

	/**
	 * The names of the délégations GOFAST serves, in French; [] when they cannot be read.
	 *
	 * @return string[]
	 */
	public static function cities() {
		$cached = get_transient( 'gofast_cities' );
		if ( is_array( $cached ) ) {
			return $cached;
		}
		$answer = self::call( '', 'GET', '/v1/services' );
		$names  = array();
		if ( 200 === $answer['status'] && isset( $answer['data']['zones'] ) && is_array( $answer['data']['zones'] ) ) {
			foreach ( $answer['data']['zones'] as $zone ) {
				if ( isset( $zone['name'] ) && is_string( $zone['name'] ) ) {
					$names[] = $zone['name'];
				}
			}
			sort( $names );
		}
		// A failure is kept for a minute only, so that a page never waits for it twice.
		set_transient( 'gofast_cities', $names, $names ? 12 * HOUR_IN_SECONDS : MINUTE_IN_SECONDS );
		return $names;
	}
}
