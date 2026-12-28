<?php
/**
 * What the merchant sees of GOFAST on the orders.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** A box on the order, its order actions and a column in the list, with both ways WooCommerce stores its orders. */
final class Order_Screen {

	const NONCE = 'gofast_order';

	/** Registers the hooks. */
	public static function hooks() {
		add_action( 'add_meta_boxes', array( __CLASS__, 'add_box' ) );
		// After WooCommerce saved the order (40), before it runs the chosen action (50).
		add_action( 'woocommerce_process_shop_order_meta', array( __CLASS__, 'save_box' ), 45 );
		add_filter( 'woocommerce_order_actions', array( __CLASS__, 'actions' ), 10, 2 );
		add_action( 'woocommerce_order_action_gofast_send', array( __CLASS__, 'send' ) );
		add_action( 'woocommerce_order_action_gofast_refresh', array( __CLASS__, 'refresh' ) );
		add_action( 'woocommerce_order_action_gofast_accept_price', array( __CLASS__, 'accept_price' ) );
		add_action( 'woocommerce_order_action_gofast_refuse_price', array( __CLASS__, 'refuse_price' ) );
		foreach ( array( 'manage_woocommerce_page_wc-orders_columns', 'manage_edit-shop_order_columns' ) as $filter ) {
			add_filter( $filter, array( __CLASS__, 'columns' ), 20 );
		}
		foreach ( array( 'manage_woocommerce_page_wc-orders_custom_column', 'manage_shop_order_posts_custom_column' ) as $action ) {
			add_action( $action, array( __CLASS__, 'column' ), 10, 2 );
		}
	}

	/** Adds the box. */
	public static function add_box() {
		$screens = array_unique( array( 'shop_order', wc_get_page_screen_id( 'shop-order' ) ) );
		foreach ( $screens as $screen ) {
			add_meta_box( 'gofast-delivery', '__BRAND_SHORT__', array( __CLASS__, 'box' ), $screen, 'side', 'high' );
		}
	}

	/**
	 * The box.
	 *
	 * @param \WP_Post|\WC_Order $post_or_order The order.
	 */
	public static function box( $post_or_order ) {
		$order = $post_or_order instanceof \WC_Order ? $post_or_order : wc_get_order( $post_or_order->ID );
		if ( ! $order instanceof \WC_Order ) {
			return;
		}
		$state = (string) $order->get_meta( Sender::STATE );
		echo '<p><strong>' . esc_html( self::headline( $order ) ) . '</strong></p>';
		if ( 'sent' === $state ) {
			echo '<p>' . esc_html__( 'Tracking number', 'gofast-delivery' ) . '<br>';
			self::tracking( $order );
			echo '</p>';
			$rows = array(
				array( __( 'Price of the delivery', 'gofast-delivery' ), Text::money( $order->get_meta( Sender::PRICE ) ) ),
				array( __( 'To collect from the customer', 'gofast-delivery' ), Text::money( $order->get_meta( Sender::COD ) ) ),
			);
			foreach ( $rows as $row ) {
				echo '<p>' . esc_html( $row[0] ) . '<br><bdi dir="ltr">' . esc_html( $row[1] ) . '</bdi></p>';
			}
			self::new_price( $order );
		} elseif ( '' !== (string) $order->get_meta( Sender::REASON ) ) {
			echo '<p>' . esc_html( Text::reason( (string) $order->get_meta( Sender::REASON ) ) ) . '</p>';
		}
		if ( ! Sender::can_send( $order ) ) {
			return;
		}
		wp_nonce_field( self::NONCE, 'gofast_nonce' );
		echo '<p><label for="gofast_city">' . esc_html__( 'Delivery area', 'gofast-delivery' ) . '</label><br>';
		Settings_Page::city( 'gofast_city', 'gofast_city', (string) $order->get_meta( Sender::CITY ), false );
		echo '</p>';
		if ( Sender::needs_check( $order ) ) {
			echo '<p><label><input type="checkbox" name="gofast_checked" value="1"> ' . esc_html__( 'I looked in my __BRAND_SHORT__ space: this order is not there', 'gofast-delivery' ) . '</label></p>';
		}
		echo '<p class="description">' . esc_html__( 'To send it, choose "Send to __BRAND_SHORT__" in the order actions.', 'gofast-delivery' ) . '</p>';
	}

	/**
	 * The tracking number, a link to the public tracking page when there is one.
	 *
	 * @param \WC_Order $order A sent order.
	 */
	private static function tracking( \WC_Order $order ) {
		// A span: wp_kses_post() drops a bdi.
		$number = '<span dir="ltr">' . esc_html( (string) $order->get_meta( Sender::TRACKING ) ) . '</span>';
		$url    = (string) $order->get_meta( Sender::TRACKING_URL );
		echo wp_kses_post( '' === $url ? $number : '<a href="' . esc_url( $url ) . '" target="_blank" rel="noopener">' . $number . '</a>' );
	}

	/**
	 * R208: the new price that waits, and the total the person saw, sent back with their answer.
	 *
	 * @param \WC_Order $order A sent order.
	 */
	private static function new_price( \WC_Order $order ) {
		$new = Sender::open_price( $order );
		if ( ! $new ) {
			return;
		}
		echo '<p><strong>' . esc_html__( 'New price after weighing', 'gofast-delivery' ) . '</strong><br><bdi dir="ltr">' . esc_html( Text::money( $new['total'] ) ) . '</bdi></p>';
		echo '<p class="description">' . esc_html(
			'refused' === $new['status']
				? __( 'The new price is refused. Nothing more is charged, the parcel stays at __BRAND_SHORT__ and __BRAND_SHORT__ will contact you.', 'gofast-delivery' )
				: __( 'The delivery waits for your answer. Choose it in the order actions.', 'gofast-delivery' )
		) . '</p>';
		echo '<input type="hidden" name="gofast_price_seen" value="' . esc_attr( (string) $new['total'] ) . '">';
		wp_nonce_field( self::NONCE, 'gofast_nonce' );
	}

	/**
	 * The state of an order in a few words.
	 *
	 * @param \WC_Order $order An order.
	 * @return string
	 */
	private static function headline( \WC_Order $order ) {
		switch ( $order->get_meta( Sender::STATE ) ) {
			case 'sent':
				$new = Sender::open_price( $order );
				if ( $new ) {
					return 'refused' === $new['status'] ? __( 'New price refused', 'gofast-delivery' ) : __( 'New price to accept', 'gofast-delivery' );
				}
				$status = Text::status( (string) $order->get_meta( Sender::STATUS ) );
				return 'yes' === $order->get_meta( Sender::TEST )
					? Text::fill( __( 'Test: {status}', 'gofast-delivery' ), array( 'status' => $status ) )
					: $status;
			case 'queued':
				return __( 'Waiting to be sent', 'gofast-delivery' );
			case 'refused':
				return __( 'Not sent', 'gofast-delivery' );
			case 'unknown':
				return __( 'To check at __BRAND_SHORT__', 'gofast-delivery' );
			default:
				return __( 'Not sent to __BRAND_SHORT__', 'gofast-delivery' );
		}
	}

	/**
	 * Keeps the area a person chose.
	 *
	 * @param int $id The order.
	 */
	public static function save_box( $id ) {
		if ( ! isset( $_POST['gofast_nonce'], $_POST['gofast_city'] ) || ! wp_verify_nonce( sanitize_key( $_POST['gofast_nonce'] ), self::NONCE ) || ! current_user_can( 'edit_shop_orders' ) ) {
			return;
		}
		$order = wc_get_order( $id );
		if ( $order instanceof \WC_Order ) {
			$order->update_meta_data( Sender::CITY, mb_substr( sanitize_text_field( wp_unslash( $_POST['gofast_city'] ) ), 0, 300 ) );
			$order->save_meta_data();
		}
	}

	/**
	 * The actions WooCommerce offers on an order.
	 *
	 * @param array          $actions The actions.
	 * @param \WC_Order|null $order   The order.
	 * @return array
	 */
	public static function actions( $actions, $order = null ) {
		if ( ! $order instanceof \WC_Order ) {
			return $actions;
		}
		if ( Sender::can_send( $order ) ) {
			$actions['gofast_send'] = __( 'Send to __BRAND_SHORT__', 'gofast-delivery' );
		}
		if ( 'sent' === $order->get_meta( Sender::STATE ) ) {
			$actions['gofast_refresh'] = __( 'Read the __BRAND_SHORT__ status', 'gofast-delivery' );
		}
		$new = Sender::open_price( $order );
		if ( $new ) {
			$actions['gofast_accept_price'] = __( 'Accept the new __BRAND_SHORT__ price', 'gofast-delivery' );
			if ( 'pending' === $new['status'] ) {
				$actions['gofast_refuse_price'] = __( 'Refuse the new __BRAND_SHORT__ price', 'gofast-delivery' );
			}
		}
		return $actions;
	}

	/**
	 * Action: send. WooCommerce checked the person and its nonce; ours covers the box.
	 *
	 * @param \WC_Order $order The order.
	 */
	public static function send( \WC_Order $order ) {
		$checked = isset( $_POST['gofast_checked'], $_POST['gofast_nonce'] ) && wp_verify_nonce( sanitize_key( $_POST['gofast_nonce'] ), self::NONCE );
		Sender::send_now( $order->get_id(), (bool) $checked );
	}

	/**
	 * Action: read the status.
	 *
	 * @param \WC_Order $order The order.
	 */
	public static function refresh( \WC_Order $order ) {
		if ( ! Sender::sync_now( $order->get_id() ) ) {
			$order->add_order_note( __( 'The __BRAND_SHORT__ status could not be read. Try again in a few minutes.', 'gofast-delivery' ) );
		}
	}

	/**
	 * Action: accept the new price.
	 *
	 * @param \WC_Order $order The order.
	 */
	public static function accept_price( \WC_Order $order ) {
		self::answer_price( $order, 'accept' );
	}

	/**
	 * Action: refuse the new price.
	 *
	 * @param \WC_Order $order The order.
	 */
	public static function refuse_price( \WC_Order $order ) {
		self::answer_price( $order, 'refuse' );
	}

	/**
	 * Sends the answer with the total that was on the page (RV-05), never one read since.
	 *
	 * @param \WC_Order $order    The order.
	 * @param string    $decision `accept` or `refuse`.
	 */
	private static function answer_price( \WC_Order $order, $decision ) {
		$seen = isset( $_POST['gofast_price_seen'], $_POST['gofast_nonce'] ) && wp_verify_nonce( sanitize_key( $_POST['gofast_nonce'] ), self::NONCE )
			? sanitize_key( $_POST['gofast_price_seen'] )
			: '';
		if ( ! preg_match( '/^\d{1,15}$/D', $seen ) ) {
			$order->add_order_note( __( 'Your answer was not sent: the new price was not on the page. Open the order again.', 'gofast-delivery' ) );
			return;
		}
		Sender::answer_price( $order->get_id(), $decision, (int) $seen );
	}

	/**
	 * Adds the column.
	 *
	 * @param array $columns The columns.
	 * @return array
	 */
	public static function columns( $columns ) {
		$columns['gofast'] = '__BRAND_SHORT__';
		return $columns;
	}

	/**
	 * The column.
	 *
	 * @param string        $column The column.
	 * @param int|\WC_Order $order  The order, or its id.
	 */
	public static function column( $column, $order ) {
		if ( 'gofast' !== $column ) {
			return;
		}
		$order = $order instanceof \WC_Order ? $order : wc_get_order( $order );
		if ( ! $order instanceof \WC_Order || '' === (string) $order->get_meta( Sender::STATE ) ) {
			echo '<span aria-hidden="true">&ndash;</span>';
			return;
		}
		echo esc_html( self::headline( $order ) );
		if ( 'sent' === $order->get_meta( Sender::STATE ) ) {
			echo '<br>';
			self::tracking( $order );
		}
	}
}
