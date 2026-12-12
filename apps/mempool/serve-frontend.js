// Servidor mínimo para el frontend de mempool (sustituye a nginx, sin sudo).
// - Sirve los ficheros estáticos de frontend/dist/mempool/browser/<idioma>/
// - Reenvía /api/v1/* y /api/* al backend (127.0.0.1:8999), igual que nginx-mempool.conf
// - Reenvía los websockets de /api/v1/ws y /ws al backend
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const BACKEND_HOST = '127.0.0.1';
const BACKEND_PORT = 8999;
const ROOT = path.join(__dirname, 'frontend', 'dist', 'mempool', 'browser');
const DEFAULT_LANG = 'en-US';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.mp4': 'video/mp4',
};

const langs = () => fs.readdirSync(ROOT).filter((d) => fs.statSync(path.join(ROOT, d)).isDirectory());

function pickLang(req) {
  const available = langs();
  const header = req.headers['accept-language'] || '';
  for (const part of header.split(',')) {
    const tag = part.split(';')[0].trim();
    if (!tag) continue;
    if (available.includes(tag)) return tag;
    const base = tag.split('-')[0];
    if (available.includes(base)) return base;
  }
  return DEFAULT_LANG;
}

function backendPath(url) {
  if (url.startsWith('/api/v1/ws') || url === '/ws' || url.startsWith('/ws?')) return '/';
  if (url.startsWith('/api/v1')) return url;
  if (url.startsWith('/api/')) return '/api/v1/' + url.slice('/api/'.length);
  return null;
}

function proxy(req, res, target) {
  const p = http.request(
    { host: BACKEND_HOST, port: BACKEND_PORT, method: req.method, path: target, headers: { ...req.headers, host: `${BACKEND_HOST}:${BACKEND_PORT}` } },
    (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }
  );
  p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('backend no disponible'); });
  req.pipe(p);
}

function sendFile(res, file) {
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type };
  if (!file.endsWith('.html')) headers['Cache-Control'] = 'public, max-age=3600';
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

function isFile(f) {
  try { return f.startsWith(ROOT) && fs.statSync(f).isFile(); } catch { return false; }
}

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  const available = langs();
  const first = urlPath.split('/')[1];
  let lang, rest;
  if (available.includes(first)) { lang = first; rest = urlPath.slice(first.length + 1) || '/'; }
  else { lang = pickLang(req); rest = urlPath; }

  const candidates = [
    path.join(ROOT, lang, rest),
    path.join(ROOT, lang, rest, 'index.html'),
    path.join(ROOT, rest),
    path.join(ROOT, DEFAULT_LANG, rest),
  ].map((p) => path.normalize(p));
  for (const c of candidates) if (isFile(c)) return sendFile(res, c);

  // Rutas de la app (Angular): devolver el index.html del idioma
  const index = path.join(ROOT, lang, 'index.html');
  if (isFile(index)) return sendFile(res, index);
  res.writeHead(404); res.end('not found');
}

// Panel de estado (~/panel, en 127.0.0.1:8090): solo por HTTPS en la red local, nunca por el servicio onion (HTTP 8080)
const PANEL_PORT = parseInt(process.env.PANEL_PORT || '8090', 10);
function panel(req, res) {
  if (req.socket.localPort === PORT) { res.writeHead(404); return res.end('not found'); }
  if (req.url === '/panel') { res.writeHead(301, { Location: '/panel/' }); return res.end(); }
  const target = req.url.slice('/panel'.length) || '/';
  const p = http.request(
    { host: '127.0.0.1', port: PANEL_PORT, method: req.method, path: target, headers: { ...req.headers, host: `127.0.0.1:${PANEL_PORT}` } },
    (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }
  );
  p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('panel no disponible'); });
  req.pipe(p);
}

function handler(req, res) {
  if (req.url === '/panel' || req.url.startsWith('/panel/')) return panel(req, res);
  if (req.url.startsWith('/api/v1/services')) { res.writeHead(404); return res.end(); }
  if (req.url === '/api' || req.url === '/api/') return serveStatic(req, res);
  const target = backendPath(req.url);
  if (target) return proxy(req, res, target);
  serveStatic(req, res);
}

// Websockets
function onUpgrade(req, socket, head) {
  const target = backendPath(req.url);
  if (!target) return socket.destroy();
  const upstream = net.connect(BACKEND_PORT, BACKEND_HOST, () => {
    const lines = [`${req.method} ${target} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket); socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
}

// HTTP (por defecto 0.0.0.0:8080; con HTTPS activado se usa solo en local, para el servicio onion)
const httpServer = http.createServer(handler);
httpServer.on('upgrade', onUpgrade);
httpServer.listen(PORT, HOST, () => console.log(`mempool frontend en http://${HOST}:${PORT} (backend ${BACKEND_HOST}:${BACKEND_PORT})`));

// HTTPS opcional: TLS_CERT y TLS_KEY con las rutas del certificado y la clave.
// HTTPS_PORTS: puertos (separados por comas) que aceptan https:// y redirigen http:// a https://
// HTTP_REDIRECT_PORTS: puertos solo http que redirigen a https:// (p. ej. 80)
if (process.env.TLS_CERT && process.env.TLS_KEY) {
  const https = require('https');
  const ports = (v) => (v || '').split(',').map((s) => parseInt(s, 10)).filter((n) => n > 0);
  const HTTPS_PORTS = ports(process.env.HTTPS_PORTS || process.env.HTTPS_PORT || '8443');
  const REDIRECT_PORTS = ports(process.env.HTTP_REDIRECT_PORTS);
  const MAIN_HTTPS_PORT = HTTPS_PORTS[0];
  const HTTPS_HOST = process.env.HTTPS_HOST || '0.0.0.0';
  const INTERNAL_TLS_PORT = parseInt(process.env.INTERNAL_TLS_PORT || '8444', 10);

  const httpsServer = https.createServer(
    { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) },
    handler
  );
  httpsServer.on('upgrade', onUpgrade);
  // El servidor HTTPS escucha en un puerto interno; las conexiones TLS se reenvían ahí tal cual
  // (TLS lee el socket a bajo nivel y no vería los bytes ya leídos para detectar el protocolo).
  httpsServer.listen(INTERNAL_TLS_PORT, '127.0.0.1');

  // Redirección a https://: al puerto principal (sin ":443" si es el estándar)
  const redirectServer = http.createServer((req, res) => {
    const host = (req.headers.host || HTTPS_HOST).replace(/:\d+$/, '');
    const port = MAIN_HTTPS_PORT === 443 ? '' : `:${MAIN_HTTPS_PORT}`;
    res.writeHead(301, { Location: `https://${host}${port}${req.url}` });
    res.end();
  });

  // Mismo puerto para http:// y https://: si la conexión no empieza con un saludo TLS (0x16),
  // se responde con una redirección a https:// en vez de cortar la conexión.
  const mux = (socket) => {
    socket.on('error', () => socket.destroy());
    socket.once('data', (buf) => {
      if (buf[0] === 0x16) {
        const upstream = net.connect(INTERNAL_TLS_PORT, '127.0.0.1', () => {
          upstream.write(buf);
          socket.pipe(upstream); upstream.pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
      } else {
        socket.pause();
        socket.unshift(buf);
        redirectServer.emit('connection', socket);
        socket.resume();
      }
    });
  };

  // Si un puerto no se puede abrir (p. ej. 443 sin permiso), se avisa y se siguen sirviendo los demás
  const listen = (server, port, label) => {
    server.on('error', (e) => console.error(`No se pudo abrir ${HTTPS_HOST}:${port} (${label}): ${e.code}`));
    server.listen(port, HTTPS_HOST, () => console.log(`mempool frontend: ${label} en ${HTTPS_HOST}:${port}`));
  };
  for (const p of HTTPS_PORTS) listen(net.createServer(mux), p, 'https (http:// redirige)');
  for (const p of REDIRECT_PORTS) listen(http.createServer((req, res) => redirectServer.emit('request', req, res)), p, 'http -> https');
}
