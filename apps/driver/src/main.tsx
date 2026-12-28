import "./lib/error-reports";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { followThemeOnSystemBars } from "@fastgo/native/system-bars";
import { ThemeSync } from "@fastgo/ui";
import { App } from "./app";
import { startServiceWorker } from "./lib/app-update";
import { stopLeftoverDutyService } from "./lib/positions/leftover";
import { restoreSession } from "./lib/session-restore";
import "./globals.css";

const root = document.getElementById("root");
if (root) {
  stopLeftoverDutyService();
  followThemeOnSystemBars();
  // ZC2: the web app only, in a production build.
  void startServiceWorker();
  // The app renders at once; the guarded screens show a loading state while the server is asked who is signed in (RV-19).
  void restoreSession();
  createRoot(root).render(
    <StrictMode>
      <ThemeSync />
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
}
