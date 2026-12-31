<?php
/**
 * WooCommerce > GOFAST: the key, then the pickup and the offer.
 *
 * @package GoFast\WooCommerce
 */

namespace GoFast\WooCommerce;

defined( 'ABSPATH' ) || exit;

/** One page, three forms. Each needs the right to manage the shop and its own nonce. */
final class Settings_Page {

	const SLUG = 'gofast-delivery';
	const CAP  = 'manage_woocommerce';

	/** Registers the hooks. */
	public static function hooks() {
		add_action( 'admin_menu', array( __CLASS__, 'menu' ), 60 );
		foreach ( array( 'connect', 'disconnect', 'save' ) as $what ) {
			add_action( 'admin_post_gofast_' . $what, array( __CLASS__, $what ) );
		}
		add_filter(
			'plugin_action_links_' . plugin_basename( GOFAST_PLUGIN_FILE ),
			static function ( $links ) {
				array_unshift( $links, '<a href="' . esc_url( self::url() ) . '">' . esc_html__( 'Settings', 'gofast-delivery' ) . '</a>' );
				return $links;
			}
		);
	}

	/** Adds the page to the WooCommerce menu. */
	public static function menu() {
		add_submenu_page( 'woocommerce', '__BRAND_SHORT__', '__BRAND_SHORT__', self::CAP, self::SLUG, array( __CLASS__, 'render' ) );
	}

	/** The address of the page. */
	public static function url() {
		return admin_url( 'admin.php?page=' . self::SLUG );
	}

	/** Form: the key. */
	public static function connect() {
		self::guard( 'gofast_connect' );
		// phpcs:ignore WordPress.Security.NonceVerification.Missing -- guard() did.
		$key = isset( $_POST['gofast_key'] ) ? sanitize_text_field( wp_unslash( $_POST['gofast_key'] ) ) : '';
		self::back( Settings::connect( $key ) );
	}

	/** Form: forget the key. */
	public static function disconnect() {
		self::guard( 'gofast_disconnect' );
		self::back( Settings::disconnect() );
	}

	/** Form: the choices. */
	public static function save() {
		self::guard( 'gofast_save' );
		// phpcs:ignore WordPress.Security.NonceVerification.Missing, WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- guard() did; clean() checks each value.
		$input = isset( $_POST['gofast'] ) && is_array( $_POST['gofast'] ) ? wp_unslash( $_POST['gofast'] ) : array();
		$clean = Settings::clean( $input );
		if ( is_string( $clean ) ) {
			// What was typed is not lost.
			set_transient( 'gofast_typed_' . get_current_user_id(), $input, MINUTE_IN_SECONDS );
			self::back( $clean );
		}
		update_option( Settings::OPTION, $clean );
		self::back( 'saved' );
	}

	/**
	 * Stops a person who may not do this, and a request that does not come from the page.
	 *
	 * @param string $action The nonce.
	 */
	private static function guard( $action ) {
		if ( ! current_user_can( self::CAP ) ) {
			wp_die( esc_html__( 'You are not allowed to do this.', 'gofast-delivery' ), '', array( 'response' => 403 ) );
		}
		check_admin_referer( $action );
	}

	/**
	 * Back to the page, with a notice.
	 *
	 * @param string $notice A code of notice().
	 */
	private static function back( $notice ) {
		wp_safe_redirect( add_query_arg( 'gofast_notice', $notice, self::url() ) );
		exit;
	}

	/**
	 * What to tell after a form: [is it good news, text], or null.
	 *
	 * @param string $code A code.
	 * @return array|null
	 */
	private static function notice( $code ) {
		$texts = array(
			'connected'        => array( true, __( 'The shop is connected to __BRAND_SHORT__.', 'gofast-delivery' ) ),
			'disconnected'     => array( true, __( 'The shop is no longer connected to __BRAND_SHORT__.', 'gofast-delivery' ) ),
			'disconnectedHere' => array( true, __( 'The key is erased here, but __BRAND_SHORT__ did not answer. Delete the webhook of this shop in your __BRAND_SHORT__ space.', 'gofast-delivery' ) ),
			'saved'            => array( true, __( 'Settings saved.', 'gofast-delivery' ) ),
			'badKey'           => array( false, __( 'This is not an __BRAND_SHORT__ key. A key starts with fg_live_ or fg_test_.', 'gofast-delivery' ) ),
			'keyRefused'       => array( false, Text::reason( 'key' ) ),
			'needContract'     => array( false, Text::reason( 'account:contractRequired' ) ),
			'needAdmin'        => array( false, __( 'The key must be created by an administrator of your company at __BRAND_SHORT__.', 'gofast-delivery' ) ),
			'needHttps'        => array( false, __( 'The address of your shop must start with https:// so that __BRAND_SHORT__ can send the statuses.', 'gofast-delivery' ) ),
			'urlRefused'       => array( false, __( '__BRAND_SHORT__ cannot send the statuses to this shop: its address must be public, with a domain name and no port number.', 'gofast-delivery' ) ),
			'tooManyWebhooks'  => array( false, __( 'Your company has too many webhooks at __BRAND_SHORT__. Delete one in your __BRAND_SHORT__ space.', 'gofast-delivery' ) ),
			'noAnswer'         => array( false, __( '__BRAND_SHORT__ does not answer. Try again in a few minutes.', 'gofast-delivery' ) ),
			'needAddress'      => array( false, __( 'Not saved: the pickup address and its area are needed.', 'gofast-delivery' ) ),
			'badHours'         => array( false, __( 'Not saved: choose at least one day, and an end time after the start time.', 'gofast-delivery' ) ),
			'badWeight'        => array( false, __( 'Not saved: the usual weight must be at least 1 gram.', 'gofast-delivery' ) ),
		);
		return isset( $texts[ $code ] ) ? $texts[ $code ] : null;
	}

	/** The page. */
	public static function render() {
		if ( ! current_user_can( self::CAP ) ) {
			return;
		}
		$c = Settings::connection();
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- Only picks one of our own texts.
		$notice = self::notice( isset( $_GET['gofast_notice'] ) ? sanitize_text_field( wp_unslash( $_GET['gofast_notice'] ) ) : '' );
		$s      = Settings::all();
		$typed  = get_transient( 'gofast_typed_' . get_current_user_id() );
		if ( is_array( $typed ) ) {
			delete_transient( 'gofast_typed_' . get_current_user_id() );
			$s = array_merge(
				$s,
				array(
					'pickup_days' => array(),
					'auto'        => false,
				),
				array_intersect_key( $typed, $s )
			);
		}
		?>
		<div class="wrap">
			<h1>__BRAND_SHORT__</h1>
			<?php if ( $notice ) : ?>
				<div class="notice <?php echo $notice[0] ? 'notice-success' : 'notice-error'; ?>" role="<?php echo $notice[0] ? 'status' : 'alert'; ?>"><p><?php echo esc_html( $notice[1] ); ?></p></div>
			<?php endif; ?>
			<?php if ( $c && ! Settings::is_ready() ) : ?>
				<div class="notice notice-warning"><p><?php esc_html_e( 'No order is sent yet: fill in the pickup address below.', 'gofast-delivery' ); ?></p></div>
			<?php endif; ?>

			<h2><?php esc_html_e( 'Connection', 'gofast-delivery' ); ?></h2>
			<?php if ( $c ) : ?>
				<p>
					<strong><?php echo 'live' === $c['mode'] ? esc_html__( 'Connected. The orders are real deliveries.', 'gofast-delivery' ) : esc_html__( 'Connected with a test key. No order is delivered or invoiced.', 'gofast-delivery' ); ?></strong>
					<?php esc_html_e( 'Key:', 'gofast-delivery' ); ?>
					<code dir="ltr"><?php echo esc_html( 'fg_' . $c['mode'] . '_…' . substr( $c['key'], -4 ) ); ?></code>
				</p>
			<?php else : ?>
				<p><?php esc_html_e( 'Create a key in your __BRAND_SHORT__ space (API and webhooks), then paste it here. Start with a test key.', 'gofast-delivery' ); ?></p>
			<?php endif; ?>
			<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
				<input type="hidden" name="action" value="gofast_connect">
				<?php wp_nonce_field( 'gofast_connect' ); ?>
				<label for="gofast_key"><?php echo $c ? esc_html__( 'Another key', 'gofast-delivery' ) : esc_html__( '__BRAND_SHORT__ key', 'gofast-delivery' ); ?></label>
				<input type="password" id="gofast_key" name="gofast_key" class="regular-text" dir="ltr" autocomplete="off" required>
				<?php submit_button( __( 'Connect', 'gofast-delivery' ), $c ? 'secondary' : 'primary', 'submit', false ); ?>
			</form>
			<?php if ( $c ) : ?>
				<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
					<input type="hidden" name="action" value="gofast_disconnect">
					<?php wp_nonce_field( 'gofast_disconnect' ); ?>
					<p><button type="submit" class="button-link button-link-delete"><?php esc_html_e( 'Disconnect the shop', 'gofast-delivery' ); ?></button></p>
				</form>
			<?php endif; ?>

			<h2><?php esc_html_e( 'Pickup and offer', 'gofast-delivery' ); ?></h2>
			<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
				<input type="hidden" name="action" value="gofast_save">
				<?php wp_nonce_field( 'gofast_save' ); ?>
				<table class="form-table" role="presentation">
					<?php
					self::row(
						'pickup_address',
						__( 'Pickup address', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::input(
								$id,
								'pickup_address',
								$s,
								array(
									'type'      => 'text',
									'maxlength' => '300',
									'required'  => 'required',
								)
							);
						}
					);
					self::row(
						'pickup_city',
						__( 'Pickup area (délégation)', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::city( $id, 'gofast[pickup_city]', (string) $s['pickup_city'], true );
						}
					);
					self::row(
						'pickup_landmark',
						__( 'Landmark (optional)', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::input(
								$id,
								'pickup_landmark',
								$s,
								array(
									'type'      => 'text',
									'maxlength' => '300',
								)
							);
						}
					);
					?>
					<tr>
						<th scope="row"><?php esc_html_e( 'Pickup days', 'gofast-delivery' ); ?></th>
						<td><fieldset><legend class="screen-reader-text"><?php esc_html_e( 'Pickup days', 'gofast-delivery' ); ?></legend>
						<?php
						global $wp_locale;
						foreach ( range( 1, 7 ) as $day ) {
							printf(
								'<span style="display:inline-block;margin-inline-end:1.5em"><label><input type="checkbox" name="gofast[pickup_days][]" value="%1$d" %2$s> %3$s</label></span>',
								(int) $day,
								checked( in_array( $day, array_map( 'intval', (array) $s['pickup_days'] ), true ), true, false ),
								esc_html( $wp_locale->get_weekday( $day % 7 ) )
							);
						}
						?>
						</fieldset></td>
					</tr>
					<?php
					self::row(
						'pickup_from',
						__( 'Pickup from', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::input(
								$id,
								'pickup_from',
								$s,
								array(
									'type'     => 'time',
									'required' => 'required',
								)
							);
						}
					);
					self::row(
						'pickup_to',
						__( 'Pickup until', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::input(
								$id,
								'pickup_to',
								$s,
								array(
									'type'     => 'time',
									'required' => 'required',
								)
							);
						}
					);
					self::row(
						'lead_hours',
						__( 'Hours you need to prepare an order', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::input(
								$id,
								'lead_hours',
								$s,
								array(
									'type'     => 'number',
									'min'      => '0',
									'max'      => '72',
									'required' => 'required',
								)
							);
						}
					);
					$choices = array(
						'service'      => array(
							__( 'Offer', 'gofast-delivery' ),
							array(
								'standard' => __( 'Standard', 'gofast-delivery' ),
								'express'  => __( 'Express', 'gofast-delivery' ),
							),
						),
						'payment_mode' => array(
							__( 'How you pay the delivery', 'gofast-delivery' ),
							array(
								'cashPickup' => __( 'Cash at pickup', 'gofast-delivery' ),
								'account'    => __( 'On account (approved contract)', 'gofast-delivery' ),
							),
						),
						'parcel_type'  => array(
							__( 'Usual parcel', 'gofast-delivery' ),
							array(
								'document' => __( 'Document', 'gofast-delivery' ),
								'small'    => __( 'Small parcel', 'gofast-delivery' ),
								'medium'   => __( 'Medium parcel', 'gofast-delivery' ),
								'large'    => __( 'Large parcel', 'gofast-delivery' ),
							),
						),
					);
					foreach ( $choices as $name => $choice ) {
						self::row(
							$name,
							$choice[0],
							static function ( $id ) use ( $name, $choice, $s ) {
								self::select( $id, 'gofast[' . $name . ']', $choice[1], (string) $s[ $name ] );
							}
						);
					}
					self::row(
						'default_weight_g',
						__( 'Weight in grams when a product has none', 'gofast-delivery' ),
						static function ( $id ) use ( $s ) {
							self::input(
								$id,
								'default_weight_g',
								$s,
								array(
									'type'     => 'number',
									'min'      => '1',
									'required' => 'required',
								)
							);
						}
					);
					?>
					<tr>
						<th scope="row"><?php esc_html_e( 'Sending', 'gofast-delivery' ); ?></th>
						<td><label><input type="checkbox" name="gofast[auto]" value="1" <?php checked( ! empty( $s['auto'] ) ); ?>> <?php esc_html_e( 'Send each order by itself when it becomes "Processing"', 'gofast-delivery' ); ?></label>
						<p class="description"><?php esc_html_e( 'Otherwise open the order and choose "Send to __BRAND_SHORT__" in the order actions.', 'gofast-delivery' ); ?></p></td>
					</tr>
				</table>
				<?php submit_button( __( 'Save', 'gofast-delivery' ) ); ?>
			</form>
		</div>
		<?php
	}

	/**
	 * A row of the form, with its label.
	 *
	 * @param string   $name  The name of the choice.
	 * @param string   $label Its label.
	 * @param callable $field Prints the field; receives its id.
	 */
	private static function row( $name, $label, callable $field ) {
		$id = 'gofast_' . $name;
		echo '<tr><th scope="row"><label for="' . esc_attr( $id ) . '">' . esc_html( $label ) . '</label></th><td>';
		$field( $id );
		echo '</td></tr>';
	}

	/**
	 * An input of the form.
	 *
	 * @param string $id         The id.
	 * @param string $name       The name of the choice.
	 * @param array  $s          The choices.
	 * @param array  $attributes Our own attributes.
	 */
	private static function input( $id, $name, array $s, array $attributes ) {
		$value = is_scalar( $s[ $name ] ) ? (string) $s[ $name ] : '';
		echo '<input id="' . esc_attr( $id ) . '" name="' . esc_attr( 'gofast[' . $name . ']' ) . '" value="' . esc_attr( $value ) . '"';
		echo 'text' === $attributes['type'] ? ' class="regular-text"' : '';
		foreach ( $attributes as $attribute => $text ) {
			echo ' ' . esc_attr( $attribute ) . '="' . esc_attr( $text ) . '"';
		}
		echo '>';
	}

	/**
	 * A list.
	 *
	 * @param string $id      The id.
	 * @param string $name    The name of the field.
	 * @param array  $options Text by value.
	 * @param string $chosen  The value.
	 */
	private static function select( $id, $name, array $options, $chosen ) {
		echo '<select id="' . esc_attr( $id ) . '" name="' . esc_attr( $name ) . '">';
		foreach ( $options as $value => $text ) {
			echo '<option value="' . esc_attr( $value ) . '" ' . selected( (string) $value, $chosen, false ) . '>' . esc_html( $text ) . '</option>';
		}
		echo '</select>';
	}

	/**
	 * The areas GOFAST serves, in a list; a plain field when the list cannot be read.
	 *
	 * @param string $id       The id.
	 * @param string $name     The name of the field.
	 * @param string $chosen   The value.
	 * @param bool   $required Whether it must be filled.
	 */
	public static function city( $id, $name, $chosen, $required ) {
		$cities = Api::cities();
		if ( ! $cities ) {
			echo '<input type="text" maxlength="300" id="' . esc_attr( $id ) . '" name="' . esc_attr( $name ) . '" value="' . esc_attr( $chosen ) . '"' . ( $required ? ' required' : '' ) . '>';
			return;
		}
		if ( '' !== $chosen && ! in_array( $chosen, $cities, true ) ) {
			array_unshift( $cities, $chosen );
		}
		$empty = $required ? __( 'Choose an area', 'gofast-delivery' ) : __( 'The city of the order', 'gofast-delivery' );
		self::select( $id, $name, array( '' => $empty ) + array_combine( $cities, $cities ), $chosen );
	}
}
