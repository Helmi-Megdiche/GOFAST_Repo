package tn.gofast.driver;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * The permissions of the screen AL02. Each answer holds all three: "granted", "approximate" (location only), "ask" or "blocked"
 * (Android will not ask again, only the settings can change it).
 */
@CapacitorPlugin(
    name = "PhonePermissions",
    permissions = {
        @Permission(
            alias = "location",
            strings = { Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION }
        ),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class PhonePermissionsPlugin extends Plugin {

    @PluginMethod
    public void check(PluginCall call) {
        call.resolve(states());
    }

    @PluginMethod
    public void request(PluginCall call) {
        String name = call.getString("name", "");
        String state;
        switch (name) {
            case "location":
                state = location();
                break;
            case "notifications":
                state = notifications();
                break;
            case "camera":
                state = camera();
                break;
            default:
                call.reject("name is not valid");
                return;
        }
        // Nothing to ask. Below API 33 notifications have no dialog: they read "granted" or "blocked".
        if (state.equals("granted") || state.equals("blocked")) {
            call.resolve(states());
            return;
        }
        requestPermissionForAlias(name, call, "afterDialog");
    }

    @PermissionCallback
    private void afterDialog(PluginCall call) {
        call.resolve(states());
    }

    /** The settings page of this app. On Xiaomi phones it also holds the battery and autostart choices. */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Uri app = Uri.fromParts("package", getContext().getPackageName(), null);
        getContext()
            .startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        call.resolve();
    }

    private JSObject states() {
        JSObject answer = new JSObject();
        answer.put("location", location());
        answer.put("notifications", notifications());
        answer.put("camera", camera());
        return answer;
    }

    private boolean granted(String permission) {
        return ContextCompat.checkSelfPermission(getContext(), permission) == PackageManager.PERMISSION_GRANTED;
    }

    private String askOrBlocked(String alias) {
        return getPermissionState(alias) == PermissionState.DENIED ? "blocked" : "ask";
    }

    private String location() {
        if (granted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            return "granted";
        }
        return granted(Manifest.permission.ACCESS_COARSE_LOCATION) ? "approximate" : askOrBlocked("location");
    }

    private String notifications() {
        if (NotificationManagerCompat.from(getContext()).areNotificationsEnabled()) {
            return "granted";
        }
        // Switched off in the settings (or no dialog before API 33): only the settings can turn them on.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || granted(Manifest.permission.POST_NOTIFICATIONS)) {
            return "blocked";
        }
        return askOrBlocked("notifications");
    }

    private String camera() {
        return granted(Manifest.permission.CAMERA) ? "granted" : askOrBlocked("camera");
    }
}
