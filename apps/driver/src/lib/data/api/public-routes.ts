/** The driver routes that never get the bearer token. */
export function isPublicRoute(method: string, path: string): boolean {
  if (method === "POST")
    return /^\/v1\/driver\/(sessions|registrations|registrations\/code)$/.test(path);
  return method === "GET" && /^\/v1\/driver\/devices\/[^/]+$/.test(path);
}
