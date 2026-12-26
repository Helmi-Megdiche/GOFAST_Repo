import { installBackGate } from "./lib/back-gate";

// Next.js runs this file before React starts, so before the router listens to Back.
installBackGate();
