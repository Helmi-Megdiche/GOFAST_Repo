package tn.gofast.driver;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.core.location.LocationListenerCompat;
import androidx.core.location.LocationManagerCompat;
import androidx.core.location.LocationRequestCompat;

/**
 * Reads the position during the duty period, screen locked included (LIV-02): a foreground service with its notification, so the
 * driver sees it. It only reads and hands each fix to the plugin; the web app sends. Nothing about a position is stored or logged.
 */
public class DutyPositionService extends Service {

    interface Listener {
        void position(double lat, double lng, float accuracyM, long at);

        void unavailable();
    }

    /** Set by the plugin before the start, cleared at the stop. */
    static volatile Listener listener;

    private static final String CHANNEL = "duty-position";
    private static final int NOTIFICATION_ID = 1;
    private static final long WAKE_MS = 10_000;
    private static final long GPS_FRESH_MS = 30_000;

    private LocationManager locations;
    private PowerManager.WakeLock wakeLock;
    private long lastGpsAt;

    private final LocationListenerCompat fixes = new LocationListenerCompat() {
        @Override
        public void onLocationChanged(Location location) {
            onFix(location);
        }

        @Override
        public void onProviderDisabled(String provider) {
            // One provider off is not the location switched off.
            if (!LocationManagerCompat.isLocationEnabled(locations)) {
                tellUnavailable();
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        locations = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gofast:duty-position");
        wakeLock.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification(intent.getStringExtra("title"), intent.getStringExtra("body")),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            );
        } catch (SecurityException | IllegalStateException e) {
            // No location permission, or the app left the screen before this ran.
            tellUnavailable();
            stopSelf();
            return START_NOT_STICKY;
        }
        // A second start only refreshes the notification and the requests.
        LocationManagerCompat.removeUpdates(locations, fixes);
        requestFixes(intent.getIntExtra("intervalMs", 15_000));
        // Not sticky: Android does not let a location service restart from the background without the "all the time" permission.
        return START_NOT_STICKY;
    }

    private Notification notification(String title, String body) {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        // Low: it stays in the shade without a sound. The name is the title, so it follows the app's language.
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_LOW));
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_position)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE);
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open != null) {
            builder.setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE));
        }
        return builder.build();
    }

    private void requestFixes(int intervalMs) {
        LocationRequestCompat request = new LocationRequestCompat.Builder(intervalMs)
            .setQuality(LocationRequestCompat.QUALITY_HIGH_ACCURACY)
            .build();
        boolean asked = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && locations.getAllProviders().contains(LocationManager.FUSED_PROVIDER)) {
            asked = listen(LocationManager.FUSED_PROVIDER, request);
        } else {
            // GPS needs the exact position permission; the network one works with the approximate one.
            if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                asked = listen(LocationManager.GPS_PROVIDER, request);
            }
            asked = listen(LocationManager.NETWORK_PROVIDER, request) || asked;
        }
        // Switched off: the requests stay, and the fixes come back when it is switched on.
        if (!asked || !LocationManagerCompat.isLocationEnabled(locations)) {
            tellUnavailable();
        }
    }

    private boolean listen(String provider, LocationRequestCompat request) {
        if (!locations.getAllProviders().contains(provider)) {
            return false;
        }
        try {
            LocationManagerCompat.requestLocationUpdates(locations, provider, request, fixes, Looper.getMainLooper());
            return true;
        } catch (SecurityException e) {
            return false;
        }
    }

    private void onFix(Location location) {
        if (!location.hasAccuracy()) {
            return;
        }
        if (LocationManager.GPS_PROVIDER.equals(location.getProvider())) {
            lastGpsAt = SystemClock.elapsedRealtime();
        } else if (LocationManager.NETWORK_PROVIDER.equals(location.getProvider())) {
            if (lastGpsAt != 0 && SystemClock.elapsedRealtime() - lastGpsAt < GPS_FRESH_MS) {
                return;
            }
        }
        // Keeps the phone awake long enough for the web app to send the point.
        wakeLock.acquire(WAKE_MS);
        Listener to = listener;
        if (to != null) {
            // On the phone clock, like the browser's timestamps: now, less the age of the fix.
            long age = (SystemClock.elapsedRealtimeNanos() - location.getElapsedRealtimeNanos()) / 1_000_000L;
            to.position(location.getLatitude(), location.getLongitude(), location.getAccuracy(), System.currentTimeMillis() - age);
        }
    }

    private void tellUnavailable() {
        Listener to = listener;
        if (to != null) {
            to.unavailable();
        }
    }

    /** The app was swiped away: the web app that sends is gone. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        LocationManagerCompat.removeUpdates(locations, fixes);
        if (wakeLock.isHeld()) {
            wakeLock.release();
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
