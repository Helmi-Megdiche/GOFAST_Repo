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
	const CRON      = 'gofast_find_interrupted';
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

	const TRACKING_URL = '_gofast_tracking_url'; // The public tracking page; none for a test order.
	const NEW_PRICE    = '_gofast_new_price'; // R208: JSON status, previous, total. Only from what GOFAST itself answered.

	const DELAYS  = array( 60, 300, 1800, 7200 );
	const GIVE_UP = 72000; // 20 hours.

	/** Registers the hooks. */
	public static function hooks() {
		add_action( 'woocommerce_order_status_processing', array( __CLASS__, 'on_processing' ), 20 );
		add_action( 'woocommerce_order_status_cancelled', array( __CLASS__, 'on_closed' ), 20 );
		add_action( 'woocommerce_order_status_refunded', array( __CLASS__, 'on_closed' ), 20 );
		add_action( 'woocommerce_order_refunded', array( __CLASS__, 'on_refund' ), 20 );
		add_action( self::CRON, array( __CLASS__, 'find_interrupted' ) );
		if ( ! wp_next_scheduled( self::CRON ) ) {
			wp_schedule_event( time() + HOUR_IN_SECONDS, 'hourly', self::CRON );
		}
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
		if ( ! $order instanceof \WC_Order ) {
			return;
		}
		// Closed before it was sent, then opened again: as a new one.
		$reopened = 'refused' === $order->get_meta( self::STATE ) && 'orderClosed' === $order->get_meta( self::REASON );
		if ( '' !== (string) $order->get_meta( self::STATE ) && ! $reopened ) {
			return;
		}
		if ( ! Settings::is_ready() || ! Settings::all()['auto'] || '' !== Payload::not_ours( $order ) ) {
			return;
		}
		if ( ! Settings::connection() ) {
			if ( Settings::has_moved() ) {
				self::refuse( $order, 'notConnected' );
			}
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
			$order->add_order_note( __( 'This order was already sent to __BRAND_SHORT__. Cancel the delivery in your __BRAND_SHORT__ space.', 'gofast-delivery' ) );
		}
	}

	/**
	 * A part was paid back after the order was sent: the driver still collects the former amount.
	 *
	 * @param int $id The WooCommerce order.
	 */
	public static function on_refund( $id ) {
		$order = wc_get_order( $id );
		if ( ! $order instanceof \WC_Order || $order->has_status( array( 'refunded', 'cancelled' ) ) || 'sent' !== $order->get_meta( self::STATE ) || 'yes' === $order->get_meta( self::TEST ) ) {
			return;
		}
		$ended = in_array( $order->get_meta( self::STATUS ), array( 'delivered', 'partially_delivered', 'returned', 'lost', 'canceled' ), true );
		if ( ! $ended && Payload::cod( $order ) !== (int) $order->get_meta( self::COD ) ) {
			self::say_changed( $order );
		}
	}

	/**
	 * Tells the merchant that GOFAST has something else than the order says now. GOFAST has no route to change an order from a shop.
	 *
	 * @param \WC_Order $order A sent order.
	 */
	private static function say_changed( \WC_Order $order ) {
		$text = __( 'This order changed after it was sent. __BRAND_SHORT__ keeps what it received, and the driver will collect {amount}. If that is wrong, cancel the delivery in your __BRAND_SHORT__ space, then send the order again.', 'gofast-delivery' );
		$order->add_order_note( esc_html( Text::fill( $text, array( 'amount' => Text::money( $order->get_meta( self::COD ) ) ) ) ) );
	}

	/**
	 * Every hour: an order that waits with no try planned (the plugin was off, or PHP stopped) goes back in the queue. After 20 hours
	 * the merchant decides: nobody expects an old order to leave by itself.
	 */
	public static function find_interrupted() {
		if ( ! Settings::connection() ) {
			return;
		}
		$ids = wc_get_orders(
			array(
				'limit'      => -1,
				'type'       => 'shop_order',
				'return'     => 'ids',
				'meta_key'   => self::STATE, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key -- Once an hour.
				'meta_value' => 'queued', // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value -- As above.
			)
		);
		foreach ( $ids as $id ) {
			self::locked(
				$id,
				0,
				static function ( \WC_Order $order ) use ( $id ) {
					if ( 'queued' !== $order->get_meta( self::STATE ) || as_has_scheduled_action( self::HOOK_SEND, array( (int) $id ), self::GROUP ) ) {
						return true;
					}
					$made    = $order->get_date_created();
					$request = self::request( $order );
					if ( $order->has_status( 'processing' ) && $made && time() - $made->getTimestamp() < self::GIVE_UP ) {
						self::later( (int) $id, 1 );
						return true;
					}
					return self::refuse( $order, $request && $request['maybe'] ? 'unknown' : 'interrupted' );
				}
			);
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
		// Tried with a test key, for real now; or its delivery was canceled at GOFAST, which is final there.
		return 'yes' === $order->get_meta( self::TEST ) ? 'live' === $c['mode'] : 'canceled' === $order->get_meta( self::STATUS );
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
				if ( 'unknown' === $order->get_meta( self::STATE ) && ! self::can_repeat( $request ) ) {
					if ( ! $checked ) {
						return false;
					}
					$request = null;
				}
				if ( ! $request ) {
					$order->delete_meta_data( self::REQUEST );
				}
				foreach ( array( self::REASON, self::ORDER_ID, self::TRACKING, self::STATUS, self::STATUS_AT, self::TEST, self::PRICE, self::COD, self::TRACKING_URL, self::NEW_PRICE ) as $name ) {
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
		if ( $request && ! self::can_repeat( $request ) ) {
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
				'by'    => self::print_of( $c ),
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
			// The merchant may have changed or closed the order since the body was written.
			self::forget( $id );
			$order = wc_get_order( $id );
			if ( ! $order instanceof \WC_Order ) {
				return true;
			}
			if ( $order->has_status( array( 'cancelled', 'refunded' ) ) ) {
				self::on_closed( $id );
			} elseif ( 'yes' !== $order->get_meta( self::TEST ) && Payload::has_changed( $order, Settings::all(), json_decode( $request['body'], true ) ) ) {
				self::say_changed( $order );
			}
			// A status that changed before keep() was told to an order nobody knew here: read it once now.
			if ( ! self::sync( $order ) ) {
				as_schedule_single_action( time() + 2 * MINUTE_IN_SECONDS, self::HOOK_SYNC, array( $id, 1 ), self::GROUP );
			}
			return true;
		}
		$reason = Api::reason( $answer );
		if ( 429 === $status ) {
			// Nothing was read: this try leaves no doubt of its own. With no earlier doubt the next one is written anew, from the order as it is then.
			if ( $before['maybe'] ) {
				$order->update_meta_data( self::REQUEST, wp_json_encode( $before ) );
			} else {
				$order->delete_meta_data( self::REQUEST );
			}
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
		self::keep_link( $order, $made );
		$order->save_meta_data();
		$text = $test
			? __( 'Sent to __BRAND_SHORT__ as a test: {tracking}. No delivery was created. Price of a real one: {price}.', 'gofast-delivery' )
			: __( 'Sent to __BRAND_SHORT__: {tracking}. Price of the delivery: {price}.', 'gofast-delivery' );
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
	 * Keeps the address of the public tracking page, an https one only. The caller saves.
	 *
	 * @param \WC_Order $order An order.
	 * @param array     $made  The order as GOFAST gives it.
	 */
	private static function keep_link( \WC_Order $order, array $made ) {
		$url = isset( $made['tracking_url'] ) && is_string( $made['tracking_url'] ) && 0 === strpos( $made['tracking_url'], 'https://' )
			? esc_url_raw( $made['tracking_url'], array( 'https' ) )
			: '';
		if ( '' !== $url ) {
			$order->update_meta_data( self::TRACKING_URL, $url );
		}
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
		self::apply( $order, $answer['data']['status'], $answer['at'], true );
		self::keep_link( $order, $answer['data'] );
		if ( array_key_exists( 'weight_price', $answer['data'] ) && isset( $answer['data']['total_millimes'] ) ) {
			self::take_price( $order, $answer['data']['weight_price'], (int) $answer['data']['total_millimes'] );
		}
		$order->save_meta_data();
		return true;
	}

	/**
	 * R208: takes the price after weighing that GOFAST holds, and says in a note what changed. The WooCommerce status stays.
	 *
	 * @param \WC_Order $order   An order, under its lock.
	 * @param mixed     $weighed The `weight_price` GOFAST answered, or null.
	 * @param int       $price   The price of the delivery now, in millimes.
	 */
	private static function take_price( \WC_Order $order, $weighed, $price ) {
		$new    = self::price_of( $weighed );
		$old    = self::new_price( $order );
		$before = (int) $order->get_meta( self::PRICE );
		if ( $new === $old && $price === $before ) {
			return;
		}
		$order->update_meta_data( self::PRICE, (string) $price );
		if ( $new ) {
			$order->update_meta_data( self::NEW_PRICE, wp_json_encode( $new ) );
		} else {
			$order->delete_meta_data( self::NEW_PRICE );
		}
		$order->save_meta_data();
		$was_open = $old && 'accepted' !== $old['status'];
		if ( $new && 'accepted' !== $new['status'] ) {
			if ( $was_open && $old['total'] === $new['total'] && $old['status'] === $new['status'] ) {
				return;
			}
			$text = 'refused' === $new['status']
				? __( 'The new price is refused. Nothing more is charged, the parcel stays at __BRAND_SHORT__ and __BRAND_SHORT__ will contact you.', 'gofast-delivery' )
				: __( '__BRAND_SHORT__ weighed the parcel: the price of the delivery changes from {old} to {new}. The delivery waits until you answer.', 'gofast-delivery' );
		} elseif ( $was_open || $price !== $before ) {
			$text = $new
				? __( 'The new __BRAND_SHORT__ price is accepted: {new}.', 'gofast-delivery' )
				: __( 'Price of the delivery after weighing: {new}. No answer is expected.', 'gofast-delivery' );
		} else {
			return;
		}
		$order->add_order_note(
			esc_html(
				Text::fill(
					$text,
					array(
						'old' => Text::money( $new ? $new['previous'] : $before ),
						'new' => Text::money( $new ? $new['total'] : $price ),
					)
				)
			)
		);
	}

	/**
	 * A price after weighing as it is kept, or null.
	 *
	 * @param mixed $weighed The `weight_price` of the API.
	 * @return array{status: string, previous: int, total: int}|null
	 */
	private static function price_of( $weighed ) {
		if ( ! is_array( $weighed ) || ! isset( $weighed['status'], $weighed['previous_total_millimes'], $weighed['total_millimes'] )
			|| ! in_array( $weighed['status'], array( 'pending', 'refused', 'accepted' ), true ) ) {
			return null;
		}
		return array(
			'status'   => $weighed['status'],
			'previous' => (int) $weighed['previous_total_millimes'],
			'total'    => (int) $weighed['total_millimes'],
		);
	}

	/**
	 * The price after weighing kept on the order, or null.
	 *
	 * @param \WC_Order $order An order.
	 * @return array{status: string, previous: int, total: int}|null
	 */
	private static function new_price( \WC_Order $order ) {
		$kept = json_decode( (string) $order->get_meta( self::NEW_PRICE ), true );
		return is_array( $kept ) && isset( $kept['status'], $kept['previous'], $kept['total'] ) ? $kept : null;
	}

	/**
	 * The price after weighing that still waits for the merchant, or null. A refused one can still be accepted.
	 *
	 * @param \WC_Order $order An order.
	 * @return array{status: string, previous: int, total: int}|null
	 */
	public static function open_price( \WC_Order $order ) {
		$new = self::new_price( $order );
		$on  = 'sent' === $order->get_meta( self::STATE ) && in_array( $order->get_meta( self::STATUS ), array( 'picked_up', 'in_transit' ), true );
		return $new && $on && 'accepted' !== $new['status'] ? $new : null;
	}

	/**
	 * R208: the merchant answers the new price. Nothing is sent again by itself: a person chooses again.
	 *
	 * @param int    $id       The WooCommerce order.
	 * @param string $decision `accept` or `refuse`.
	 * @param int    $seen     The new total the person saw, in millimes.
	 */
	public static function answer_price( $id, $decision, $seen ) {
		$done  = self::locked(
			$id,
			3,
			static function ( \WC_Order $order ) use ( $decision, $seen ) {
				$c   = Settings::connection();
				$gid = $order->get_meta( self::ORDER_ID );
				if ( ! $c || ! self::is_id( $gid ) ) {
					return false;
				}
				$body   = wp_json_encode(
					array(
						'decision'       => $decision,
						'total_millimes' => (int) $seen,
					)
				);
				$answer = Api::call( $c['key'], 'POST', '/v1/partner/orders/' . $gid . '/weight-price', $body );
				$status = $answer['status'];
				$new    = 200 === $status ? self::price_of( $answer['data'] ) : null;
				if ( $new ) {
					self::take_price( $order, $answer['data'], 'accepted' === $new['status'] ? $new['total'] : $new['previous'] );
				} else {
					$reason = Api::reason( $answer );
					self::log( $order->get_id(), $reason );
					if ( 'decision:notWaiting' === $reason ) {
						$text = __( '__BRAND_SHORT__ no longer waits for an answer on this price.', 'gofast-delivery' );
					} elseif ( 'decision:deliveryRunning' === $reason ) {
						$text = __( 'A driver is on the way with this order. Accept the new price once this delivery is over.', 'gofast-delivery' );
					} elseif ( 'total_millimes:quoteChanged' === $reason ) {
						$text = __( 'The price changed since you opened the order. Your answer was not taken: check the new price, then choose again.', 'gofast-delivery' );
					} elseif ( 429 === $status ) {
						$text = __( '__BRAND_SHORT__ received too many requests. Your answer was not taken: try again in a few minutes.', 'gofast-delivery' );
					} elseif ( in_array( $status, array( 401, 403, 404 ), true ) ) {
						// Another try does not help: the key was revoked, or it is of another company.
						$text = Text::reason( 'key' );
					} elseif ( 0 === $status ) {
						$text = __( '__BRAND_SHORT__ did not answer. Check the price on the order before you answer again.', 'gofast-delivery' );
					} else {
						$text = __( 'Your answer could not be sent to __BRAND_SHORT__. Try again in a few minutes.', 'gofast-delivery' );
					}
					$order->add_order_note( esc_html( $text ) );
				}
				self::sync( $order );
				return true;
			}
		);
		$order = true === $done ? null : wc_get_order( $id );
		if ( $order instanceof \WC_Order ) {
			$order->add_order_note( esc_html__( 'Your answer could not be sent to __BRAND_SHORT__. Try again in a few minutes.', 'gofast-delivery' ) );
		}
	}

	/**
	 * Reads the status of an order from the queue, a few times at most.
	 *
	 * @param int $id    The WooCommerce order.
	 * @param int $tries How many times it was asked for.
	 */
	public static function sync_later( $id, $tries = 1 ) {
		if ( self::sync_now( $id ) ) {
			return;
		}
		if ( $tries < 5 ) {
			as_schedule_single_action( time() + $tries * 10 * MINUTE_IN_SECONDS, self::HOOK_SYNC, array( (int) $id, $tries + 1 ), self::GROUP );
			return;
		}
		$order = wc_get_order( $id );
		if ( $order instanceof \WC_Order ) {
			$order->add_order_note( __( 'The __BRAND_SHORT__ status could not be read. Try again in a few minutes.', 'gofast-delivery' ) );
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
	 * Takes a status of GOFAST, under the lock of the order.
	 *
	 * What was read at GOFAST is the truth. An event can come late, and a proof made with no network carries the time of the driver's phone:
	 * one that looks older than what is known is never taken as it is, nor dropped. The status is read again.
	 *
	 * @param \WC_Order $order  An order.
	 * @param string    $status A status of the API.
	 * @param int       $at     When, in microseconds on GOFAST's clock.
	 * @param bool      $read   Whether it was just read at GOFAST; otherwise an event says it.
	 */
	public static function apply( \WC_Order $order, $status, $at, $read = false ) {
		$status = sanitize_key( $status );
		if ( '' === $status ) {
			return;
		}
		if ( ! $read && $at < (int) $order->get_meta( self::STATUS_AT ) ) {
			if ( $status !== $order->get_meta( self::STATUS ) ) {
				as_enqueue_async_action( self::HOOK_SYNC, array( $order->get_id(), 1 ), self::GROUP );
			}
			return;
		}
		$changed = $status !== $order->get_meta( self::STATUS );
		$order->update_meta_data( self::STATUS, $status );
		$order->update_meta_data( self::STATUS_AT, (string) $at );
		if ( ! $changed ) {
			$order->save_meta_data();
			return;
		}
		$note = Text::fill( __( '__BRAND_SHORT__: {status}.', 'gofast-delivery' ), array( 'status' => Text::status( $status ) ) );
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
		$order->add_order_note( esc_html( Text::fill( __( 'Not sent to __BRAND_SHORT__. {reason}', 'gofast-delivery' ), array( 'reason' => Text::reason( $reason ) ) ) ) );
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
		return is_array( $request ) && isset( $request['key'], $request['body'], $request['mode'], $request['by'], $request['at'], $request['until'], $request['tries'], $request['maybe'] ) ? $request : null;
	}

	/**
	 * Whether GOFAST would still know a call it already received: not too old, and with the same API key. GOFAST remembers calls by company,
	 * and another API key may be another company.
	 *
	 * @param array|null $request A call.
	 * @return bool
	 */
	private static function can_repeat( $request ) {
		$c = Settings::connection();
		return $request && $c && self::print_of( $c ) === $request['by'] && time() - $request['at'] < self::GIVE_UP;
	}

	/**
	 * Tells one API key from another without keeping it on the orders.
	 *
	 * @param array $c The connection.
	 * @return string
	 */
	private static function print_of( array $c ) {
		return substr( hash( 'sha256', $c['key'] ), 0, 16 );
	}

	/**
	 * Whether a person must look at GOFAST before this order is sent again.
	 *
	 * @param \WC_Order $order An order.
	 * @return bool
	 */
	public static function needs_check( \WC_Order $order ) {
		return 'unknown' === $order->get_meta( self::STATE ) && ! self::can_repeat( self::request( $order ) );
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
