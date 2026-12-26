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
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          // In the order they were made. The version before stays: an app still open on it asks for its own files later (the scanner).
          names
            .filter((name) => name.startsWith(PREFIX) && name !== CACHE)
            .slice(0, -1)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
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
    // A file of the version before, for an app still open on it.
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

self.addEventListener("message", (event) => {
  if (event.data?.type !== "activate") return;
  // Another open window may be in the middle of a mission: the new version then waits.
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: false }).then((windows) => {
      if (windows.length <= 1) return self.skipWaiting();
    }),
  );
});
