<?php
/**
 * Sends orders to GOFAST, one time each, and keeps their delivery status.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/**
 * An order is sent from the background queue of WooCommerce (Action Scheduler), never while the customer pays.
 *
 * One delivery per order: the body and its Idempotency-Key are written BEFORE the call and sent again unchanged until GOFAST answers.
 * GOFAST keeps such a key 24 hours, so nothing is sent again by itself after GIVE_UP; an order whose answer never came is then
 * `unknown`, and a person looks before it is sent anew.
 */
final class Sender {

	const HOOK_SEND = 'gofast_send_order';
	const HOOK_SYNC = 'gofast_sync_order';
	const GROUP     = 'gofast';

	// What an order keeps.
	const STATE     = '_gofast_state'; // queued, sent, refused or unknown.
	const REASON    = '_gofast_reason';
	const REQUEST   = '_gofast_request'; // The call in progress; erased as soon as it is answered.
	const ORDER_ID  = '_gofast_order_id';
	const TRACKING  = '_gofast_tracking';
	const STATUS    = '_gofast_status';
	const STATUS_AT = '_gofast_status_at'; // Microseconds, GOFAST's clock.
	const TEST      = '_gofast_test';
	const PRICE     = '_gofast_price';
	const COD       = '_gofast_cod';
	const CITY      = '_gofast_city'; // The délégation a person chose.

	const DELAYS  = array( 60, 300, 1800, 7200 );
	const GIVE_UP = 72000; // 20 hours.

	/** Registers the hooks. */
	public static function hooks() {
		add_action( 'woocommerce_order_status_processing', array( __CLASS__, 'on_processing' ), 20 );
		add_action( 'woocommerce_order_status_cancelled', array( __CLASS__, 'on_closed' ), 20 );
		add_action( 'woocommerce_order_status_refunded', array( __CLASS__, 'on_closed' ), 20 );
		add_action( self::HOOK_SEND, array( __CLASS__, 'run' ) );
		add_action( self::HOOK_SYNC, array( __CLASS__, 'sync_later' ), 10, 2 );
	}

	/**
	 * An order is accepted (paid, or to be paid on delivery): it goes to GOFAST, once.
	 *
	 * @param int $id The WooCommerce order.
	 */
	public static function on_processing( $id ) {
		$order = wc_get_order( $id );
		if ( ! $order instanceof \WC_Order || '' !== (string) $order->get_meta( self::STATE ) ) {
			return;
		}
		if ( ! Settings::connection() || ! Settings::is_ready() || ! Settings::all()['auto'] || '' !== Payload::not_ours( $order ) ) {
			return;
		}
		self::queue( $order );
	}

	/**
	 * GOFAST has no route to cancel an order from a shop: the merchant is told.
	 *
	 * @param int $id The WooCommerce order.
	 */
	public static function on_closed( $id ) {
		$order = wc_get_order( $id );
		if ( ! $order instanceof \WC_Order || 'sent' !== $order->get_meta( self::STATE ) || 'yes' === $order->get_meta( self::TEST ) ) {
			return;
		}
		if ( ! in_array( $order->get_meta( self::STATUS ), array( 'delivered', 'returned', 'lost', 'canceled' ), true ) ) {
			$order->add_order_note( __( 'This order was already sent to GOFAST. Cancel the delivery in your GOFAST space.', 'gofast-delivery' ) );
		}
	}

	/**
	 * Puts an order in the queue.
	 *
	 * @param \WC_Order $order An order.
	 */
	public static function queue( \WC_Order $order ) {
		$order->update_meta_data( self::STATE, 'queued' );
		$order->delete_meta_data( self::REASON );
		$order->save_meta_data();
		as_enqueue_async_action( self::HOOK_SEND, array( $order->get_id() ), self::GROUP );
	}

	/**
	 * Whether a person may send this order now: never a second time for a real delivery.
	 *
	 * @param \WC_Order $order An order.
	 * @return bool
	 */
	public static function can_send( \WC_Order $order ) {
		$c = Settings::connection();
		if ( ! $c ) {
			return false;
		}
		if ( 'sent' !== $order->get_meta( self::STATE ) ) {
			return true;
		}
		// Tried with a test key, for real now.
		return 'yes' === $order->get_meta( self::TEST ) && 'live' === $c['mode'];
	}

	/**
	 * A person asks to send the order: done at once, so that the page shows the answer.
	 *
	 * @param int  $id      The WooCommerce order.
	 * @param bool $checked They looked in the GOFAST space and found no delivery.
	 */
	public static function send_now( $id, $checked ) {
		$ready = self::locked(
			$id,
			0,
			static function ( \WC_Order $order ) use ( $checked ) {
				if ( ! self::can_send( $order ) ) {
					return false;
				}
				$request = self::request( $order );
				if ( 'unknown' === $order->get_meta( self::STATE ) && ! self::is_fresh( $request ) ) {
					if ( ! $checked ) {
						return false;
					}
					$request = null;
				}
				if ( ! $request ) {
					$order->delete_meta_data( self::REQUEST );
				}
				foreach ( array( self::REASON, self::ORDER_ID, self::TRACKING, self::STATUS, self::STATUS_AT, self::TEST, self::PRICE, self::COD ) as $name ) {
					$order->delete_meta_data( $name );
				}
				$order->update_meta_data( self::STATE, 'queued' );
				$order->save_meta_data();
				return true;
			}
		);
		if ( $ready ) {
			self::run( $id );
		}
	}

	/**
	 * One try. Called by the queue, or by send_now().
	 *
	 * @param int $id The WooCommerce order.
	 */
	public static function run( $id ) {
		$id   = (int) $id;
		$done = self::locked( $id, 0, array( __CLASS__, 'attempt' ) );
		if ( null === $done ) {
			// Another process holds this order.
			self::later( $id, MINUTE_IN_SECONDS );
		}
	}

	/**
	 * The try itself, under the lock of the order.
	 *
	 * @param \WC_Order $order A fresh order.
	 * @return bool
	 */
	public static function attempt( \WC_Order $order ) {
		if ( 'queued' !== $order->get_meta( self::STATE ) ) {
			return true;
		}
		$c       = Settings::connection();
		$request = self::request( $order );
		$doubt   = $request && $request['maybe'];
		if ( ! $c ) {
			return self::refuse( $order, $doubt ? 'unknown' : 'notConnected' );
		}
		if ( ! Settings::is_ready() ) {
			return self::refuse( $order, $doubt ? 'unknown' : 'notReady' );
		}
		if ( $order->has_status( array( 'cancelled', 'refunded', 'failed', 'trash' ) ) ) {
			return self::refuse( $order, $doubt ? 'unknown' : 'orderClosed' );
		}
		if ( $request && ( $request['mode'] !== $c['mode'] || ! self::is_fresh( $request ) ) ) {
			if ( $doubt && 'live' === $request['mode'] ) {
				return self::refuse( $order, 'unknown' );
			}
			$request = null;
		}
		if ( ! $request ) {
			$body = Payload::build( $order, Settings::all(), time() );
			if ( is_string( $body ) ) {
				return self::refuse( $order, $body );
			}
			$request = array(
				'key'   => wp_generate_uuid4(),
				'body'  => wp_json_encode( $body ),
				'mode'  => $c['mode'],
				'at'    => time(),
				'until' => strtotime( $body['pickup']['end_at'] ),
				'tries' => 0,
				'maybe' => false,
			);
		}

		// Written before the call, with the next try already planned: if PHP stops in the middle, the same call goes out again.
		$before           = $request;
		$request['maybe'] = true;
		++$request['tries'];
		$order->update_meta_data( self::REQUEST, wp_json_encode( $request ) );
		$order->save_meta_data();
		$id = $order->get_id();
		self::later( $id, self::DELAYS[ min( $request['tries'], count( self::DELAYS ) ) - 1 ] );

		$answer = Api::call( $c['key'], 'POST', '/v1/partner/orders', $request['body'], $request['key'] );
		$status = $answer['status'];
		if ( 201 === $status && self::is_id( $answer['data']['id'] ?? null ) ) {
			as_unschedule_all_actions( self::HOOK_SEND, array( $id ), self::GROUP );
			self::keep( $order, $answer['data'] );
			// A status that changed before the line above was told to an order nobody knew here: read it once now.
			if ( ! self::sync( $order ) ) {
				as_schedule_single_action( time() + 2 * MINUTE_IN_SECONDS, self::HOOK_SYNC, array( $id, 1 ), self::GROUP );
			}
			return true;
		}
		$reason = Api::reason( $answer );
		if ( 429 === $status ) {
			// Nothing was read: this try leaves no doubt of its own.
			$request['maybe'] = $before['maybe'];
			$request['tries'] = $before['tries'];
			$order->update_meta_data( self::REQUEST, wp_json_encode( $request ) );
			$order->save_meta_data();
			self::later( $id, max( 5, $answer['retry_after'] ) + wp_rand( 0, 30 ) );
			return true;
		}
		if ( 0 === $status || $status < 400 || $status >= 500 || ( 409 === $status && 'KEY_REUSED' !== self::code( $answer ) ) ) {
			// No clear answer: the planned try sends the same call again.
			self::log( $id, $reason );
			return true;
		}

		// Refused. The server looks for an order already made with this key before it checks the content (400, 422), not before it reads the API key.
		as_unschedule_all_actions( self::HOOK_SEND, array( $id ), self::GROUP );
		self::log( $id, $reason );
		if ( ! in_array( $status, array( 400, 422 ), true ) ) {
			$why = 401 === $status ? 'key' : $reason;
			return self::refuse( $order, $before['maybe'] ? 'unknown' : $why );
		}
		$order->delete_meta_data( self::REQUEST );
		if ( 'pickup.start_at:slotInvalid' === $reason && $request['until'] <= time() ) {
			// The pickup window ended between two tries: a new call, with the next window.
			$order->save_meta_data();
			self::later( $id, 1 );
			return true;
		}
		return self::refuse( $order, $reason );
	}

	/**
	 * Keeps the delivery GOFAST created.
	 *
	 * @param \WC_Order $order An order.
	 * @param array     $made  The answer.
	 */
	private static function keep( \WC_Order $order, array $made ) {
		$test     = ! empty( $made['test'] );
		$tracking = sanitize_text_field( (string) ( $made['tracking_number'] ?? '' ) );
		$price    = (int) ( $made['total_millimes'] ?? 0 );
		$cod      = (int) ( $made['cod_total_millimes'] ?? 0 );
		$order->delete_meta_data( self::REQUEST );
		$order->delete_meta_data( self::REASON );
		$order->update_meta_data( self::STATE, 'sent' );
		$order->update_meta_data( self::ORDER_ID, $made['id'] );
		$order->update_meta_data( self::TRACKING, $tracking );
		$order->update_meta_data( self::STATUS, 'received' );
		$order->update_meta_data( self::STATUS_AT, '0' );
		$order->update_meta_data( self::TEST, $test ? 'yes' : 'no' );
		$order->update_meta_data( self::PRICE, (string) $price );
		$order->update_meta_data( self::COD, (string) $cod );
		$order->save_meta_data();
		$text = $test
			? __( 'Sent to GOFAST as a test: {tracking}. No delivery was created. Price of a real one: {price}.', 'gofast-delivery' )
			: __( 'Sent to GOFAST: {tracking}. Price of the delivery: {price}.', 'gofast-delivery' );
		$order->add_order_note(
			esc_html(
				Text::fill(
					$text,
					array(
						'tracking' => $tracking,
						'price'    => Text::money( $price ),
					)
				)
			)
		);
	}

	/**
	 * Reads the status of a sent order at GOFAST.
	 *
	 * @param \WC_Order $order An order, under its lock.
	 * @return bool Whether GOFAST answered.
	 */
	public static function sync( \WC_Order $order ) {
		$c  = Settings::connection();
		$id = $order->get_meta( self::ORDER_ID );
		if ( ! $c || ! self::is_id( $id ) ) {
			return false;
		}
		$answer = Api::call( $c['key'], 'GET', '/v1/partner/orders/' . $id );
		if ( 200 !== $answer['status'] || ! isset( $answer['data']['status'] ) || ! is_string( $answer['data']['status'] ) || ! $answer['at'] ) {
			return false;
		}
		self::apply( $order, $answer['data']['status'], $answer['at'] );
		return true;
	}

	/**
	 * Reads the status of an order from the queue, a few times at most.
	 *
	 * @param int $id    The WooCommerce order.
	 * @param int $tries How many times it was asked for.
	 */
	public static function sync_later( $id, $tries = 1 ) {
		if ( ! self::sync_now( $id ) && $tries < 5 ) {
			as_schedule_single_action( time() + $tries * 10 * MINUTE_IN_SECONDS, self::HOOK_SYNC, array( (int) $id, $tries + 1 ), self::GROUP );
		}
	}

	/**
	 * Reads the status of an order, now.
	 *
	 * @param int $id The WooCommerce order.
	 * @return bool
	 */
	public static function sync_now( $id ) {
		return true === self::locked( (int) $id, 3, array( __CLASS__, 'sync' ) );
	}

	/**
	 * Takes a status of GOFAST, under the lock of the order. An older one never undoes a newer one.
	 *
	 * @param \WC_Order $order  An order.
	 * @param string    $status A status of the API.
	 * @param int       $at     When, in microseconds on GOFAST's clock.
	 */
	public static function apply( \WC_Order $order, $status, $at ) {
		$status = sanitize_key( $status );
		if ( '' === $status || $at < (int) $order->get_meta( self::STATUS_AT ) ) {
			return;
		}
		$changed = $status !== $order->get_meta( self::STATUS );
		$order->update_meta_data( self::STATUS, $status );
		$order->update_meta_data( self::STATUS_AT, (string) $at );
		if ( ! $changed ) {
			$order->save_meta_data();
			return;
		}
		$note = Text::fill( __( 'GOFAST: {status}.', 'gofast-delivery' ), array( 'status' => Text::status( $status ) ) );
		$to   = self::shop_status( $order, $status );
		if ( '' === $to ) {
			$order->save_meta_data();
			$order->add_order_note( esc_html( $note ) );
			return;
		}
		$order->set_status( $to, esc_html( $note ) );
		$order->save();
	}

	/**
	 * The WooCommerce status that follows, or '' to leave it. PROVISIONAL (the cahier only says that statuses come back): delivered
	 * completes the order; what needs a decision of the merchant puts it on hold. An order the merchant closed is never touched.
	 *
	 * @param \WC_Order $order  An order.
	 * @param string    $status A status of the API.
	 * @return string
	 */
	private static function shop_status( \WC_Order $order, $status ) {
		if ( 'delivered' === $status && $order->has_status( array( 'processing', 'on-hold' ) ) ) {
			return 'completed';
		}
		$to_decide = array( 'partially_delivered', 'returned', 'lost', 'canceled' );
		return in_array( $status, $to_decide, true ) && $order->has_status( 'processing' ) ? 'on-hold' : '';
	}

	/**
	 * The WooCommerce order of a GOFAST order, or 0.
	 *
	 * @param string $gofast_id The id the API gave.
	 * @return int
	 */
	public static function find( $gofast_id ) {
		if ( ! self::is_id( $gofast_id ) ) {
			return 0;
		}
		$found = wc_get_orders(
			array(
				'limit'      => 1,
				'type'       => 'shop_order',
				'return'     => 'ids',
				'meta_key'   => self::ORDER_ID, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key -- WooCommerce indexes it.
				'meta_value' => $gofast_id, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value -- One exact value.
			)
		);
		return $found ? (int) $found[0] : 0;
	}

	/**
	 * Runs one piece of work on a fresh order while no other process works on it.
	 *
	 * @param int      $id   The WooCommerce order.
	 * @param int      $wait Seconds to wait for the other process.
	 * @param callable $work Receives the order.
	 * @return mixed What $work returns; null when the order is taken; false when there is no such order.
	 */
	public static function locked( $id, $wait, callable $work ) {
		global $wpdb;
		$name = 'gofast_' . substr( md5( DB_NAME . $wpdb->prefix ), 0, 12 ) . '_' . (int) $id;
		// A lock of the database: it goes by itself when PHP stops.
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery -- A lock is not data.
		if ( '1' !== (string) $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, %d)', $name, $wait ) ) ) {
			return null;
		}
		try {
			self::forget( $id );
			$order = wc_get_order( $id );
			if ( ! $order instanceof \WC_Order ) {
				return false;
			}
			$order->read_meta_data( true );
			return $work( $order );
		} finally {
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery -- As above.
			$wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $name ) );
		}
	}

	/**
	 * Whether a value is an id of the API.
	 *
	 * @param mixed $id A value.
	 * @return bool
	 */
	public static function is_id( $id ) {
		return is_string( $id ) && 1 === preg_match( '/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/D', $id );
	}

	/**
	 * What another process wrote since this one started is read again.
	 *
	 * @param int $id The WooCommerce order.
	 */
	private static function forget( $id ) {
		clean_post_cache( $id );
		if ( function_exists( 'wc_get_container' ) && class_exists( 'Automattic\WooCommerce\Caches\OrderCache' ) ) {
			wc_get_container()->get( 'Automattic\WooCommerce\Caches\OrderCache' )->remove( $id );
		}
	}

	/**
	 * Plans the next try, in the place of any other.
	 *
	 * @param int $id    The WooCommerce order.
	 * @param int $delay Seconds.
	 */
	private static function later( $id, $delay ) {
		as_unschedule_all_actions( self::HOOK_SEND, array( $id ), self::GROUP );
		as_schedule_single_action( time() + $delay, self::HOOK_SEND, array( $id ), self::GROUP );
	}

	/**
	 * Stops here and says why. `unknown` keeps the call, so that it can still be sent again unchanged.
	 *
	 * @param \WC_Order $order  An order.
	 * @param string    $reason A reason of Text::reason().
	 * @return bool
	 */
	private static function refuse( \WC_Order $order, $reason ) {
		if ( 'unknown' !== $reason ) {
			$order->delete_meta_data( self::REQUEST );
		}
		$order->update_meta_data( self::STATE, 'unknown' === $reason ? 'unknown' : 'refused' );
		$order->update_meta_data( self::REASON, $reason );
		$order->save_meta_data();
		$order->add_order_note( esc_html( Text::fill( __( 'Not sent to GOFAST. {reason}', 'gofast-delivery' ), array( 'reason' => Text::reason( $reason ) ) ) ) );
		return true;
	}

	/**
	 * The call in progress, or null.
	 *
	 * @param \WC_Order $order An order.
	 * @return array|null
	 */
	private static function request( \WC_Order $order ) {
		$request = json_decode( (string) $order->get_meta( self::REQUEST ), true );
		return is_array( $request ) && isset( $request['key'], $request['body'], $request['mode'], $request['at'], $request['until'], $request['tries'], $request['maybe'] ) ? $request : null;
	}

	/**
	 * Whether the key of a call still protects it from being done twice.
	 *
	 * @param array|null $request A call.
	 * @return bool
	 */
	public static function is_fresh( $request ) {
		return $request && time() - $request['at'] < self::GIVE_UP;
	}

	/**
	 * Whether a person must look at GOFAST before this order is sent again.
	 *
	 * @param \WC_Order $order An order.
	 * @return bool
	 */
	public static function needs_check( \WC_Order $order ) {
		return 'unknown' === $order->get_meta( self::STATE ) && ! self::is_fresh( self::request( $order ) );
	}

	/**
	 * The error code of an answer.
	 *
	 * @param array $answer An answer of the API.
	 * @return string
	 */
	private static function code( array $answer ) {
		$data = isset( $answer['data']['error'] ) && is_array( $answer['data']['error'] ) ? $answer['data']['error'] : $answer['data'];
		return isset( $data['code'] ) && is_string( $data['code'] ) ? $data['code'] : '';
	}

	/**
	 * One line in WooCommerce > Status > Logs: the order and a code, never the key nor the customer.
	 *
	 * @param int    $id   The WooCommerce order.
	 * @param string $what A code.
	 */
	private static function log( $id, $what ) {
		wc_get_logger()->warning( 'Order ' . $id . ': ' . $what, array( 'source' => 'gofast-delivery' ) );
	}
}
