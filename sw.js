// 멍냥마을 서비스워커: 앱 파일을 저장해 두고 오프라인에서도 열리게 함
const CACHE = "meongnyang-v59";
const FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// 인터넷이 되면 최신 파일, 안 되면 저장해 둔 파일
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  // 서버(Firebase)와 주고받는 요청은 건드리지 않음
  if (new URL(e.request.url).origin !== location.origin) return;
  // 화면(html)·서비스워커는 항상 서버에 새 버전이 있는지 물어봄 (GitHub의 10분 저장을 건너뜀)
  const fresh = e.request.mode === "navigate" || /\/(index\.html)?$/.test(new URL(e.request.url).pathname);
  e.respondWith(
    fetch(e.request, fresh ? { cache: "no-cache" } : undefined)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match("./index.html")))
  );
});

// ===== 폰 알림 =====
self.addEventListener("push", e => {
  let m = {};
  try { const j = e.data.json(); m = j.data || j.notification || j; } catch (err) { m = { body: e.data && e.data.text() }; }
  const title = m.title || "멍냥마을";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    // 안드로이드·컴퓨터: 앱을 보고 있으면 폰 알림은 띄우지 않고 앱 안에서만 알려 줌 (아이폰은 꼭 띄워야 함)
    const ios = /iPhone|iPad|iPod/.test(self.navigator.userAgent);
    const seen = list.find(c => c.visibilityState === "visible" && c.focused);
    if (seen && !ios) { seen.postMessage({ push: m }); return; }
    return self.registration.showNotification(title, {
      body: m.body || "",
      icon: "./icon-192.png",
      badge: "./favicon-32.png",
      tag: m.tag || undefined,
      renotify: !!m.tag,
      data: { url: m.url || "./" }
    });
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "./", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const c = list.find(x => x.url.startsWith(self.registration.scope));
    if (c) { c.postMessage({ go: url }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
