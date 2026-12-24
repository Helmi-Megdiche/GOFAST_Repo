<?php
/**
 * Removes the key, the choices and the address GOFAST sends to. The orders keep what they know of their delivery.
 *
 * @package GoFast\WooCommerce
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;

require_once __DIR__ . '/gofast-delivery.php';

GoFast\WooCommerce\Settings::disconnect();
delete_option( GoFast\WooCommerce\Settings::OPTION );
wp_clear_scheduled_hook( GoFast\WooCommerce\Sender::CRON );
delete_transient( 'gofast_cities' );
