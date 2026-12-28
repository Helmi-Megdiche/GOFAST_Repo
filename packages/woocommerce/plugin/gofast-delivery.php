<?php
/**
 * Plugin Name:          __BRAND__ for WooCommerce
 * Description:          Sends the orders of your shop to __BRAND_SHORT__ and brings their delivery status back.
 * Version:              1.1.0
 * Requires at least:    6.8
 * Requires PHP:         7.4
 * Requires Plugins:     woocommerce
 * WC requires at least: 9.0
 * WC tested up to:      11.4
 * Author:               __BRAND_SHORT__
 * License:              GPL-2.0-or-later
 * Text Domain:          gofast-delivery
 * Update URI:           false
 *
 * @package GoFast\WooCommerce
 */

defined( 'ABSPATH' ) || exit;

define( 'GOFAST_PLUGIN_FILE', __FILE__ );
define( 'GOFAST_PLUGIN_VERSION', '1.1.0' );
if ( ! defined( 'GOFAST_SITE_URL' ) ) {
	// Written when the file is downloaded from the GOFAST website (packages/woocommerce/src/zip.ts).
	define( 'GOFAST_SITE_URL', '__GOFAST_SITE_URL__' );
}

foreach ( array( 'text', 'api', 'settings', 'payload', 'sender', 'webhook', 'settings-page', 'order-screen' ) as $gofast_file ) {
	require_once __DIR__ . '/includes/class-' . $gofast_file . '.php';
}
unset( $gofast_file );

register_deactivation_hook(
	__FILE__,
	static function () {
		wp_clear_scheduled_hook( 'gofast_find_interrupted' );
	}
);

add_action( 'init', array( 'GoFast\WooCommerce\Text', 'load' ), 0 );

add_action(
	'before_woocommerce_init',
	static function () {
		if ( class_exists( 'Automattic\WooCommerce\Utilities\FeaturesUtil' ) ) {
			Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', __FILE__, true );
			Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'cart_checkout_blocks', __FILE__, true );
		}
	}
);

add_action(
	'woocommerce_init',
	static function () {
		GoFast\WooCommerce\Sender::hooks();
		GoFast\WooCommerce\Webhook::hooks();
		GoFast\WooCommerce\Settings_Page::hooks();
		GoFast\WooCommerce\Order_Screen::hooks();
	}
);
