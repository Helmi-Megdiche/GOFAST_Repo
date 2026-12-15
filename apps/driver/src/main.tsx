import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./app";
import { driverAuthPort } from "./lib/data";
import "./globals.css";

const root = document.getElementById("root");
if (root) {
  // The guard reads the session synchronously, so the server is asked once before the first render (RV-19). The mock answers at once;
  // a lost answer leaves no session, and the guard sends the driver to the sign-in.
  void driverAuthPort()
    .restore()
    .catch(() => null)
    .then(() =>
      createRoot(root).render(
        <StrictMode>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </StrictMode>,
      ),
    );
}
