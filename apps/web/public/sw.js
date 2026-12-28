/*
 * FE-13, IP02: web push of the installed app. Push and click only: no fetch handler and nothing is
 * cached (the pages hold personal data). Registered from the notifications screen (lib/pwa/push.ts).
 * The message has the shape of packages/contract/push-message.example.json.
 */
const ICON = "/brand/icon-192.png";

/** iPhone revokes a subscription whose push shows nothing: every push shows a notification. */
self.addEventListener("push", (event) => {
  let message = null;
  try {
    message = event.data.json();
  } catch {
    // No data or not JSON: the name alone.
  }
  const shown =
    message && typeof message.title === "string" && message.title
      ? self.registration.showNotification(message.title, {
          body: message.body,
          tag: message.tag,
          // a second delivery try alerts again (an empty tag refuses it)
          renotify: Boolean(message.tag),
          lang: message.lang,
          dir: message.dir,
          icon: ICON,
          data: { url: message.url },
        })
      : self.registration.showNotification("Apex Delivery", { icon: ICON });
  event.waitUntil(shown);
});

/** The address to open: only a path of this origin ("/\host" and the like resolve elsewhere). */
function target(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return null;
  const url = new URL(path, self.location.origin);
  return url.origin === self.location.origin ? url.href : null;
}

async function open(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const there = windows.find((client) => client.url === url);
  if (there) return there.focus();
  // Navigate before focus: the click allows one focus or one new window, not both after a failure.
  for (const client of windows) {
    try {
      const moved = await client.navigate(url);
      if (moved) return moved.focus();
    } catch {
      // A window this worker does not control cannot be navigated.
    }
  }
  return self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = target(event.notification.data && event.notification.data.url);
  if (url) event.waitUntil(open(url));
});
