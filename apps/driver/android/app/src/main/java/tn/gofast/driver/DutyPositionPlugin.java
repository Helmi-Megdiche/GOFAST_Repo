package tn.gofast.driver;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import androidx.core.content.ContextCompat;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Starts and stops `DutyPositionService` for the web app and passes it the fixes (LIV-02): events `position` and `unavailable`. */
@CapacitorPlugin(name = "DutyPosition")
public class DutyPositionPlugin extends Plugin {

    private final DutyPositionService.Listener events = new DutyPositionService.Listener() {
        @Override
        public void position(double lat, double lng, float accuracyM, long at) {
            JSObject data = new JSObject();
            data.put("lat", lat);
            data.put("lng", lng);
            data.put("accuracyM", (double) accuracyM);
            data.put("at", at);
            notifyListeners("position", data);
        }

        @Override
        public void unavailable() {
            notifyListeners("unavailable", new JSObject());
        }
    };

    private boolean granted(String permission) {
        return ContextCompat.checkSelfPermission(getContext(), permission) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void start(PluginCall call) {
        // Android lets a location service start only while the app is on the screen.
        if (!getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED)) {
            call.reject("The app is not on the screen", "NOT_VISIBLE");
            return;
        }
        if (!granted(Manifest.permission.ACCESS_FINE_LOCATION) && !granted(Manifest.permission.ACCESS_COARSE_LOCATION)) {
            call.reject("Location is not allowed", "DENIED");
            return;
        }
        Intent intent = new Intent(getContext(), DutyPositionService.class)
            .putExtra("title", call.getString("title", ""))
            .putExtra("body", call.getString("body", ""))
            .putExtra("intervalMs", call.getInt("intervalMs", 15_000).intValue());
        DutyPositionService.listener = events;
        try {
            // Not startForegroundService: a stop just after it would crash the app. The app is visible, so this is allowed.
            getContext().startService(intent);
            call.resolve();
        } catch (IllegalStateException e) {
            call.reject("The service could not start", e);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopReading();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        // A newer page may already be reading: its service stays.
        if (DutyPositionService.listener == events) {
            stopReading();
        }
    }

    private void stopReading() {
        DutyPositionService.listener = null;
        getContext().stopService(new Intent(getContext(), DutyPositionService.class));
    }
}
