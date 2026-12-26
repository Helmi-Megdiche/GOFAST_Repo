// ZC2: opens the installed web app without network. It holds the files of one build and nothing else: nothing under /v1 is read or
// stored, and no cache is written outside `install`. `scripts/service-worker-plugin.ts` writes the version and the file list at build.
const PREFIX = "fg-driver-shell-";
const CACHE = PREFIX + "__FG_SW_VERSION__";
const FILES = ["__FG_SW_FILES__"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      // All or nothing. A name without a content hash is asked again, past the HTTP cache.
      cache.addAll(
        FILES.map((url) =>
          url.startsWith("/assets/") ? url : new Request(url, { cache: "reload" }),
        ),
      ),
    ),
  );
});

self.addEventListener("activate", (event) => {
  // The older versions stay until the next launch (`clean`): an app still open on one asks for its files later (the scanner).
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path === "/v1" || path.startsWith("/v1/")) return;
  // Every screen is the one page of the app; it is kept as "/" so that no redirected answer is stored.
  const screen =
    request.mode === "navigate" && !path.slice(path.lastIndexOf("/") + 1).includes(".");
  const key = screen ? "/" : FILES.includes(path) ? path : null;
  if (key === null) {
    // A file of an older version, for an app still open on it.
    if (path.startsWith("/assets/"))
      event.respondWith(caches.match(path).then((kept) => kept ?? fetch(request)));
    return;
  }
  event.respondWith(
    // By name, not `open`: a worker that was just replaced must not create its deleted cache again.
    caches
      .match(key, { cacheName: CACHE, ignoreVary: true })
      .then((kept) => kept ?? fetch(request)),
  );
});

/** This runs in a worker that may still wait, so every window of the app is counted, not only the ones it controls. */
const oneWindow = () =>
  self.clients
    .matchAll({ type: "window", includeUncontrolled: true })
    .then((windows) => windows.length <= 1);

/** At a launch: the page was just loaded from this version, so with no other window nobody needs the older ones. */
async function clean() {
  const names = await caches.keys();
  // Asked after the names: a version that comes later is not among them.
  if (self.registration.waiting || self.registration.installing || !(await oneWindow())) return;
  const older = names.filter((name) => name.startsWith(PREFIX) && name !== CACHE);
  await Promise.all(older.map((name) => caches.delete(name)));
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "clean") event.waitUntil(clean());
  if (event.data?.type !== "activate") return;
  // Another open window may be in the middle of a mission: the new version then waits.
  event.waitUntil(oneWindow().then((one) => (one ? self.skipWaiting() : undefined)));
});
