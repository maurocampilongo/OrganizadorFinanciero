/**
 * Service Worker mínimo para que la PWA sea instalable en Android.
 *
 * Estrategia:
 *  - Precache del "shell" (HTML, manifest, iconos) para abrir la app sin red.
 *  - Navegación: network-first con fallback al index cacheado.
 *  - Estáticos propios: cache-first + actualización en segundo plano.
 *  - NUNCA cachea terceros (Google Identity Services ni el backend de Apps Script):
 *    así el login y las respuestas de la IA siempre son frescas.
 *  - Intercepta el POST del share_target ("Compartir → Gastos"). Es obligatorio:
 *    GitHub Pages solo sirve GET/HEAD, así que si el POST llega al hosting el
 *    usuario ve un error 405. Por eso el handler responde SIEMPRE (303 a la app),
 *    incluso si el formulario viene vacío o el parseo falla.
 */
'use strict';

// Se mantiene sincronizada con VERSION de index.html (tests/static lo verifica).
// Incluirla en el nombre del cache hace que CADA release cambie sw.js: así el
// chequeo de actualización (incluso el de versiones viejas del botón) lo detecta.
const SHELL_VERSION = '1.14.2';
const CACHE_NAME = 'gastos-shell-v' + SHELL_VERSION;
const SHARE_CACHE = 'gastos-share-v1';
const SHARE_KEY = new URL('__shared-image', self.registration.scope).href;
const SHARE_PATH = /\/share-target\/?$/;

const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-192.png',
  './icons/maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      // Un archivo que falle no puede dejar la PWA sin service worker: sin SW,
      // el POST del share_target termina en GitHub Pages y muestra 405.
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {}))))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME && key !== SHARE_CACHE).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'skip-waiting') { self.skipWaiting(); return; }

  // El botón "Buscar actualización" pregunta qué versión hay publicada. Lo hace
  // el SW porque solo él puede saltear su propio cache y la caché HTTP de Pages.
  if (data && data.type === 'version' && event.ports && event.ports[0]) {
    freshVersion_()
      .then((version) => event.ports[0].postMessage({ version: version, shell: CACHE_NAME }))
      .catch(() => event.ports[0].postMessage({ version: '', shell: CACHE_NAME }));
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // Compartir una imagen desde otra app (share_target del manifest).
  // Se atiende con o sin barra final y siempre desde el SW: si el POST se escapa
  // al hosting, GitHub Pages responde 405 y el usuario no puede compartir.
  if (url.origin === self.location.origin && SHARE_PATH.test(url.pathname)) {
    event.respondWith(
      request.method === 'POST'
        ? handleShareTarget(request)
        : Response.redirect(appUrl(''), 302)
    );
    return;
  }

  // Solo GET del mismo origen: el backend (script.google.com) y GIS quedan fuera.
  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      // 'no-cache' fuerza revalidar (ETag) contra GitHub Pages: sin esto el HTML
      // puede quedar 10 minutos en la caché HTTP y la app no se actualiza.
      fetch(request, { cache: 'no-cache' })
        .then((response) => {
          // Se guarda bajo la URL canónica: la navegación puede traer ?v=... y el
          // modo offline busca './index.html'.
          putInCache(new Request(appUrl('index.html')), response.clone());
          return response;
        })
        .catch(() =>
          caches.match('./index.html', { ignoreSearch: true }).then(
            (cached) => cached || caches.match('./', { ignoreSearch: true })
          )
        )
    );
    return;
  }

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      if (cached) {
        // Revalidación silenciosa para no quedar con versiones viejas.
        fetch(request)
          .then((fresh) => putInCache(request, fresh))
          .catch(() => {});
        return cached;
      }
      return fetch(request).then((response) => {
        putInCache(request, response.clone());
        return response;
      });
    })
  );
});

function putInCache(request, response) {
  if (!response || !response.ok || response.type === 'opaque') return;
  caches
    .open(CACHE_NAME)
    .then((cache) => cache.put(request, response))
    .catch(() => {});
}

/**
 * Versión de la app publicada en el hosting (no la del cache).
 * `cache: 'reload'` saltea la caché HTTP; al pedirlo desde el SW el fetch no se
 * re-intercepta, así que el HTML que se lee es el del servidor.
 */
async function freshVersion_() {
  const response = await fetch(new Request(appUrl('index.html'), { cache: 'reload' }));
  if (!response || !response.ok) return '';
  const html = await response.text();
  const match = html.match(/const VERSION = '([0-9][0-9.]*)'/);
  return match ? match[1] : '';
}

/** URL de la app (misma scope) con un query opcional: '' o '?shared=1'. */
function appUrl(search) {
  return new URL('./' + (search || ''), self.registration.scope).href;
}

/**
 * Guarda la imagen compartida en un cache aparte y vuelve a la app con ?shared=1.
 * La página la consume (y la borra) cuando hay sesión iniciada.
 * Si no vino un archivo usable redirige con ?shared=empty, así la app explica el
 * problema en vez de mostrar una pantalla de error del hosting.
 */
async function handleShareTarget(request) {
  let stored = false;
  try {
    const form = await request.formData();
    let file = form.get('foto');
    if (!file || typeof file === 'string' || !file.size) {
      for (const value of form.values()) {
        if (value && typeof value !== 'string' && value.size > 0) { file = value; break; }
      }
    }
    if (file && typeof file !== 'string' && file.size > 0) {
      const cache = await caches.open(SHARE_CACHE);
      await cache.put(SHARE_KEY, new Response(file, {
        headers: { 'Content-Type': file.type || 'image/jpeg' }
      }));
      stored = true;
    }
  } catch (err) {
    // Si falla el parseo, igual redirigimos para que el usuario vea la app.
    stored = false;
  }
  return Response.redirect(appUrl(stored ? '?shared=1' : '?shared=empty'), 303);
}
