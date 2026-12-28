import { startErrorReports } from "@fastgo/ui/error-report";

// Next.js runs this file before React starts. #32: errors of the browser go to our api, on this origin (the content policy allows no
// other). A mock build has no api and sends nothing.
if (process.env.NEXT_PUBLIC_API_DOMAINS)
  startErrorReports({
    app: "web",
    send: (report) =>
      fetch("/v1/client-errors", {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report),
      }),
  });
