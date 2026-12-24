package tn.gofast.client;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * APP-03: the person picks one phone number in the contacts app. Android gives read access to that number only, so no permission is
 * asked (R902). The answer is { name, phone }, or { cancelled: true }.
 */
@CapacitorPlugin(name = "ContactPicker")
public class ContactPickerPlugin extends Plugin {

    @PluginMethod
    public void pick(PluginCall call) {
        try {
            startActivityForResult(call, new Intent(Intent.ACTION_PICK, Phone.CONTENT_URI), "picked");
        } catch (ActivityNotFoundException e) {
            call.reject("no contacts app", e);
        }
    }

    @ActivityCallback
    private void picked(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }
        Intent data = result.getData();
        Uri contact = data == null ? null : data.getData();
        if (contact == null) {
            call.reject("no contact was returned");
            return;
        }
        String[] columns = { Phone.DISPLAY_NAME, Phone.NUMBER };
        try (Cursor row = getContext().getContentResolver().query(contact, columns, null, null, null)) {
            if (row == null || !row.moveToFirst()) {
                call.reject("the contact could not be read");
                return;
            }
            int nameAt = row.getColumnIndex(Phone.DISPLAY_NAME);
            int numberAt = row.getColumnIndex(Phone.NUMBER);
            String phone = numberAt < 0 ? null : row.getString(numberAt);
            if (phone == null) {
                call.reject("the contact has no phone number");
                return;
            }
            String name = nameAt < 0 ? null : row.getString(nameAt);
            JSObject answer = new JSObject();
            answer.put("name", name == null ? "" : name);
            answer.put("phone", phone);
            call.resolve(answer);
        } catch (RuntimeException e) {
            // A provider may refuse the read (SecurityException) or fail.
            call.reject("the contact could not be read", e);
        }
    }
}
