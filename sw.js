// Offline support when the simulator is served over https (e.g. to use it on a phone in a shop).
// Strategy: answer from the cache right away, and refresh the cache from the network in the background,
// so an updated version shows up on the next visit. Not used when the page is opened from disk.
const CACHE = "carpet-simulator-v3";
const CORE = [
  "./", "./index.html", "./assets.js", "./manifest.webmanifest",
  "./js/geometry.js", "./js/room.js", "./js/renderer.js", "./js/picker.js", "./js/library.js", "./js/app.js",
  "./icons/icon.svg", "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  let update = Promise.resolve();
  const network = fetch(req).then((res) => {
    if (res && res.ok && res.type === "basic") {
      const copy = res.clone();
      update = caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return res;
  });
  event.waitUntil(network.then(() => update).catch(() => {}));
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) =>
      cached || network.catch(() => new Response("Offline, and this file was never loaded before.", {
        status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" },
      }))
    )
  );
});
