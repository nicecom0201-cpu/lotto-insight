/* LOTTO INSIGHT 서비스 워커: 오프라인 캐시 + 웹 푸시 수신 */
const CACHE = 'lotto-insight-v1';
const SHELL = [
  './', './index.html', './css/app.css', './js/engine.js', './js/app.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/favicon.svg'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 데이터(api, json)는 네트워크 우선, 화면 파일은 캐시 우선
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const isData = url.pathname.includes('/api/') || url.pathname.endsWith('.json');
  if (isData) {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok && url.origin === location.origin) {
          const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => caches.match(e.request))
    );
    return;
  }
  if (url.origin !== location.origin) return;
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});

// 서버가 보낸 당첨 결과 푸시
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) { data = { body: e.data && e.data.text() }; }
  const title = data.title || 'LOTTO INSIGHT';
  const opts = {
    body: data.body || '이번 주 당첨 결과를 확인해 보세요.',
    icon: 'icons/icon-192.png',
    badge: 'icons/favicon-32.png',
    tag: 'lotto-result-' + (data.round || ''),   // 같은 회차 알림은 하나로 합쳐짐
    renotify: false,
    vibrate: data.rank && data.rank <= 3 ? [200, 100, 200, 100, 400] : [120],
    data: { url: data.url || './#check' }
  };
  e.waitUntil(self.registration.showNotification(title, opts));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL(e.notification.data && e.notification.data.url || './#check', self.registration.scope).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) { if ('focus' in c) { c.navigate(target); return c.focus(); } }
      return self.clients.openWindow(target);
    })
  );
});
