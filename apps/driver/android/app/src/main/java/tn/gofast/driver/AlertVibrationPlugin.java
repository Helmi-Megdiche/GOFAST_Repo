package tn.gofast.driver;

import android.content.Context;
import android.media.AudioAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import com.getcapacitor.JSArray;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONException;

/**
 * The vibration of the mission alert (LIV-03, GH-449). It is marked as an alarm (PROVISIONAL): Android files the vibration of a web page, and a
 * short one with no mark, as touch feedback and drops it on a phone where touch feedback is off.
 */
@CapacitorPlugin(name = "AlertVibration")
public class AlertVibrationPlugin extends Plugin {

    private static final AudioAttributes ALARM = new AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build();

    private Vibrator vibrator() {
        return (Vibrator) getContext().getSystemService(Context.VIBRATOR_SERVICE);
    }

    /** Plays `pattern` once: on, off, on... in milliseconds, as in `navigator.vibrate`. */
    @PluginMethod
    public void vibrate(PluginCall call) {
        JSArray pattern = call.getArray("pattern");
        if (pattern == null || pattern.length() == 0) {
            call.reject("pattern is required");
            return;
        }
        try {
            // Android's waveform starts with a pause.
            long[] timings = new long[pattern.length() + 1];
            for (int i = 0; i < pattern.length(); i++) {
                timings[i + 1] = pattern.getLong(i);
            }
            vibrator().vibrate(VibrationEffect.createWaveform(timings, -1), ALARM);
            call.resolve();
        } catch (JSONException | IllegalArgumentException e) {
            call.reject("pattern is not valid", e);
        }
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        vibrator().cancel();
        call.resolve();
    }
}
