import "~/lib/error-reports";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { followThemeOnSystemBars } from "@fastgo/native/system-bars";
import { ThemeSync } from "@fastgo/ui";
import { appSession } from "~/lib/app-session";
import { App } from "./app";
import "./globals.css";

function Root() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const show = () => setReady(true);
    // A broken Keystore or an unexpected answer must not leave the splash for ever.
    void appSession().restore(show).finally(show);
  }, []);
  return <App ready={ready} />;
}

const root = document.getElementById("root");
if (root) {
  followThemeOnSystemBars();
  createRoot(root).render(
    <StrictMode>
      <ThemeSync />
      <BrowserRouter>
        <Root />
      </BrowserRouter>
    </StrictMode>,
  );
}
