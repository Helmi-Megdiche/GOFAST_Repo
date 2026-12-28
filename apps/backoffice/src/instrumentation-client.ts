import { startErrorReports } from "@fastgo/ui/error-report";
import { installBackGate } from "./lib/back-gate";

// Next.js runs this file before React starts, so before the router listens to Back.
installBackGate();

// #32: errors of the browser go to our api, on this origin.
startErrorReports({
  app: "backoffice",
  send: (report) =>
    fetch("/v1/client-errors", {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report),
    }),
});
