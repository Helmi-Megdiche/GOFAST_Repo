package tn.gofast.client;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;

/**
 * APP-04: turns the phone's notifications on and off. A build without google-services.json has no Firebase: "unavailable".
 * The token is the Firebase installation id, which comes back through PushService.onRegistered.
 */
@CapacitorPlugin(name = "Push", permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) })
public class PushPlugin extends Plugin {

    static final String CHANNEL = "orders";
    static final String EXTRA_PATH = "tn.gofast.client.path";
    private static final long REGISTER_MS = 15_000;

    // PushService runs apart from the bridge: what both touch is here, under LOCK.
    static final Object LOCK = new Object();
    private static PushPlugin active;

    private final Handler main = new Handler(Looper.getMainLooper());
    private PluginCall waiting;
    private Runnable deadline;
    private String openedPath;

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("gofast.push", Context.MODE_PRIVATE);
    }

    private boolean available() {
        return !FirebaseApp.getApps(getContext()).isEmpty();
    }

    @Override
    public void load() {
        synchronized (LOCK) {
            active = this;
        }
        // An unregistration that did not get through is asked again.
        SharedPreferences prefs = prefs(getContext());
        if (prefs.getBoolean("asked", false) && !prefs.getBoolean("on", false)) {
            unregister();
        }
        Intent intent = getActivity().getIntent();
        // Reopened from the recent apps, Android replays the old intent: not a new tap.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) {
            openedPath = intent.getStringExtra(EXTRA_PATH);
        }
        intent.removeExtra(EXTRA_PATH);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        String path = intent.getStringExtra(EXTRA_PATH);
        if (path != null) {
            intent.removeExtra(EXTRA_PATH);
            openedPath = path;
            notifyListeners("opened", new JSObject());
        }
    }

    @PluginMethod
    public void opened(PluginCall call) {
        JSObject answer = new JSObject();
        if (openedPath != null) {
            answer.put("path", openedPath);
            openedPath = null;
        }
        call.resolve(answer);
    }

    private String permission() {
        boolean enabled = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return enabled ? "granted" : "denied";
        }
        PermissionState state = getPermissionState("notifications");
        if (state == PermissionState.GRANTED) {
            return enabled ? "granted" : "denied";
        }
        return state == PermissionState.DENIED ? "denied" : "prompt";
    }

    @PluginMethod
    public void state(PluginCall call) {
        JSObject answer = new JSObject();
        answer.put("available", available());
        answer.put("permission", permission());
        answer.put("on", prefs(getContext()).getBoolean("on", false));
        call.resolve(answer);
    }

    @PluginMethod
    public void enable(PluginCall call) {
        if (!available()) {
            call.reject("no Firebase in this build");
        } else if ("prompt".equals(permission())) {
            requestPermissionForAlias("notifications", call, "permitted");
        } else {
            register(call);
        }
    }

    @PermissionCallback
    private void permitted(PluginCall call) {
        register(call);
    }

    private void register(PluginCall call) {
        if (!"granted".equals(permission())) {
            call.reject("notifications are blocked", "DENIED");
            return;
        }
        String channelName = call.getString("channelName");
        if (channelName == null) {
            call.reject("channelName is required");
            return;
        }
        NotificationManager manager = getContext().getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, channelName, NotificationManager.IMPORTANCE_HIGH));
        synchronized (LOCK) {
            drop();
            waiting = call;
            // Written before the request: whatever answers, a later disable() knows there is something to undo.
            prefs(getContext()).edit().putBoolean("asked", true).commit();
            // Already registered, Firebase may not call back: the id it gave before is used then.
            deadline = () -> {
                synchronized (LOCK) {
                    finish(prefs(getContext()).getString("id", null));
                }
            };
            main.postDelayed(deadline, REGISTER_MS);
        }
        try {
            FirebaseMessaging.getInstance().register();
        } catch (RuntimeException e) {
            synchronized (LOCK) {
                finish(null);
            }
        }
    }

    /** Turned on only here, after the server took the token; not when disable() forgot that id meanwhile. */
    @PluginMethod
    public void confirm(PluginCall call) {
        String token = call.getString("token");
        boolean on;
        synchronized (LOCK) {
            SharedPreferences prefs = prefs(getContext());
            on = token != null && token.equals(prefs.getString("id", null));
            if (on) {
                // `asked` again: a late onUnregistered may have cleared it.
                prefs.edit().putBoolean("on", true).putBoolean("asked", true).commit();
            }
        }
        JSObject answer = new JSObject();
        answer.put("on", on);
        call.resolve(answer);
    }

    /** Under LOCK. Answers the waiting enable(), if there is one. */
    private void finish(String id) {
        PluginCall call = waiting;
        if (call == null) {
            return;
        }
        waiting = null;
        main.removeCallbacks(deadline);
        if (id == null) {
            call.reject("the registration failed");
            return;
        }
        JSObject answer = new JSObject();
        answer.put("token", id);
        call.resolve(answer);
    }

    /** Under LOCK. A newer request, or disable(), ends the waiting enable(). */
    private void drop() {
        if (waiting != null) {
            main.removeCallbacks(deadline);
            waiting.reject("replaced");
            waiting = null;
        }
    }

    static void registered(Context context, String id) {
        synchronized (LOCK) {
            // `asked` again: a late onUnregistered of an earlier disable() may have cleared it.
            prefs(context).edit().putString("id", id).putBoolean("asked", true).commit();
            if (active != null) {
                active.finish(id);
            }
        }
    }

    @PluginMethod
    public void disable(PluginCall call) {
        synchronized (LOCK) {
            drop();
            // First and synchronous: from here nothing is shown, whatever happens next.
            prefs(getContext()).edit().putBoolean("on", false).remove("id").commit();
            NotificationManagerCompat.from(getContext()).cancelAll();
        }
        if (prefs(getContext()).getBoolean("asked", false)) {
            unregister();
        }
        call.resolve();
    }

    /** `asked` stays until PushService.onUnregistered says it is done: the next start asks again otherwise. */
    private void unregister() {
        if (!available()) {
            return;
        }
        try {
            FirebaseMessaging.getInstance().unregister();
        } catch (RuntimeException e) {
            // Kept for the next start.
        }
    }
}
