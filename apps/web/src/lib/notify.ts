// Browser notifications that never throw. `new Notification()` is an "Illegal constructor" on
// Chrome for Android even with permission granted; there the service worker shows it instead.
export function notify(title: string, body: string): void {
  if (typeof window === "undefined" || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    new Notification(title, { body });
  } catch {
    navigator.serviceWorker?.ready.then((r) => r.showNotification(title, { body })).catch(() => undefined);
  }
}
