package tn.gofast.client;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/** APP-04: the server sends data only; it is shown here, and only while the person has notifications on. */
public class PushService extends FirebaseMessagingService {

    @Override
    public void onRegistered(@NonNull String installationId) {
        PushPlugin.registered(this, installationId);
    }

    @Override
    public void onUnregistered(@NonNull String installationId) {
        synchronized (PushPlugin.LOCK) {
            // Turned on again meanwhile: the next sign-out still has something to undo.
            if (!PushPlugin.prefs(this).getBoolean("on", false)) {
                PushPlugin.prefs(this).edit().putBoolean("asked", false).commit();
            }
        }
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> data = message.getData();
        String title = data.get("title");
        String body = data.get("body");
        String tag = data.get("tag");
        if (title == null || body == null || tag == null) {
            return;
        }
        Context context = this;
        Intent open = new Intent(context, MainActivity.class)
            .putExtra(PushPlugin.EXTRA_PATH, data.get("url"))
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, PushPlugin.CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH);
        synchronized (PushPlugin.LOCK) {
            // Under the lock: a sign-out cannot pass between the check and the notification.
            if (!PushPlugin.prefs(context).getBoolean("on", false)) {
                return;
            }
            try {
                // The same tag replaces the older one.
                NotificationManagerCompat.from(context).notify(tag, 1, notification.build());
            } catch (SecurityException e) {
                // The permission was taken back meanwhile.
            }
        }
    }
}
