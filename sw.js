// sw.js — 页面壳缓存优先；MediaPipe wasm/.task 按需首次加载后再缓存（不预缓存，避免安装卡死）
// ⚠️ 修改任何前端文件后请递增 CACHE_VERSION
const CACHE_VERSION = 'v2.0.0';
const SHELL_CACHE = `pvl-shell-${CACHE_VERSION}`;
const MP_CACHE = 'pvl-mediapipe-0.10.14'; // 与 MediaPipe 版本绑定，升级版本时同步修改
const SHELL_FILES = [
  './', './index.html', './styles.css', './app.js', './angles.js', './gemini.js',
  './filter.js', './chart.js', './compare.js',
  './manifest.json', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_FILES)));
});

self.addEventListener('message', (e) => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('pvl-') && k !== SHELL_CACHE && k !== MP_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function cacheFirst(req, cacheName, fallbackUrl) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res.ok && (res.type === 'basic' || res.type === 'cors')) cache.put(req, res.clone());
    return res;
  } catch (err) {
    if (fallbackUrl) { const fb = await cache.match(fallbackUrl); if (fb) return fb; }
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  const isMP = (url.origin === self.location.origin && url.pathname.includes('/assets/mediapipe/'))
    || (url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('@mediapipe/tasks-vision'))
    || (url.hostname === 'storage.googleapis.com' && url.pathname.includes('/mediapipe-models/'));
  if (isMP) { e.respondWith(cacheFirst(req, MP_CACHE)); return; }
  if (url.origin === self.location.origin) {
    e.respondWith(cacheFirst(req, SHELL_CACHE, req.mode === 'navigate' ? './index.html' : undefined));
  }
  // 其余（如 Gemini API）直接走网络，不缓存
});
