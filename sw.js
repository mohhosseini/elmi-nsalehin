const CACHE_NAME = "salehin-karnameh-shell-v2";
const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./script.js",
  "./manifest.json",
  "./logo.png"
];

self.addEventListener("install", function (event) {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(APP_SHELL);
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (k) { return k !== CACHE_NAME; })
          .map(function (k) { return caches.delete(k); })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener("fetch", function (event) {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // هرگز results.json را از کش قدیمی برنگردان تا دانش‌آموز همیشه آخرین نتایج منتشرشده را ببیند
  if (url.pathname.endsWith("/results.json") || url.pathname.endsWith("results.json")) {
    event.respondWith(fetch(req, { cache: "no-store" }));
    return;
  }

  // فقط فایل‌های همین دامنه با راهبرد Network-First (اولویت با نسخه جدید GitHub Pages)
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then(function (networkRes) {
        if (networkRes && networkRes.ok) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(req, clone);
          });
        }
        return networkRes;
      })
      .catch(function () {
        return caches.match(req);
      })
  );
});
