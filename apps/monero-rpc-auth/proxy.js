// Proxy con usuario y contraseña (HTTP Digest, igual que monerod) para el RPC completo de Monero en la red local.
// monerod escucha sin contraseña solo en 127.0.0.1:18081 (Monero GUI de la VM y el panel);
// este proxy escucha en la IP de red (LISTEN_HOST, puertos 18081 y 18089) y solo deja pasar a quien envía el usuario y la contraseña
// de ~/.monero-rpc-login.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LISTEN_HOST = process.env.LISTEN_HOST;
if (!LISTEN_HOST) { console.error('Falta LISTEN_HOST (la IP de red del nodo)'); process.exit(1); }
const LISTEN_PORTS = (process.env.LISTEN_PORTS || process.env.LISTEN_PORT || '18081').split(',').map((x) => parseInt(x, 10)).filter(Boolean);
const TARGET_HOST = '127.0.0.1';
const TARGET_PORT = parseInt(process.env.TARGET_PORT || '18081', 10);
const REALM = 'monero-rpc';
// IPs o rangos IPv4 de confianza que entran sin contraseña (separados por comas), p. ej. 192.168.1.50 o 192.168.0.0/16
const ALLOW_LIST = (process.env.ALLOW_IPS || '').split(',').map((x) => x.trim()).filter(Boolean);
const ip2n = (ip) => { const p = ip.split('.').map(Number); return p.length === 4 && p.every((x) => x >= 0 && x <= 255) ? ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3] : null; };
const ALLOW_NETS = ALLOW_LIST.map((e) => {
  const [ip, bits = '32'] = e.split('/'); const n = ip2n(ip); const b = parseInt(bits, 10);
  if (n === null || !(b >= 0 && b <= 32)) { console.error(`ALLOW_IPS: entrada no válida "${e}"`); return null; }
  const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
  return { net: (n & mask) >>> 0, mask };
}).filter(Boolean);
const allowed = (ip) => { const n = ip2n(ip); return n !== null && ALLOW_NETS.some((a) => ((n & a.mask) >>> 0) === a.net); };
const clientIp = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
const NONCE_TTL_MS = 10 * 60 * 1000;

const cred = fs.readFileSync(path.join(os.homedir(), '.monero-rpc-login'), 'utf8').trim();
const USER = cred.slice(0, cred.indexOf(':'));
const PASS = cred.slice(cred.indexOf(':') + 1);
const md5 = (x) => crypto.createHash('md5').update(x).digest('hex');
const HA1 = md5(`${USER}:${REALM}:${PASS}`);

const nonces = new Map(); // nonce -> caducidad
setInterval(() => { const now = Date.now(); for (const [n, t] of nonces) if (t < now) nonces.delete(n); }, 60000).unref();

function challenge(res, stale = false) {
  const nonce = crypto.randomBytes(16).toString('base64');
  nonces.set(nonce, Date.now() + NONCE_TTL_MS);
  res.writeHead(401, {
    'WWW-Authenticate': `Digest qop="auth",algorithm=MD5,realm="${REALM}",nonce="${nonce}",stale=${stale}`,
    'Content-Length': 0,
  });
  res.end();
}

function parseDigest(h) {
  if (!h || !/^Digest\s/i.test(h)) return null;
  const p = {};
  h.replace(/^Digest\s+/i, '').replace(/(\w+)=("([^"]*)"|[^,\s]*)/g, (_, k, v, q) => { p[k.toLowerCase()] = q !== undefined ? q : v; });
  return p;
}

const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const why = (req, m) => console.log(`Motivo (${req.socket.remoteAddress}): ${m}`);
function check(req) {
  const p = parseDigest(req.headers.authorization);
  if (!p) { if (req.headers.authorization) why(req, 'cabecera no Digest: ' + String(req.headers.authorization || '').split(' ')[0]); return 'bad'; }
  if (p.username !== USER) { why(req, `usuario distinto (recibido "${p.username}")`); return 'bad'; }
  if (p.realm !== REALM || !p.nonce || !p.response) { why(req, `campos: realm=${p.realm} nonce=${!!p.nonce} response=${!!p.response}`); return 'bad'; }
  if (!nonces.has(p.nonce)) return 'stale';
  let ha1 = HA1;
  if (/^MD5-sess$/i.test(p.algorithm || '')) ha1 = md5(`${HA1}:${p.nonce}:${p.cnonce || ''}`);
  const ha2 = md5(`${req.method}:${p.uri}`);
  const expected = p.qop ? md5(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  if (!safeEqual(expected, String(p.response).toLowerCase())) {
    why(req, `respuesta no coincide (algorithm=${p.algorithm} qop=${p.qop} nc=${p.nc} uri=${p.uri} url=${req.url} metodo=${req.method}) -> contraseña incorrecta o cliente distinto`);
    return 'bad';
  }
  nonces.set(p.nonce, Date.now() + NONCE_TTL_MS);
  return 'ok';
}

function handle(req, res) {
  const r = allowed(clientIp(req)) ? 'ok' : check(req);
  if (r !== 'ok') {
    if (r === 'bad' && req.headers.authorization) console.log(`Acceso denegado desde ${req.socket.remoteAddress}`);
    req.resume();
    return challenge(res, r === 'stale');
  }
  const headers = { ...req.headers, host: `${TARGET_HOST}:${TARGET_PORT}` };
  delete headers.authorization;
  const up = http.request({ host: TARGET_HOST, port: TARGET_PORT, method: req.method, path: req.url, headers }, (ur) => {
    res.writeHead(ur.statusCode, ur.headers);
    ur.pipe(res);
  });
  up.setTimeout(300000, () => up.destroy(new Error('monerod no responde en 300 s'))); // espera a monerod hasta 300 s
  up.on('error', (e) => { console.error(`Error hacia monerod: ${e.message}`); if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(up);
}

if (ALLOW_NETS.length) console.log(`Sin contraseña para: ${ALLOW_LIST.join(', ')}`);
for (const port of LISTEN_PORTS) {
  const server = http.createServer(handle);
  server.keepAliveTimeout = 300000; // 300 s: mantener abiertas las conexiones inactivas (asb y otros clientes)
  server.headersTimeout = 300000;   // 300 s para recibir las cabeceras de cada petición (por defecto 60 s)
  server.requestTimeout = 300000;   // 300 s para recibir la petición completa
  server.timeout = 0;               // sin límite de inactividad del socket mientras haya una petición en curso
  server.on('error', (e) => { console.error(`No se pudo abrir ${LISTEN_HOST}:${port}: ${e.code}`); process.exit(1); });
  server.listen(port, LISTEN_HOST, () => console.log(`RPC completo de Monero con contraseña en ${LISTEN_HOST}:${port} -> ${TARGET_HOST}:${TARGET_PORT}`));
}
