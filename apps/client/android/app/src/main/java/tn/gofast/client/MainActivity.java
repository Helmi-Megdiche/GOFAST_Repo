package tn.gofast.client;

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
}
