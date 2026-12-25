package tn.gofast.client;

import android.content.res.Configuration;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Before super.onCreate: it builds the bridge with the plugins known at that time.
        registerPlugin(ContactPickerPlugin.class);
        registerPlugin(FileViewerPlugin.class);
        registerPlugin(PushPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }

    // The manifest keeps the activity when the text size changes, so nothing typed is lost. The WebView reads the size only when
    // it is created: hand it the new one.
    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (getBridge() == null) return;
        getBridge().getWebView().getSettings().setTextZoom(Math.round(100 * newConfig.fontScale));
    }
}
