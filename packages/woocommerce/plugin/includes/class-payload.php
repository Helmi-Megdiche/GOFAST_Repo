<?php
/**
 * A WooCommerce order as the GOFAST API reads it.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** Builds the body of POST /v1/partner/orders. Every refusal is a reason of Text::reason(). */
final class Payload {

	/**
	 * Why this order is not one GOFAST delivers, or ''. Such an order is left alone by the automatic sending.
	 *
	 * @param \WC_Order $order An order.
	 * @return string
	 */
	public static function not_ours( \WC_Order $order ) {
		$ships = false;
		foreach ( $order->get_items() as $item ) {
			$product = $item->get_product();
			// A product deleted since then: it may have been a parcel.
			$ships = $ships || ! $product || $product->needs_shipping();
		}
		if ( ! $ships ) {
			return 'nothingToShip';
		}
		foreach ( $order->get_shipping_methods() as $method ) {
			if ( in_array( $method->get_method_id(), array( 'local_pickup', 'pickup_location' ), true ) ) {
				return 'localPickup';
			}
		}
		return 'TN' === self::recipient( $order )['country'] ? '' : 'country';
	}

	/**
	 * The body, or the reason there is none.
	 *
	 * @param \WC_Order $order An order.
	 * @param array     $s     The choices of the merchant.
	 * @param int       $now   Unix time.
	 * @return array|string
	 */
	public static function build( \WC_Order $order, array $s, $now ) {
		$problem = self::not_ours( $order );
		if ( '' !== $problem ) {
			return $problem;
		}
		$to    = self::recipient( $order );
		$phone = self::phone( $to['phone'] );
		if ( null === $phone ) {
			return 'phone';
		}
		$chosen = (string) $order->get_meta( Sender::CITY );
		$city   = '' !== $chosen ? $chosen : $to['city'];
		if ( '' === $to['name'] || '' === $to['address'] || '' === $city ) {
			return 'address';
		}
		$cod = self::cod( $order );
		if ( null === $cod ) {
			return 'codCurrency';
		}
		$slot = self::slot( $s, $now );
		if ( null === $slot ) {
			return 'noSlot';
		}
		$address = $to['address'];
		if ( '' !== $chosen && '' !== $to['city'] && $chosen !== $to['city'] ) {
			// The driver still reads the city the customer wrote.
			$address .= ', ' . $to['city'];
		}
		$body = array(
			'service'      => $s['service'],
			'parcel_type'  => $s['parcel_type'],
			'parcels'      => array(
				array(
					'weight_g'     => self::weight( $order, $s['default_weight_g'] ),
					'cod_millimes' => $cod,
				),
			),
			'content'      => self::content( $order ),
			'payment_mode' => $s['payment_mode'],
			'pickup'       => array(
				'address'  => $s['pickup_address'],
				'landmark' => $s['pickup_landmark'],
				'city'     => $s['pickup_city'],
				'start_at' => gmdate( 'Y-m-d\TH:i:s\Z', $slot[0] ),
				'end_at'   => gmdate( 'Y-m-d\TH:i:s\Z', $slot[1] ),
			),
			'recipient'    => array(
				'name'         => self::cut( $to['name'] ),
				'phone'        => $phone,
				'address'      => self::cut( $address ),
				'city'         => self::cut( $city ),
				'instructions' => self::cut( $order->get_customer_note() ),
			),
		);
		// The number the shop shows (plugins change it), to find the order again at GOFAST. 100 characters, the limit of the API.
		$reference = mb_substr( trim( str_replace( "\0", '', (string) $order->get_order_number() ) ), 0, 100 );
		if ( '' !== $reference ) {
			$body['reference'] = $reference;
		}
		return $body;
	}

	/**
	 * Whether an order no longer says what a sent body says: who receives, what, and how much to collect.
	 *
	 * @param \WC_Order $order An order.
	 * @param array     $s     The choices of the merchant.
	 * @param array     $sent  The body.
	 * @return bool
	 */
	public static function has_changed( \WC_Order $order, array $s, array $sent ) {
		// The hour of the day has no say here: any pickup window will do.
		$now = self::build(
			$order,
			array_merge(
				$s,
				array(
					'pickup_days' => range( 1, 7 ),
					'pickup_from' => '00:00',
					'pickup_to'   => '23:59',
				)
			),
			time()
		);
		return ! is_array( $now ) || $now['recipient'] !== $sent['recipient'] || $now['parcels'] !== $sent['parcels'] || $now['content'] !== $sent['content'];
	}

	/**
	 * Who receives: the shipping address when the customer gave one, else the billing address.
	 *
	 * @param \WC_Order $order An order.
	 * @return array{name: string, phone: string, address: string, city: string, country: string}
	 */
	private static function recipient( \WC_Order $order ) {
		$a     = $order->has_shipping_address() ? $order->get_address( 'shipping' ) : $order->get_address( 'billing' );
		$get   = static function ( $name ) use ( $a ) {
			return isset( $a[ $name ] ) ? trim( (string) $a[ $name ] ) : '';
		};
		$name  = trim( $get( 'first_name' ) . ' ' . $get( 'last_name' ) );
		$phone = $get( 'phone' );
		return array(
			'name'    => '' !== $name ? $name : $get( 'company' ),
			'phone'   => '' !== $phone ? $phone : (string) $order->get_billing_phone(),
			'address' => implode( ', ', array_filter( array( $get( 'address_1' ), $get( 'address_2' ), $get( 'postcode' ) ), 'strlen' ) ),
			'city'    => $get( 'city' ),
			// Some shops take the country off their form: it is then the one of the shop.
			'country' => '' !== $get( 'country' ) ? $get( 'country' ) : WC()->countries->get_base_country(),
		);
	}

	/**
	 * A Tunisian number as +216XXXXXXXX, or null. The rule of packages/domain/src/phone.ts.
	 *
	 * @param string $typed What the customer typed.
	 * @return string|null
	 */
	public static function phone( $typed ) {
		$latin   = strtr( $typed, array_combine( preg_split( '//u', '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', -1, PREG_SPLIT_NO_EMPTY ), array_merge( range( 0, 9 ), range( 0, 9 ) ) ) );
		$compact = preg_replace( '/[\s\x{00A0}().\/-]+/u', '', $latin );
		return is_string( $compact ) && preg_match( '/^(?:\+216|00216|216)?([2-9]\d{7})$/D', $compact, $m ) ? '+216' . $m[1] : null;
	}

	/**
	 * The amount the driver collects, in millimes: what is left to pay of an order paid on delivery, else 0. Null: not in dinars.
	 *
	 * @param \WC_Order $order An order.
	 * @return int|null
	 */
	public static function cod( \WC_Order $order ) {
		if ( 'cod' !== $order->get_payment_method() ) {
			return 0;
		}
		if ( 'TND' !== $order->get_currency() ) {
			return null;
		}
		return max( 0, self::millimes( $order->get_total() ) - self::millimes( $order->get_total_refunded() ) );
	}

	/**
	 * A WooCommerce amount in millimes, with no float product.
	 *
	 * @param string|float $amount For example "48.500".
	 * @return int
	 */
	public static function millimes( $amount ) {
		return (int) str_replace( '.', '', number_format( (float) $amount, 3, '.', '' ) );
	}

	/**
	 * The weight of the parcel in grams. An article with no weight: at least the usual weight of the merchant.
	 *
	 * @param \WC_Order $order An order.
	 * @param int       $usual The usual weight.
	 * @return int
	 */
	private static function weight( \WC_Order $order, $usual ) {
		$sum     = 0.0;
		$missing = false;
		foreach ( $order->get_items() as $item ) {
			$product = $item->get_product();
			if ( $product && ! $product->needs_shipping() ) {
				continue;
			}
			$count = self::count( $order, $item );
			if ( $count <= 0 ) {
				continue;
			}
			$one = $product ? (float) wc_get_weight( (float) $product->get_weight(), 'g' ) : 0.0;
			if ( $one > 0 ) {
				$sum += $one * $count;
			} else {
				$missing = true;
			}
		}
		$grams = (int) ceil( round( $sum, 3 ) );
		return max( 1, $missing ? max( $grams, $usual ) : $grams );
	}

	/**
	 * How many of an article leave: without those already paid back.
	 *
	 * @param \WC_Order      $order An order.
	 * @param \WC_Order_Item $item  A line.
	 * @return int|float
	 */
	private static function count( \WC_Order $order, \WC_Order_Item $item ) {
		return $item->get_quantity() + $order->get_qty_refunded_for_item( $item->get_id() );
	}

	/**
	 * What the parcel holds: "2 x Robe, 1 x Foulard".
	 *
	 * @param \WC_Order $order An order.
	 * @return string
	 */
	private static function content( \WC_Order $order ) {
		$lines = array();
		foreach ( $order->get_items() as $item ) {
			$count = self::count( $order, $item );
			if ( $count <= 0 ) {
				continue;
			}
			$lines[] = $count . ' x ' . wp_strip_all_tags( html_entity_decode( $item->get_name(), ENT_QUOTES, 'UTF-8' ) );
		}
		return self::cut( implode( ', ', $lines ) );
	}

	/**
	 * The next pickup window, [start, end] in Unix time, or null in the next two weeks.
	 *
	 * @param array $s   The choices of the merchant.
	 * @param int   $now Unix time.
	 * @return int[]|null
	 */
	public static function slot( array $s, $now ) {
		$zone  = new \DateTimeZone( 'Africa/Tunis' );
		$today = ( new \DateTimeImmutable( '@' . $now ) )->setTimezone( $zone );
		$ready = (int) ( ceil( ( $now + $s['lead_hours'] * HOUR_IN_SECONDS ) / 900 ) * 900 );
		for ( $day = 0; $day <= 14; $day++ ) {
			$date = $today->modify( '+' . $day . ' days' );
			if ( ! in_array( (int) $date->format( 'N' ), $s['pickup_days'], true ) ) {
				continue;
			}
			$start = max( $ready, $date->modify( $s['pickup_from'] )->getTimestamp() );
			$end   = $date->modify( $s['pickup_to'] )->getTimestamp();
			// Less than an hour left, or the whole day when it is shorter: the next day.
			if ( $end - $start >= min( HOUR_IN_SECONDS, $end - $date->modify( $s['pickup_from'] )->getTimestamp() ) ) {
				return array( $start, $end );
			}
		}
		return null;
	}

	/**
	 * At most 300 characters, the limit of the API.
	 *
	 * @param string $text A text.
	 * @return string
	 */
	private static function cut( $text ) {
		return mb_substr( trim( str_replace( "\0", '', $text ) ), 0, 300 );
	}
}
