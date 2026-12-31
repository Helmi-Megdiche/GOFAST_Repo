<?php
/**
 * What the merchant chose, and the connection to GOFAST.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** Two options: the choices, and the connection (key and signing secret, never loaded with every page). */
final class Settings {

	const OPTION     = 'gofast_settings';
	const CONNECTION = 'gofast_connection';

	/** The values before the merchant changes them. PROVISIONAL: the cahier says nothing about them. */
	const DEFAULTS = array(
		'pickup_address'   => '',
		'pickup_landmark'  => '',
		'pickup_city'      => '',
		'pickup_days'      => array( 1, 2, 3, 4, 5, 6 ),
		'pickup_from'      => '09:00',
		'pickup_to'        => '18:00',
		'lead_hours'       => 2,
		'service'          => 'standard',
		'payment_mode'     => 'cashPickup',
		'parcel_type'      => 'small',
		'default_weight_g' => 1000,
		'auto'             => true,
	);

	/**
	 * The choices of the merchant.
	 *
	 * @return array
	 */
	public static function all() {
		$saved = get_option( self::OPTION, array() );
		return array_merge( self::DEFAULTS, is_array( $saved ) ? array_intersect_key( $saved, self::DEFAULTS ) : array() );
	}

	/** Whether a pickup can be asked for. */
	public static function is_ready() {
		$s = self::all();
		return '' !== $s['pickup_address'] && '' !== $s['pickup_city'];
	}

	/**
	 * Checks what the form sent.
	 *
	 * @param array $input Unslashed values.
	 * @return array|string The choices, or the code of the notice that says what is wrong.
	 */
	public static function clean( array $input ) {
		$text = static function ( $name ) use ( $input ) {
			$value = isset( $input[ $name ] ) && is_string( $input[ $name ] ) ? sanitize_text_field( $input[ $name ] ) : '';
			return mb_substr( $value, 0, 300 );
		};
		$pick = static function ( $name, array $allowed ) use ( $text ) {
			return in_array( $text( $name ), $allowed, true ) ? $text( $name ) : self::DEFAULTS[ $name ];
		};
		$days = isset( $input['pickup_days'] ) && is_array( $input['pickup_days'] ) ? array_map( 'intval', $input['pickup_days'] ) : array();
		$days = array_values( array_intersect( range( 1, 7 ), $days ) );
		$out  = array(
			'pickup_address'   => $text( 'pickup_address' ),
			'pickup_landmark'  => $text( 'pickup_landmark' ),
			'pickup_city'      => $text( 'pickup_city' ),
			'pickup_days'      => $days,
			'pickup_from'      => $text( 'pickup_from' ),
			'pickup_to'        => $text( 'pickup_to' ),
			'lead_hours'       => min( 72, max( 0, (int) $text( 'lead_hours' ) ) ),
			'service'          => $pick( 'service', array( 'standard', 'express' ) ),
			'payment_mode'     => $pick( 'payment_mode', array( 'cashPickup', 'account' ) ),
			'parcel_type'      => $pick( 'parcel_type', array( 'document', 'small', 'medium', 'large' ) ),
			'default_weight_g' => (int) $text( 'default_weight_g' ),
			'auto'             => ! empty( $input['auto'] ),
		);
		if ( '' === $out['pickup_address'] || '' === $out['pickup_city'] ) {
			return 'needAddress';
		}
		$time = '/^([01]\d|2[0-3]):[0-5]\d$/';
		if ( ! $days || ! preg_match( $time, $out['pickup_from'] ) || ! preg_match( $time, $out['pickup_to'] ) || $out['pickup_from'] >= $out['pickup_to'] ) {
			return 'badHours';
		}
		if ( $out['default_weight_g'] < 1 ) {
			return 'badWeight';
		}
		return $out;
	}

	/**
	 * The connection, or null: key, mode, webhook_id, webhook_secret, site.
	 *
	 * A copy of the shop at another address (a staging site) holds the same key: it is not connected, or it would order real deliveries.
	 *
	 * @return array|null
	 */
	public static function connection() {
		$c = get_option( self::CONNECTION );
		return is_array( $c ) && ! empty( $c['key'] ) && ! empty( $c['webhook_secret'] ) && self::site() === ( $c['site'] ?? '' ) ? $c : null;
	}

	/** Whether the shop was connected at another address. */
	public static function has_moved() {
		$c = get_option( self::CONNECTION );
		return is_array( $c ) && self::site() !== ( $c['site'] ?? '' );
	}

	/** A print of the address of the shop, http or https. Not the address itself: copying a shop rewrites it everywhere in the database. */
	private static function site() {
		return hash( 'sha256', untrailingslashit( preg_replace( '#^https?://#', '', (string) get_option( 'siteurl' ) ) ) );
	}

	/** Where GOFAST sends the status changes. */
	public static function webhook_url() {
		return rest_url( Webhook::ROUTE_NAMESPACE . Webhook::ROUTE );
	}

	/**
	 * Checks a key, registers the address for the status changes and keeps both.
	 *
	 * @param string $key The pasted key.
	 * @return string The code of a notice; 'connected' when it worked.
	 */
	public static function connect( $key ) {
		if ( ! preg_match( '/^fg_(live|test)_[0-9a-f]{64}$/', $key, $m ) ) {
			return 'badKey';
		}
		$url = self::webhook_url();
		if ( 0 !== strpos( $url, 'https://' ) ) {
			return 'needHttps';
		}
		$old    = self::connection();
		$add    = static function () use ( $key, $url ) {
			return Api::call( $key, 'POST', '/v1/partner/webhooks', wp_json_encode( array( 'url' => $url ) ) );
		};
		$answer = $add();
		if ( 422 === $answer['status'] && 'url:alreadyExists' === Api::reason( $answer ) ) {
			// This shop was connected before.
			$list = Api::call( $key, 'GET', '/v1/partner/webhooks' );
			foreach ( 200 === $list['status'] ? $list['data'] : array() as $hook ) {
				if ( ! isset( $hook['id'], $hook['url'] ) || $url !== $hook['url'] ) {
					continue;
				}
				if ( $old && $old['webhook_id'] === $hook['id'] ) {
					// The same company: only the key changes, and no status is missed.
					update_option( self::CONNECTION, array_merge( $old, array( 'key' => $key ) ), false );
					return 'connected';
				}
				// Its signing secret was shown once and is not known here, so the address is added again.
				if ( is_string( $hook['id'] ) ) {
					Api::call( $key, 'DELETE', '/v1/partner/webhooks/' . rawurlencode( $hook['id'] ) );
				}
			}
			$answer = $add();
		}
		if ( 201 !== $answer['status'] || empty( $answer['data']['secret'] ) || empty( $answer['data']['webhook']['id'] ) ) {
			return self::connect_problem( $answer );
		}
		$new = array(
			'key'            => $key,
			'mode'           => $m[1],
			'webhook_id'     => (string) $answer['data']['webhook']['id'],
			'webhook_secret' => (string) $answer['data']['secret'],
			'site'           => self::site(),
		);
		update_option( self::CONNECTION, $new, false );
		// The address of the key used before, when it is another environment or another company. Best effort.
		if ( $old ) {
			Api::call( $old['key'], 'DELETE', '/v1/partner/webhooks/' . rawurlencode( $old['webhook_id'] ) );
		}
		return 'connected';
	}

	/**
	 * What to say when the address could not be added.
	 *
	 * @param array $answer An answer of the API.
	 * @return string The code of a notice.
	 */
	private static function connect_problem( array $answer ) {
		switch ( $answer['status'] ) {
			case 401:
				return 'keyRefused';
			case 403:
				return 'needAdmin';
			case 422:
				if ( 'account:contractRequired' === Api::reason( $answer ) ) {
					return 'needContract';
				}
				return 'url:tooManyWebhooks' === Api::reason( $answer ) ? 'tooManyWebhooks' : 'urlRefused';
			default:
				return 'noAnswer';
		}
	}

	/**
	 * Forgets the key and takes the address off at GOFAST.
	 *
	 * @return string The code of a notice.
	 */
	public static function disconnect() {
		$c = self::connection();
		delete_option( self::CONNECTION );
		if ( ! $c ) {
			return 'disconnected';
		}
		$answer = Api::call( $c['key'], 'DELETE', '/v1/partner/webhooks/' . rawurlencode( $c['webhook_id'] ) );
		return in_array( $answer['status'], array( 200, 204, 404 ), true ) ? 'disconnected' : 'disconnectedHere';
	}
}
