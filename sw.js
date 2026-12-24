// 멍냥마을 서비스워커: 앱 파일을 저장해 두고 오프라인에서도 열리게 함
const CACHE = "meongnyang-v81";
const FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./logo.webp",
  "./icon-192.png"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: "reload" })))));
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

// 앱 화면과 그림: 저장해 둔 것을 바로 보여 주고, 화면은 뒤에서 최신 파일을 받아 둠 (다음에 열 때 적용)
// 그 밖의 파일(약관 등): 인터넷이 되면 최신 파일, 안 되면 저장해 둔 파일
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  // 서버(Firebase)와 주고받는 요청은 건드리지 않음
  if (url.origin !== location.origin) return;
  // 구글 로그인용 화면(/__/auth/…)도 건드리지 않음
  if (url.pathname.startsWith("/__/")) return;
  const root = new URL("./", self.registration.scope).pathname;
  const isApp = url.pathname === root || url.pathname === root + "index.html";
  const isPic = /\.(png|jpe?g|webp)$/i.test(url.pathname);
  // 주소 뒤에 ?가 붙어도 앱 화면은 하나로 저장
  const key = isApp ? "./index.html" : e.request;

  const net = () => fetch(e.request, isApp ? { cache: "no-cache" } : undefined).then(async res => {
    if (res.ok) {
      const copy = res.clone();
      const c = await caches.open(CACHE);
      await c.put(key, copy).catch(() => {});
    }
    return res;
  });

  e.respondWith((async () => {
    const saved = await (await caches.open(CACHE)).match(key);
    if (saved && (isApp || isPic)) {
      if (isApp) e.waitUntil(net().catch(() => {}));
      return saved;
    }
    try { return await net(); }
    catch (err) {
      if (saved) return saved;
      if (e.request.mode === "navigate") { const h = await caches.match("./index.html"); if (h) return h; }
      return Response.error();
    }
  })());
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
