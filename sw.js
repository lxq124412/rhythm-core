/* 已停用：旧版 Service Worker 会 cache-first 缓存 /api/ 响应，
   导致换链结果永远是旧的（VIP 歌只能拿到 30s 试听）。
   本文件保留但只做"自毁"：清空所有缓存、注销自己、刷新页面。 */
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.map(k => caches.delete(k))))
      .then(() => self.registration.unregister())
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then(clients => clients.forEach(c => c.navigate(c.url).catch(() => {})))
      .catch(() => {})
  );
});

/* 不再拦截任何请求 */
self.addEventListener('fetch', () => {});
