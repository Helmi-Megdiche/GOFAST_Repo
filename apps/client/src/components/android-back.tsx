import { useEffect } from "react";
import { useNavigate } from "react-router";
import { installAndroidBack } from "@fastgo/native/android-back";
import { canGoBack, leaveStep } from "~/lib/back";

/** Renders nothing: wires the Android Back button to the router (native app only). */
export function AndroidBack() {
  const navigate = useNavigate();
  useEffect(
    () =>
      installAndroidBack({
        canGoBack,
        goBack: () => {
          if (!leaveStep()) void navigate(-1);
        },
      }),
    [navigate],
  );
  return null;
}
