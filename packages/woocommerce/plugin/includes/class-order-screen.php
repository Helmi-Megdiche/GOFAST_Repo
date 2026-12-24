<?php
/**
 * What the merchant sees of GOFAST on the orders.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** A box on the order, two order actions and a column in the list, with both ways WooCommerce stores its orders. */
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
			add_meta_box( 'gofast-delivery', 'GOFAST', array( __CLASS__, 'box' ), $screen, 'side', 'high' );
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
			$rows = array(
				array( __( 'Tracking number', 'gofast-delivery' ), (string) $order->get_meta( Sender::TRACKING ) ),
				array( __( 'Price of the delivery', 'gofast-delivery' ), Text::money( $order->get_meta( Sender::PRICE ) ) ),
				array( __( 'To collect from the customer', 'gofast-delivery' ), Text::money( $order->get_meta( Sender::COD ) ) ),
			);
			foreach ( $rows as $row ) {
				echo '<p>' . esc_html( $row[0] ) . '<br><bdi dir="ltr">' . esc_html( $row[1] ) . '</bdi></p>';
			}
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
			echo '<p><label><input type="checkbox" name="gofast_checked" value="1"> ' . esc_html__( 'I looked in my GOFAST space: this order is not there', 'gofast-delivery' ) . '</label></p>';
		}
		echo '<p class="description">' . esc_html__( 'To send it, choose "Send to GOFAST" in the order actions.', 'gofast-delivery' ) . '</p>';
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
				$status = Text::status( (string) $order->get_meta( Sender::STATUS ) );
				return 'yes' === $order->get_meta( Sender::TEST )
					? Text::fill( __( 'Test: {status}', 'gofast-delivery' ), array( 'status' => $status ) )
					: $status;
			case 'queued':
				return __( 'Waiting to be sent', 'gofast-delivery' );
			case 'refused':
				return __( 'Not sent', 'gofast-delivery' );
			case 'unknown':
				return __( 'To check at GOFAST', 'gofast-delivery' );
			default:
				return __( 'Not sent to GOFAST', 'gofast-delivery' );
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
			$actions['gofast_send'] = __( 'Send to GOFAST', 'gofast-delivery' );
		}
		if ( 'sent' === $order->get_meta( Sender::STATE ) ) {
			$actions['gofast_refresh'] = __( 'Read the GOFAST status', 'gofast-delivery' );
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
			$order->add_order_note( __( 'The GOFAST status could not be read. Try again in a few minutes.', 'gofast-delivery' ) );
		}
	}

	/**
	 * Adds the column.
	 *
	 * @param array $columns The columns.
	 * @return array
	 */
	public static function columns( $columns ) {
		$columns['gofast'] = 'GOFAST';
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
			echo '<br><bdi dir="ltr">' . esc_html( (string) $order->get_meta( Sender::TRACKING ) ) . '</bdi>';
		}
	}
}
