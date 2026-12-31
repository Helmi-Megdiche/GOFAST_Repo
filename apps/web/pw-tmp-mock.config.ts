import base from "./playwright.config";
export default { ...base, outputDir: "./test-results/port-3310", use: { ...base.use, baseURL: "http://localhost:3310", launchOptions: { ...base.use?.launchOptions, executablePath: "/opt/pw-browsers/chromium" } }, webServer: undefined };
