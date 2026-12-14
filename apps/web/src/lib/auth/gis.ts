/**
 * Google Identity Services (ESP-09, #222). The script is loaded when the button shows, never before.
 * Only the calls this app makes are typed. The ID token goes from `callback` to the caller and nowhere else.
 */
export const GIS_SRC = "https://accounts.google.com/gsi/client";

export type GisCredentialResponse = { credential?: string };
type GisId = {
  initialize(config: {
    client_id: string;
    callback: (response: GisCredentialResponse) => void;
    ux_mode?: "popup" | "redirect";
    cancel_on_tap_outside?: boolean;
  }): void;
  renderButton(
    parent: HTMLElement,
    options: {
      type: "standard";
      theme: "outline";
      size: "large";
      text: "continue_with";
      shape: "rectangular";
      logo_alignment: "left";
      width: number;
      locale: string;
    },
  ): void;
};
declare global {
  interface Window {
    google?: { accounts?: { id?: GisId } };
  }
}

let loading: Promise<GisId> | null = null;

/** Rejects when the script cannot be loaded (blocked, offline): the caller says so, once. */
export function loadGis(): Promise<GisId> {
  const ready = window.google?.accounts?.id;
  if (ready) return Promise.resolve(ready);
  loading ??= new Promise<GisId>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = GIS_SRC;
    script.async = true;
    script.onload = () => {
      const id = window.google?.accounts?.id;
      if (id) resolve(id);
      else reject(new Error("gis"));
    };
    script.onerror = () => {
      script.remove();
      loading = null;
      reject(new Error("gis"));
    };
    document.head.appendChild(script);
  });
  return loading;
}
