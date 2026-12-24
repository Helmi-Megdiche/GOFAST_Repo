package tn.gofast.client;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

/**
 * APP-04: shows a file of the API in the phone's viewer. One file at a time, in cache/opened/, which the app empties before the next
 * one, at its start and at every end of a session. The viewer gets read access to that file only.
 */
@CapacitorPlugin(name = "FileViewer")
public class FileViewerPlugin extends Plugin {

    @PluginMethod
    public void open(PluginCall call) {
        String name = call.getString("name");
        String mime = call.getString("mime");
        String data = call.getString("data");
        if (name == null || mime == null || data == null) {
            call.reject("name, mime and data are required");
            return;
        }
        try {
            File folder = folder();
            empty(folder);
            if (!folder.isDirectory() && !folder.mkdirs()) {
                call.reject("the file could not be written");
                return;
            }
            File file = new File(folder, safeName(name));
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(Base64.decode(data, Base64.DEFAULT));
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent view = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(view);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("no app opens this file", "NO_VIEWER", e);
        } catch (IOException | RuntimeException e) {
            call.reject("the file could not be opened", e);
        }
    }

    @PluginMethod
    public void clear(PluginCall call) {
        empty(folder());
        // Where Capacitor's camera capture writes the photo of a claim (BridgeWebChromeClient).
        empty(getContext().getExternalFilesDir(Environment.DIRECTORY_PICTURES));
        call.resolve();
    }

    private File folder() {
        return new File(getContext().getCacheDir(), "opened");
    }

    private static void empty(File folder) {
        File[] files = folder == null ? null : folder.listFiles();
        if (files == null) {
            return;
        }
        for (File file : files) {
            file.delete();
        }
    }

    /** No path, no hidden file, not too long for the file system; the end keeps the extension. */
    private static String safeName(String name) {
        String safe = name.replaceAll("[^\\p{L}\\p{N}._-]", "_").replaceAll("^\\.+", "");
        if (safe.length() > 80) {
            safe = safe.substring(safe.length() - 80);
        }
        return safe.isEmpty() ? "file" : safe;
    }
}
