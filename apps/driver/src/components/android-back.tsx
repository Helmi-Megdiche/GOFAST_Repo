import { useEffect } from "react";
import { useNavigate } from "react-router";
import { installAndroidBack } from "@fastgo/native/android-back";

/** react-router keeps the position in the history in `history.state.idx`: above 0 there is a screen of the app to go back to. */
const canGoBack = () => ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;
const alertOpen = () => document.querySelector('dialog[open][role="alertdialog"]') !== null;

/** Renders nothing: wires the Android Back button to the router (native app only, see `@fastgo/native/android-back`). */
export function AndroidBack() {
  const navigate = useNavigate();
  useEffect(
    () => installAndroidBack({ alertOpen, canGoBack, goBack: () => void navigate(-1) }),
    [navigate],
  );
  return null;
}
