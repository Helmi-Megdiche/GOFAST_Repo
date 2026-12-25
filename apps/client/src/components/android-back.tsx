import { useEffect } from "react";
import { useNavigate } from "react-router";
import { installAndroidBack } from "@fastgo/native/android-back";
import { canGoBack, leaveStep } from "~/lib/back";

/** The website's pop-ups are all modal: the last one in the document is on top. */
const openDialog = (): HTMLDialogElement | undefined =>
  [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);

/** As Escape does: `cancel` first, which a locked pop-up refuses. True when there was one. */
function closeDialog(): boolean {
  const dialog = openDialog();
  if (!dialog) return false;
  if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  return true;
}

/** Renders nothing: wires the Android Back button to the router (native app only). */
export function AndroidBack() {
  const navigate = useNavigate();
  useEffect(
    () =>
      installAndroidBack({
        // An open pop-up takes the press: the screen stays.
        alertOpen: closeDialog,
        canGoBack,
        goBack: () => {
          if (!leaveStep()) void navigate(-1);
        },
      }),
    [navigate],
  );
  return null;
}
