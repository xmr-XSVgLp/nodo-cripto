// Servidor mínimo para el frontend de mempool (sustituye a nginx, sin sudo).
// - Sirve los ficheros estáticos de frontend/dist/mempool/browser/<idioma>/
// - Reenvía /api/v1/* y /api/* al backend (127.0.0.1:8999), igual que nginx-mempool.conf
// - Reenvía los websockets de /api/v1/ws y /ws al backend
// En la red local (puerto 80 y HTTPS) la web junta los dos exploradores:
//   /       página de inicio para elegir explorador (inicio.html)
//   /btc/   mempool (explorador de Bitcoin): se sirve con <base href="/btc/…">; la API sigue en /api
//   /knots/ mempool de Bitcoin Knots (KNOTS=1): la web del fork de mempool con BLAKE2b (~/mempool-knots, la
//           compila install.sh; si aún no está, la de /btc/) con <base href="/knots/…"> y su API en
//           /knots/api → backend de Knots (127.0.0.1:8998). Un script en la página pasa sus /api a /knots/api.
//   /xmr/   explorador de Monero (xmrblocks, 127.0.0.1:8082), con sus enlaces pasados a /xmr/…
//   /panel  el panel tiene su propio servidor (http://IP:PANEL_PORT): se redirige allí
//   /favicon.svg  el icono del panel (favicon.svg, copiado de apps/panel): lo usan la página de inicio y los
//           exploradores (/btc/, /knots/, /xmr/), cuyos iconos propios se cambian por este
// Por el servicio onion (PORT, 8080 en local) mempool sigue en la raíz, como siempre, y nada más.
// Ethereum va aparte, en su propio puerto (ETH_EXPLORER_PORT, 5100; http:// y https:// en el mismo): Otterscan
// (~/otterscan/dist, lo compila install.sh) en la raíz y /rpc, que reenvía al Reth del LXC solo las consultas
// de lectura (eth_, net_, web3_, ots_, erigon_; nunca enviar ni firmar). Otterscan necesita estar en la raíz.
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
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

// Web del mempool de Knots (fork con BLAKE2b); mientras no esté compilada, la de /btc/
const KNOTS_ROOT = path.join(os.homedir(), 'mempool-knots', 'frontend', 'dist', 'mempool', 'browser');
const knotsRoot = () => { try { return fs.statSync(KNOTS_ROOT).isDirectory() ? KNOTS_ROOT : ROOT; } catch { return ROOT; } };

const langs = (root = ROOT) => fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory());

function pickLang(req, root = ROOT) {
  const available = langs(root);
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

function proxy(req, res, target, port = BACKEND_PORT) {
  const p = http.request(
    { host: BACKEND_HOST, port, method: req.method, path: target, headers: { ...req.headers, host: `${BACKEND_HOST}:${port}` } },
    (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }
  );
  p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('backend no disponible'); });
  req.pipe(p);
}

// Icono del panel para toda la web de la red local (no por el servicio onion, que sigue como mempool)
const FAVICON = path.join(__dirname, 'favicon.svg');
const FAVICON_LINK = '<link rel="icon" type="image/svg+xml" href="/favicon.svg">';
const hayFavicon = () => { try { return fs.statSync(FAVICON).isFile(); } catch { return false; } };
// Quita los iconos que traiga la página y pone el del panel
function conFavicon(html) {
  if (!hayFavicon()) return html;
  return html.replace(/<link\b[^>]*\brel=["']?(?:shortcut icon|icon|apple-touch-icon|mask-icon)["'\s>][^>]*>/gi, '')
    .replace(/<\/head>/i, `${FAVICON_LINK}</head>`);
}
// El fork de mempool de Knots pone su logo (mempool.guide) en /resources/mempooldotguide.png, que no viene en el
// código: se sirve el del explorador de Knots (knots-logo.svg, copiado de apps/mempool)
const KNOTS_LOGO = path.join(__dirname, 'knots-logo.svg');
function knotsLogo(req, res) {
  fs.readFile(KNOTS_LOGO, (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
    res.end(buf);
  });
}
function favicon(req, res) {
  if (!hayFavicon()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
  fs.createReadStream(FAVICON).pipe(res);
}

function sendFile(res, file, prefix = '') {
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type };
  if (!file.endsWith('.html')) headers['Cache-Control'] = 'public, max-age=3600';
  if (prefix && file.endsWith('.html')) {
    // La app de Angular toma sus rutas de <base href>: /es/ pasa a /btc/es/
    let html = fs.readFileSync(file, 'utf8').replace(/<base href="\//, `<base href="${prefix}/`);
    if (prefix === KNOTS_PREFIX) html = html.replace(/<head>/i, `<head>${KNOTS_SHIM}`);
    html = conFavicon(html);
    res.writeHead(200, headers);
    return res.end(html);
  }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

function isFile(f, root = ROOT) {
  try { return f.startsWith(root + path.sep) && fs.statSync(f).isFile(); } catch { return false; }
}

function serveStatic(req, res, prefix = '', spa = true) {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  if (prefix) urlPath = urlPath.slice(prefix.length) || '/';
  const root = prefix === KNOTS_PREFIX ? knotsRoot() : ROOT;
  const available = langs(root);
  const first = urlPath.split('/')[1];
  let lang, rest;
  if (available.includes(first)) { lang = first; rest = urlPath.slice(first.length + 1) || '/'; }
  else { lang = pickLang(req, root); rest = urlPath; }

  const candidates = [
    path.join(root, lang, rest),
    path.join(root, lang, rest, 'index.html'),
    path.join(root, rest),
    path.join(root, DEFAULT_LANG, rest),
  ].map((p) => path.normalize(p));
  for (const c of candidates) if (isFile(c, root)) return sendFile(res, c, prefix);
  if (!spa) return false;

  // Rutas de la app (Angular): devolver el index.html del idioma
  const index = path.join(root, lang, 'index.html');
  // Enlace sin idioma (p. ej. /btc/tx/<txid>, el que da nodos.json): la web de un idioma que no es el de
  // por defecto tiene <base href="/btc/es/"> y Angular no reconoce /btc/tx/…; se manda a /btc/es/tx/…
  if (lang !== DEFAULT_LANG && !available.includes(first) && rest !== '/' && isFile(index, root) && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.writeHead(302, { Location: `${prefix}/${lang}${rest.split('/').map(encodeURIComponent).join('/')}${q}`, 'Cache-Control': 'no-store', Vary: 'Accept-Language' });
    return res.end();
  }
  if (isFile(index, root)) return sendFile(res, index, prefix);
  res.writeHead(404); res.end('not found');
}

// El panel ya no pasa por aquí: tiene su propio servidor HTTP (PANEL_PORT). Los enlaces antiguos se redirigen.
const PANEL_PORT = parseInt(process.env.PANEL_PORT || '8090', 10);
function panel(req, res) {
  if (req.socket.localPort === PORT) { res.writeHead(404); return res.end('not found'); }
  const host = (req.headers.host || '').replace(/:\d+$/, '').replace(/[^A-Za-z0-9.\-[\]:]/g, '');
  const rest = req.url.slice('/panel'.length).replace(/^\/?/, '/');
  res.writeHead(302, { Location: `http://${host}:${PANEL_PORT}${rest}` });
  res.end();
}

// Explorador de Monero en /xmr/: sus páginas usan rutas absolutas (/tx/…, /block/…, /css/…), que
// chocarían con las de mempool; se le quita el prefijo al pedir y se le pone a los enlaces al responder.
const XMR_PREFIX = '/xmr';
const XMR_EXPLORER_LOCAL = parseInt(process.env.XMR_EXPLORER_LOCAL || '8082', 10);
function monero(req, res) {
  if (req.socket.localPort === PORT) { res.writeHead(404); return res.end('not found'); }
  if (req.url === XMR_PREFIX) { res.writeHead(301, { Location: `${XMR_PREFIX}/` }); return res.end(); }
  const target = req.url.slice(XMR_PREFIX.length) || '/';
  const headers = { ...req.headers, host: `127.0.0.1:${XMR_EXPLORER_LOCAL}`, 'accept-encoding': 'identity' };
  const p = http.request({ host: '127.0.0.1', port: XMR_EXPLORER_LOCAL, method: req.method, path: target, headers }, (r) => {
    const h = { ...r.headers };
    if (typeof h.location === 'string' && h.location.startsWith('/') && !h.location.startsWith('//')) h.location = `${XMR_PREFIX}${h.location}`;
    if (!/text\/html/i.test(h['content-type'] || '')) { res.writeHead(r.statusCode, h); return r.pipe(res); }
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => {
      // El icono va después de pasar los enlaces a /xmr/…: el suyo es /favicon.svg, de esta web
      const html = conFavicon(Buffer.concat(chunks).toString('utf8')
        .replace(/\b(href|action|src)=(["'])\/(?!\/)/gi, `$1=$2${XMR_PREFIX}/`)
        .replace(/(content=["']\d+;\s*url=)\/(?!\/)/gi, `$1${XMR_PREFIX}/`));
      const body = Buffer.from(html, 'utf8');
      delete h['content-length']; delete h['transfer-encoding'];
      h['content-length'] = body.length;
      res.writeHead(r.statusCode, h); res.end(body);
    });
  });
  p.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Explorador de Monero no disponible (¿está parado?)');
  });
  req.pipe(p);
}

// mempool de Bitcoin Knots en /knots/: la web pide su API en /api y /api/v1/ws (rutas absolutas). Este
// script, al principio de la página, cambia esas peticiones (XHR, fetch y WebSocket) a /knots/api…
const KNOTS_PREFIX = '/knots';
const KNOTS_BACKEND_PORT = 8998;
const KNOTS_ON = process.env.KNOTS === '1';
// Explorador de Bitcoin: no, si Bitcoin Core está desactivado (BTC=0)
const BTC_ON = process.env.BTC !== '0';
// Cadenas paradas desde el panel (o con su nodo parado): sus tarjetas salen apagadas y su explorador no se abre.
// Lo escribe el panel (apps/panel/parados.js) en ~/.config/nodo-cripto/web-apagado.json
const WEB_APAGADO = path.join(os.homedir(), '.config', 'nodo-cripto', 'web-apagado.json');
let apagadoCache = { t: 0, v: {} };
function apagado() {
  if (Date.now() - apagadoCache.t < 3000) return apagadoCache.v;
  let v = {};
  try { const j = JSON.parse(fs.readFileSync(WEB_APAGADO, 'utf8')); if (j && typeof j === 'object') v = j; } catch { /* sin archivo: todo encendido */ }
  apagadoCache = { t: Date.now(), v };
  return v;
}
const PARADO_HTML = (que) => `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
  + `<title>${que} parado</title><style>body{font:16px system-ui,sans-serif;background:#0f1115;color:#e6e6e6;display:grid;place-items:center;min-height:90vh;margin:0}`
  + `main{max-width:30em;padding:1.5em;text-align:center}a{color:#f7931a}</style></head><body><main><h1>${que} está parado</h1>`
  + `<p>Su explorador vuelve a funcionar al arrancarlo desde el panel del nodo (Admin → Servicios).</p>`
  + `<p lang="en">${que} is stopped. Start it again from the node panel (Admin → Services).</p></main></body></html>`;
function parado(res, que) {
  res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '300' });
  res.end(PARADO_HTML(que));
}
// Páginas (no la API) de un explorador parado: vuelven a la página de inicio
const aInicio = (res) => { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }); res.end(); };

const KNOTS_SHIM = `<script>(function(){var P='${KNOTS_PREFIX}';
function fix(u){try{var a=new URL(u,location.href);if(a.host===location.host&&/^\\/(api(\\/|$)|ws(\\?|$))/.test(a.pathname)){a.pathname=P+a.pathname;return a.href}}catch(e){}return u}
var o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=fix(u);return o.apply(this,arguments)};
if(window.fetch){var f=window.fetch;window.fetch=function(i,n){return f.call(this,typeof i==='string'?fix(i):i,n)}}
var W=window.WebSocket;function S(u,p){return p===undefined?new W(fix(u)):new W(fix(u),p)}S.prototype=W.prototype;
['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){S[k]=W[k]});window.WebSocket=S;})();</script>`;

// Knots usa electrs de mempool (Esplora): como en el nginx de mempool, /api/v1/… va al backend y el resto de /api/…
// (bloques, transacciones y direcciones al estilo Esplora: /api/block/<hash>/txs/0…) va directo a la API REST de
// electrs (127.0.0.1:3011), sin el /api. El backend de mempool no tiene esas rutas con BACKEND «esplora».
const KNOTS_ELECTRS_PORT = 3011;
function knotsApi(req, res) {
  const rest = req.url.slice(KNOTS_PREFIX.length);
  if (rest.startsWith('/api/') && !rest.startsWith('/api/v1/') && !rest.startsWith('/api/v1?')) {
    proxy(req, res, rest.slice('/api'.length), KNOTS_ELECTRS_PORT);
    return true;
  }
  const target = backendPath(rest);
  if (!target) return false;
  proxy(req, res, target, KNOTS_BACKEND_PORT);
  return true;
}

// Página de inicio (elegir explorador)
const INICIO = path.join(__dirname, 'inicio.html');
// ¿El visitante está en la red local? (IPv4 privadas, enlace local, ULA de IPv6, localhost)
function ipLocal(ip) {
  const v = String(ip || '').replace(/^::ffff:/, '');
  const m = v.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (m) {
    const a = +m[1], b = +m[2];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return v === '::1' || /^f[cd][0-9a-f]{2}:/i.test(v) || /^fe[89ab][0-9a-f]:/i.test(v);
}

// Por HTTPS la conexión llega reenviada desde 127.0.0.1 (ver «mux» abajo): las direcciones de verdad se
// guardan aquí, por el puerto de origen de ese reenvío
const INTERNAL_TLS_PORT = parseInt(process.env.INTERNAL_TLS_PORT || '8444', 10);
const tlsOrigen = new Map();
function origen(req) {
  const s = req.socket;
  if (s.localPort === INTERNAL_TLS_PORT && tlsOrigen.has(s.remotePort)) return tlsOrigen.get(s.remotePort);
  return { remote: s.remoteAddress, local: s.localAddress, port: s.localPort };
}

function inicio(req, res) {
  try {
    // El enlace al panel solo se enseña a quien entra desde la red local, con la IP del nodo (LAN_IP)
    const o = origen(req);
    const local = ipLocal(o.remote);
    const ip = (process.env.LAN_IP || String(o.local || '')).replace(/^::ffff:/, '');
    const host = ip.includes(':') ? `[${ip}]` : ip;
    let html = fs.readFileSync(INICIO, 'utf8')
      .replace('__PANEL__', local && ip ? `http://${host}:${PANEL_PORT}/` : '')
      .replace('__XMR__', process.env.XMR_EXPLORER === '0' ? '0' : '1')
      .replace('__KNOTS__', KNOTS_ON ? '1' : '0')
      .replace('__BTC__', BTC_ON ? '1' : '0')
      .replace('__ETH__', otterscanListo() ? String(ETH_PORT) : '')
      .replace('__PARADOS__', Object.keys(apagado()).filter((k) => apagado()[k] === true).join(','));
    html = conFavicon(html);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html);
  } catch { res.writeHead(302, { Location: BTC_ON ? '/btc/' : '/xmr/' }); res.end(); }
}

// ---------- Explorador de Ethereum (Otterscan) ----------
const ETH_PORT = parseInt(process.env.ETH_EXPLORER_PORT || '5100', 10);
const OTS_ROOT = path.join(os.homedir(), 'otterscan', 'dist');
// La IP del LXC de Ethereum la guarda el panel (Admin → Cadenas → Ethereum) al instalarlo
const ETH_ESTADO = path.join(os.homedir(), '.config', 'nodo-cripto', 'ethereum.json');
function ethIp() {
  try {
    const j = JSON.parse(fs.readFileSync(ETH_ESTADO, 'utf8'));
    const ip = j && j.fase === 'instalado' && j.lxc && String(j.lxc.ip || '').replace(/\/\d+$/, '');
    if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  } catch { /* sin Ethereum */ }
  return null;
}
const otterscanListo = () => ETH_PORT > 0 && !!ethIp() && isFileIn(OTS_ROOT, path.join(OTS_ROOT, 'index.html'));
function isFileIn(root, f) {
  try { return f.startsWith(root + path.sep) && fs.statSync(f).isFile(); } catch { return false; }
}
// El navegador solo puede hablar con esta misma web: nada de Sourcify, Kleros, IPFS ni otras webs de fuera
const OTS_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
  + "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; "
  + "frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
// Solo consultas de lectura: ni enviar transacciones ni firmar
const RPC_OK = /^(eth|net|web3|ots|erigon)_[A-Za-z]+$/;
const RPC_NO = /^eth_(send|sign|submit)/i;

function otsConfig(req) {
  const o = origen(req);
  const tls = req.socket.encrypted || req.socket.localPort === INTERNAL_TLS_PORT;
  const host = (req.headers.host || '').replace(/[^A-Za-z0-9.\-[\]:]/g, '') || `${o.local}:${ETH_PORT}`;
  return {
    erigonURL: `${tls ? 'https' : 'http'}://${host}/rpc`,
    experimentalFixedChainId: 1,
    chainInfo: { name: 'Ethereum', faucets: [], nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 } },
    branding: { siteName: 'Otterscan', networkTitle: 'nodo', hideAnnouncements: true },
    // Sin Sourcify (preguntaría a sourcify.dev por cada contrato que mires): una fuente local que no existe
    sourcify: { sources: { 'Sin Sourcify (privacidad)': { url: '/sin-sourcify', backendFormat: 'RepositoryV1' } },
      localContractVerification: { enabled: false } },
    revertTraces: { enabled: false },
    externalDataSources: { ccip: { ensLookups: false }, kleros: { enabled: false } },
  };
}

function ethRpc(req, res) {
  const ip = ethIp();
  const fin = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (!ip) return fin(503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Ethereum no está instalado' } });
  if (req.method !== 'POST') return fin(405, { error: 'solo POST' });
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > 1024 * 1024) req.destroy(); else chunks.push(c); });
  req.on('end', () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fin(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON no válido' } }); }
    const lista = Array.isArray(body) ? body : [body];
    if (!lista.length || lista.length > 100) return fin(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'petición no válida' } });
    for (const r of lista) {
      const m = r && typeof r.method === 'string' ? r.method : '';
      if (!RPC_OK.test(m) || RPC_NO.test(m)) {
        return fin(403, { jsonrpc: '2.0', id: r && r.id != null ? r.id : null, error: { code: -32601, message: `método no permitido: ${m.slice(0, 60)}` } });
      }
    }
    const datos = Buffer.from(JSON.stringify(body));
    const p = http.request({ host: ip, port: 8545, method: 'POST', path: '/', timeout: 60000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': datos.length } }, (r) => {
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json' }); r.pipe(res);
    });
    p.on('timeout', () => p.destroy(new Error('timeout')));
    p.on('error', () => { if (!res.headersSent) fin(502, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Reth no responde' } }); else res.end(); });
    p.end(datos);
  });
}

// Altura de Ethereum para la página de inicio (la pide a Reth el servidor: la página no puede ir a otro puerto)
function ethAltura(req, res) {
  const ip = ethIp();
  const no = () => { if (!res.headersSent) { res.writeHead(503); res.end(); } };
  if (!ip || !otterscanListo() || apagado().eth) return no();
  const datos = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
  const p = http.request({ host: ip, port: 8545, method: 'POST', path: '/', timeout: 5000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(datos) } }, (r) => {
    const c = []; r.on('data', (d) => c.push(d));
    r.on('end', () => {
      let h = NaN; try { h = parseInt(JSON.parse(Buffer.concat(c).toString()).result, 16); } catch { /* nada */ }
      if (!(h > 0)) return no();
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); res.end(String(h));
    });
  });
  p.on('timeout', () => p.destroy(new Error('timeout')));
  p.on('error', no);
  p.end(datos);
}

function otterscan(req, res) {
  res.setHeader('Content-Security-Policy', OTS_CSP);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!ipLocal(origen(req).remote)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Solo desde la red local'); }
  let u;
  try { u = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  if (u === '/rpc' && !apagado().eth) return ethRpc(req, res);
  if (u === '/favicon.svg' || u === '/favicon.ico') return favicon(req, res);
  if (apagado().eth) {
    if (u === '/rpc') { res.writeHead(503, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Ethereum está parado' } })); }
    return parado(res, 'Ethereum');
  }
  if (!otterscanListo()) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('El explorador de Ethereum no está listo: hace falta el LXC de Ethereum instalado y Otterscan compilado (install.sh, paso otterscan).');
  }
  if (u === '/config.json') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify(otsConfig(req)));
  }
  const f = path.normalize(path.join(OTS_ROOT, u));
  const file = u !== '/' && isFileIn(OTS_ROOT, f) ? f : path.join(OTS_ROOT, 'index.html');   // rutas de la app → index.html
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  if (file.endsWith('index.html')) {
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(conFavicon(fs.readFileSync(file, 'utf8')));
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': /\/assets\//.test(u) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600' });
  fs.createReadStream(file).pipe(res);
}

function api(req, res) {
  if (req.url.startsWith('/api/v1/services')) { res.writeHead(404); res.end(); return true; }
  const target = backendPath(req.url);
  if (target) { proxy(req, res, target); return true; }
  return false;
}

function handler(req, res) {
  const u = req.url;
  // Por HTTPS todo llega aquí: lo que entró por el puerto de Ethereum es de Otterscan
  if (ETH_PORT > 0 && origen(req).port === ETH_PORT) return otterscan(req, res);
  // Servicio onion: mempool en la raíz, como siempre
  if (req.socket.localPort === PORT) {
    if (u === '/api' || u === '/api/') return serveStatic(req, res);
    if (api(req, res)) return;
    return serveStatic(req, res);
  }
  if (u === '/' || u.startsWith('/?') || u === '/index.html') return inicio(req, res);
  if (u === '/panel' || u.startsWith('/panel/')) return panel(req, res);
  if (u === '/eth-altura') return ethAltura(req, res);
  if (u === '/favicon.svg' || u === '/favicon.ico') return favicon(req, res);
  if (KNOTS_ON && /^\/(knots\/)?resources\/mempooldotguide\.png(\?|$)/.test(u)) return knotsLogo(req, res);
  if (u === XMR_PREFIX || u.startsWith(`${XMR_PREFIX}/`)) {
    if (apagado().xmr && !u.startsWith(`${XMR_PREFIX}/api/`)) return aInicio(res);
    return monero(req, res);
  }
  if (KNOTS_ON && (u === KNOTS_PREFIX || u.startsWith(`${KNOTS_PREFIX}/`))) {
    if (apagado().knots && !u.startsWith(`${KNOTS_PREFIX}/api/`)) return aInicio(res);
    if (u === KNOTS_PREFIX) { res.writeHead(301, { Location: `${KNOTS_PREFIX}/` }); return res.end(); }
    if (knotsApi(req, res)) return;
    return serveStatic(req, res, KNOTS_PREFIX);
  }
  if (!BTC_ON) {
    // Sin Bitcoin Core: lo que sería del explorador de Bitcoin vuelve a la página de inicio
    if (u === '/btc' || u.startsWith('/btc/') || u.startsWith('/api/')) { res.writeHead(302, { Location: '/' }); return res.end(); }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado');
  }
  if (apagado().btc && (u === '/btc' || u.startsWith('/btc/'))) return aInicio(res);
  if (u === '/btc') { res.writeHead(301, { Location: '/btc/' }); return res.end(); }
  if (u.startsWith('/btc/')) return serveStatic(req, res, '/btc');
  if (api(req, res)) return;
  // Ficheros de mempool con ruta absoluta (/resources/…); el resto son rutas de mempool sin /btc
  if (serveStatic(req, res, '', false) !== false) return;
  res.writeHead(302, { Location: `/btc${u}` });
  res.end();
}

// Websockets
function onUpgrade(req, socket, head) {
  const knots = KNOTS_ON && req.url.startsWith(`${KNOTS_PREFIX}/`) && req.socket.localPort !== PORT;
  const target = backendPath(knots ? req.url.slice(KNOTS_PREFIX.length) : req.url);
  if (!target) return socket.destroy();
  const upstream = net.connect(knots ? KNOTS_BACKEND_PORT : BACKEND_PORT, BACKEND_HOST, () => {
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

// HTTP en la red local (HTTP_PLAIN_PORTS, p. ej. 80): la web normal, sin redirigir a https://
const PLAIN_PORTS = (process.env.HTTP_PLAIN_PORTS || '').split(',').map((x) => parseInt(x, 10)).filter((n) => n > 0);
for (const p of PLAIN_PORTS) {
  const srv = http.createServer(handler);
  srv.on('upgrade', onUpgrade);
  srv.on('error', (e) => console.error(`No se pudo abrir 0.0.0.0:${p} (http): ${e.code}`));
  const h = process.env.HTTPS_HOST || '0.0.0.0';
  srv.listen(p, h, () => console.log(`mempool frontend: http en ${h}:${p}`));
}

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
  const mux = (socket, plain = redirectServer) => {
    socket.on('error', () => socket.destroy());
    socket.once('data', (buf) => {
      if (buf[0] === 0x16) {
        const upstream = net.connect(INTERNAL_TLS_PORT, '127.0.0.1', () => {
          const k = upstream.localPort;
          tlsOrigen.set(k, { remote: socket.remoteAddress, local: socket.localAddress, port: socket.localPort });
          upstream.on('close', () => tlsOrigen.delete(k));
          upstream.write(buf);
          socket.pipe(upstream); upstream.pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
      } else {
        socket.pause();
        socket.unshift(buf);
        plain.emit('connection', socket);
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
  // Ethereum: https:// y también http:// (sin redirigir) en el mismo puerto
  if (ETH_PORT > 0) {
    const ethHttp = http.createServer(otterscan);
    listen(net.createServer((s) => mux(s, ethHttp)), ETH_PORT, 'Ethereum (Otterscan), https y http');
  }
} else if (ETH_PORT > 0) {
  const ethHttp = http.createServer(otterscan);
  const h = process.env.HTTPS_HOST || '0.0.0.0';
  ethHttp.on('error', (e) => console.error(`No se pudo abrir ${h}:${ETH_PORT} (Ethereum): ${e.code}`));
  ethHttp.listen(ETH_PORT, h, () => console.log(`Ethereum (Otterscan) en http://${h}:${ETH_PORT}`));
}
