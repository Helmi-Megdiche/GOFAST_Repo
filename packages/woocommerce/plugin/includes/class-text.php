<?php
/**
 * The texts of the module, in English here and in French and Arabic in languages/ (built from packages/i18n).
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** Texts shown to the merchant. */
final class Text {

	/** Loads the language of the person: any French, any Arabic, otherwise English. */
	public static function load() {
		$language = substr( determine_locale(), 0, 2 );
		if ( in_array( $language, array( 'fr', 'ar' ), true ) ) {
			// WordPress reads fr.l10n.php when it is asked for fr.mo.
			load_textdomain( 'gofast-delivery', dirname( GOFAST_PLUGIN_FILE ) . '/languages/' . $language . '.mo' );
		}
	}

	/**
	 * Puts values in the {places} of a text. Plain text: escape the result.
	 *
	 * @param string                $text   A translated text.
	 * @param array<string, string> $values Value by place name.
	 * @return string
	 */
	public static function fill( $text, array $values ) {
		$pairs = array();
		foreach ( $values as $name => $value ) {
			$pairs[ '{' . $name . '}' ] = (string) $value;
		}
		return strtr( $text, $pairs );
	}

	/**
	 * Millimes as "48,500 TND".
	 *
	 * @param int $millimes An amount.
	 * @return string
	 */
	public static function money( $millimes ) {
		$millimes = (int) $millimes;
		return number_format( intdiv( $millimes, 1000 ), 0, '', ' ' ) . ',' . sprintf( '%03d', $millimes % 1000 ) . ' TND';
	}

	/**
	 * The name of a GOFAST status.
	 *
	 * @param string $status A status of the GOFAST API.
	 * @return string
	 */
	public static function status( $status ) {
		$names = array(
			'received'            => __( 'Received by __BRAND_SHORT__', 'gofast-delivery' ),
			'confirmed'           => __( 'Confirmed', 'gofast-delivery' ),
			'assigned'            => __( 'Driver assigned', 'gofast-delivery' ),
			'pickup_failed'       => __( 'Pickup failed', 'gofast-delivery' ),
			'picked_up'           => __( 'Picked up', 'gofast-delivery' ),
			'in_transit'          => __( 'On the way', 'gofast-delivery' ),
			'delivered'           => __( 'Delivered', 'gofast-delivery' ),
			'partially_delivered' => __( 'Partially delivered', 'gofast-delivery' ),
			'returned'            => __( 'Returned', 'gofast-delivery' ),
			'lost'                => __( 'Lost', 'gofast-delivery' ),
			'canceled'            => __( 'Canceled at __BRAND_SHORT__', 'gofast-delivery' ),
		);
		return isset( $names[ $status ] ) ? $names[ $status ] : $status;
	}

	/**
	 * Why an order was not sent, in plain words.
	 *
	 * @param string $reason Our own code, or "field:reason" as the API gives it.
	 * @return string
	 */
	public static function reason( $reason ) {
		$texts = array(
			'notConnected'                     => __( 'The shop is not connected to __BRAND_SHORT__. Open WooCommerce > __BRAND_SHORT__.', 'gofast-delivery' ),
			'notReady'                         => __( 'Fill in the pickup address in WooCommerce > __BRAND_SHORT__.', 'gofast-delivery' ),
			'nothingToShip'                    => __( 'This order has nothing to deliver.', 'gofast-delivery' ),
			'localPickup'                      => __( 'The customer collects this order in the shop.', 'gofast-delivery' ),
			'country'                          => __( '__BRAND_SHORT__ delivers in Tunisia only.', 'gofast-delivery' ),
			'phone'                            => __( 'The phone number is not a Tunisian number of 8 digits. Correct it in the order.', 'gofast-delivery' ),
			'address'                          => __( 'The name, the address or the city of the recipient is missing.', 'gofast-delivery' ),
			'codCurrency'                      => __( 'The amount to collect must be in Tunisian dinars.', 'gofast-delivery' ),
			'noSlot'                           => __( 'No pickup time is open in the next two weeks. Check the pickup days and hours.', 'gofast-delivery' ),
			'orderClosed'                      => __( 'The order is canceled, failed or refunded.', 'gofast-delivery' ),
			'interrupted'                      => __( 'The sending was interrupted. Send the order again from the order actions.', 'gofast-delivery' ),
			'key'                              => __( '__BRAND_SHORT__ refuses the key. It was revoked, or it is not the right one.', 'gofast-delivery' ),
			'unknown'                          => __( '__BRAND_SHORT__ did not answer clearly: the delivery may exist already. Look in your __BRAND_SHORT__ space before you send it again.', 'gofast-delivery' ),
			'recipient.city:outOfZone'         => __( '__BRAND_SHORT__ does not know this city or does not deliver there. Choose the area below, then send the order again.', 'gofast-delivery' ),
			'pickup.city:outOfZone'            => __( '__BRAND_SHORT__ does not pick up in this city. Correct it in WooCommerce > __BRAND_SHORT__.', 'gofast-delivery' ),
			'account:phoneNotVerified'         => __( 'The person who created the key must verify their phone in the __BRAND_SHORT__ space.', 'gofast-delivery' ),
			'account:accountSuspended'         => __( 'Your __BRAND_SHORT__ account is suspended.', 'gofast-delivery' ),
			'account:contractRequired'         => __( '__BRAND_SHORT__ has not approved your contract yet: only a test key works.', 'gofast-delivery' ),
			'payment_mode:contractRequired'    => __( 'Payment on account needs a contract approved by __BRAND_SHORT__.', 'gofast-delivery' ),
			'payment_mode:invoiceOverdue'      => __( 'An __BRAND_SHORT__ invoice is overdue: payment on account is stopped.', 'gofast-delivery' ),
			'payment_mode:creditLimitExceeded' => __( 'Your __BRAND_SHORT__ credit limit is reached.', 'gofast-delivery' ),
			'pickup.start_at:slotInvalid'      => __( 'The pickup time is not possible. Check the pickup days and hours.', 'gofast-delivery' ),
			'parcels.0.weight_g:tooHeavy'      => __( 'The parcel is too heavy for __BRAND_SHORT__.', 'gofast-delivery' ),
			'parcels:contractRequired'         => __( 'Cash to collect needs a contract approved by __BRAND_SHORT__.', 'gofast-delivery' ),
			'parcels:codAboveCeiling'          => __( 'The amount to collect is above the __BRAND_SHORT__ limit.', 'gofast-delivery' ),
		);
		return isset( $texts[ $reason ] )
			? $texts[ $reason ]
			: self::fill( __( '__BRAND_SHORT__ refused the order ({reason}).', 'gofast-delivery' ), array( 'reason' => $reason ) );
	}
}
