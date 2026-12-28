// Panel de estado de los nodos (Bitcoin, electrs, mempool, Monero, Tor, I2P).
// Recoge el estado cada pocos segundos y lo sirve en /api/status. La página /admin (con contraseña,
// ver admin.js) permite reiniciar servicios y cambiar algunos ajustes.
// Tiene su propio servidor HTTP (PANEL_HOST:PANEL_PORT, por defecto 0.0.0.0:8090): http://<IP del nodo>:8090.
// Solo contesta a IPs de la red local; no tiene servicio onion.
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const admin = require('./admin');
const eth = require('./eth');
const FP = require('./fuentes-precios');
const HP = require('./historial-precios');
eth.iniciar();

const PORT = parseInt(process.env.PANEL_PORT || '8090', 10);
const HOST = process.env.PANEL_HOST || '0.0.0.0';
const INTERVAL_MS = 10000;
const HOME = os.homedir();
const BITCOIN_CLI = path.join(HOME, '.local/bin/bitcoin-cli');
const DATA_DIR = process.env.DATA_DIR || '/mnt/Blockchain';
const BTC_DATADIR = process.env.BTC_DATADIR || path.join(DATA_DIR, 'Bitcoin');
const ELECTRS_DIR = process.env.ELECTRS_DIR || path.join(DATA_DIR, 'electrs-db');
const MONERO_DIR = process.env.MONERO_DIR || path.join(DATA_DIR, 'Monero');
const BLOCKS_DIR = process.env.BITCOIN_BLOCKSDIR || '';
const NODE_NAME = process.env.NODE_NAME || '';
const ALLOW_IPS = process.env.ALLOW_IPS || '';
const XMR_EXPLORER_PORT = parseInt(process.env.XMR_EXPLORER_PORT || '8081', 10);
// Bitcoin Knots (opcional): su propia cadena, electrs (50011) y mempool (backend 8998)
const KNOTS_CLI = path.join(HOME, '.local/knots/bin/bitcoin-cli');
const KNOTS_DATADIR = process.env.KNOTS_DATADIR || '/mnt/knots/Bitcoin';
const KNOTS_ELECTRS_DIR = process.env.KNOTS_ELECTRS_DIR || '/mnt/knots/electrs-db';
const KNOTS_SYNC = process.env.KNOTS_SYNC || 'tor';
// electrs y mempool de Knots (KNOTS_EXPLORADOR=1); sin ellos solo se consulta el nodo
const KNOTS_WEB = process.env.KNOTS_WEB === '1';
const SERVICES = [
  ['bitcoind', 'Bitcoin Core'], ['electrs', 'electrs'], ['electrs-ssl', 'electrs SSL'],
  ['mempool-backend', 'mempool backend'], ['mempool-frontend', 'mempool web'],
  ['monerod', 'Monero'], ['monero-vigilancia', 'Monero (vigilar direcciones)'], ['monero-rpc-auth', 'Monero RPC (contraseña)'], ['xmr-explorer', 'Explorador Monero'], ['xmr-explorer-ssl', 'Explorador Monero SSL'],
  ['bitcoind-knots', 'Bitcoin Knots'], ['electrs-knots', 'electrs (Knots)'], ['electrs-knots-ssl', 'electrs SSL (Knots)'], ['mempool-knots-backend', 'mempool backend (Knots)'],
  ['tor-nodo', 'Tor'], ['i2pd-nodo', 'I2P'], ['simplex-nodo', 'SimpleX (avisos)'], ['panel', 'Panel'],
].filter(([u]) => u === 'panel' || fs.existsSync(path.join(HOME, '.config/systemd/user', `${u}.service`)));

// ---------- utilidades ----------
function run(cmd, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      // Si se acaba el tiempo, execFile mata el programa y el error no dice nada útil («Command failed: …»)
      if (err && err.killed) return reject(new Error(`${path.basename(cmd)} ${args.find((a) => !a.startsWith('-')) || ''}: no ha contestado en ${Math.round(timeout / 1000)} s (el nodo está ocupado)`));
      if (err) return reject(new Error((stderr || err.message).toString().trim().split('\n')[0]));
      resolve(stdout.toString());
    });
  });
}
const btc = async (method, ...params) => JSON.parse(await run(BITCOIN_CLI, [`-datadir=${BTC_DATADIR}`, method, ...params]));
// Knots suele tener la cadena en un disco duro: mientras conecta bloques puede tardar en contestar (más margen)
const knotsRpc = async (method, ...params) => JSON.parse(await run(KNOTS_CLI, [`-datadir=${KNOTS_DATADIR}`, method, ...params], 30000));
const KNOTS_ON = SERVICES.some(([u]) => u === 'bitcoind-knots');
// Monero e I2P se pueden desactivar desde Admin: entonces no se consultan
const MONERO_ON = SERVICES.some(([u]) => u === 'monerod');
const BTC_ON = SERVICES.some(([u]) => u === 'bitcoind');
const ELECTRS_ON = SERVICES.some(([u]) => u === 'electrs');
const MEMPOOL_ON = SERVICES.some(([u]) => u === 'mempool-backend');
const I2P_ON = SERVICES.some(([u]) => u === 'i2pd-nodo');

const RPC_AGENT = new http.Agent({ keepAlive: true, maxSockets: 1 });
// Petición HTTP que devuelve JSON. Con `auth` ("usuario:contraseña") responde a un reto Digest (RPC de monerod).
function httpJson(url, { method = 'GET', body = null, timeout = 6000, auth = null } = {}, authHeader = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {};
    if (authHeader) headers.Authorization = authHeader;
    const req = http.request(url, { method, timeout, headers, agent: auth ? RPC_AGENT : undefined }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        if (res.statusCode === 401 && auth && !authHeader) {
          const challenges = [];
          for (let i = 0; i < res.rawHeaders.length; i += 2) if (/^www-authenticate$/i.test(res.rawHeaders[i])) challenges.push(res.rawHeaders[i + 1]);
          const ch = challenges.find((c) => /^Digest/i.test(c) && !/MD5-sess/i.test(c)) || challenges.find((c) => /^Digest/i.test(c));
          if (!ch) return reject(new Error('HTTP 401'));
          return httpJson(url, { method, body, timeout, auth }, digestHeader(ch, auth, method, new URL(url).pathname)).then(resolve, reject);
        }
        if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(data)); } catch { resolve(data); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('sin respuesta')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function digestHeader(challenge, auth, method, uri) {
  const crypto = require('crypto');
  const md5 = (x) => crypto.createHash('md5').update(x).digest('hex');
  const p = {};
  challenge.replace(/^Digest\s+/i, '').replace(/(\w+)=("([^"]*)"|[^,]*)/g, (_, k, v, q) => { p[k.toLowerCase()] = q !== undefined ? q : v; });
  const i = auth.indexOf(':'); const user = auth.slice(0, i), pass = auth.slice(i + 1);
  const cnonce = crypto.randomBytes(8).toString('hex'), nc = '00000001';
  let ha1 = md5(`${user}:${p.realm}:${pass}`);
  if (/MD5-sess/i.test(p.algorithm || '')) ha1 = md5(`${ha1}:${p.nonce}:${cnonce}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = (p.qop || '').split(',').map((x) => x.trim()).includes('auth') ? 'auth' : null;
  const response = qop ? md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}"`;
  if (qop) h += `, cnonce="${cnonce}", nc=${nc}, qop=${qop}`;
  h += `, response="${response}"`;
  if (p.opaque) h += `, opaque="${p.opaque}"`;
  if (p.algorithm) h += `, algorithm=${p.algorithm}`;
  return h;
}

// Usuario y contraseña del RPC completo de monerod (fichero privado, nunca se envía al navegador)
const MONERO_AUTH = (() => { try { return fs.readFileSync(path.join(HOME, '.monero-rpc-login'), 'utf8').trim(); } catch { return null; } })();

function electrumCall(method, params = [], timeout = 6000, port = 50001) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = '';
    const t = setTimeout(() => { s.destroy(); reject(new Error('sin respuesta')); }, timeout);
    s.on('connect', () => s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'));
    s.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { clearTimeout(t); s.end(); try { resolve(JSON.parse(buf.slice(0, i)).result); } catch (e) { reject(e); } }
    });
    s.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const readText = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
const safe = async (fn) => { try { return await fn(); } catch (e) { return { error: e.message }; } };
const countBy = (arr, key) => arr.reduce((acc, x) => { const k = key(x); acc[k] = (acc[k] || 0) + 1; return acc; }, {});


// ---------- GeoIP local (base de datos del paquete tor-geoipdb; no se consulta nada en internet) ----------
const GEOIP4 = '/usr/share/tor/geoip', GEOIP6 = '/usr/share/tor/geoip6';
let geo4 = null, geo6 = null;
function loadGeo4() {
  const lines = fs.readFileSync(GEOIP4, 'utf8').split('\n').filter((l) => l && l[0] !== '#');
  const lo = new Float64Array(lines.length), hi = new Float64Array(lines.length), cc = new Array(lines.length);
  lines.forEach((l, i) => { const [a, b, c] = l.split(','); lo[i] = +a; hi[i] = +b; cc[i] = c; });
  return { lo, hi, cc };
}
const ip6big = (s) => {
  let [h, t] = s.split('::'); const hp = h ? h.split(':') : [], tp = t !== undefined ? (t ? t.split(':') : []) : [];
  const parts = t !== undefined ? [...hp, ...Array(8 - hp.length - tp.length).fill('0'), ...tp] : hp;
  return parts.reduce((acc, x) => (acc << 16n) + BigInt(parseInt(x || '0', 16)), 0n);
};
function loadGeo6() {
  const lines = fs.readFileSync(GEOIP6, 'utf8').split('\n').filter((l) => l && l[0] !== '#');
  const lo = [], hi = [], cc = [];
  for (const l of lines) { const [a, b, c] = l.split(','); lo.push(ip6big(a)); hi.push(ip6big(b)); cc.push(c); }
  return { lo, hi, cc };
}
function bsearch(db, v) {
  let a = 0, b = db.lo.length - 1;
  while (a <= b) { const m = (a + b) >> 1; if (v < db.lo[m]) b = m - 1; else if (v > db.hi[m]) a = m + 1; else return db.cc[m]; }
  return null;
}
function country(ip) {
  try {
    if (!ip) return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
      if (!geo4) geo4 = loadGeo4();
      const v = ip.split('.').reduce((acc, x) => acc * 256 + parseInt(x, 10), 0);
      const c = bsearch(geo4, v); return c && c !== '??' ? c : null;
    }
    if (ip.includes(':')) {
      if (!geo6) geo6 = loadGeo6();
      const c = bsearch(geo6, ip6big(ip)); return c && c !== '??' ? c : null;
    }
  } catch { }
  return null;
}
// "1.2.3.4:8333" / "[2001::1]:8333" / "xxx.onion:8333" -> { host, port }
function splitAddr(a) {
  const m = String(a).match(/^\[(.+)\]:(\d+)$/) || String(a).match(/^(.+):(\d+)$/);
  return m ? { host: m[1], port: +m[2] } : { host: String(a), port: null };
}

// ---------- recogida de datos ----------
async function services() {
  const units = SERVICES.map(([u]) => `${u}.service`);
  const out = await run('systemctl', ['--user', 'show', ...units, '-p', 'Id,ActiveState,SubState,ActiveEnterTimestampMonotonic,NRestarts,UnitFileState']);
  const uptimeUs = os.uptime() * 1e6;
  return out.trim().split(/\n\n+/).map((block) => {
    const p = Object.fromEntries(block.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const id = p.Id.replace(/\.service$/, '');
    const since = parseInt(p.ActiveEnterTimestampMonotonic || '0', 10);
    return {
      id, name: (SERVICES.find(([u]) => u === id) || [])[1] || id,
      active: p.ActiveState, sub: p.SubState, enabled: p.UnitFileState,
      restarts: parseInt(p.NRestarts || '0', 10),
      uptimeSec: p.ActiveState === 'active' && since ? Math.max(0, Math.round((uptimeUs - since) / 1e6)) : null,
    };
  });
}

async function bitcoin(rpc = btc) {
  const [chain, netinfo, peers, mempool] = await Promise.all([
    rpc('getblockchaininfo'), rpc('getnetworkinfo'), rpc('getpeerinfo'), rpc('getmempoolinfo'),
  ]);
  const best = await rpc('getblock', chain.bestblockhash, '1').catch(() => null);
  return {
    version: netinfo.subversion, blocks: chain.blocks, headers: chain.headers,
    progress: chain.verificationprogress, ibd: chain.initialblockdownload,
    // Antes de guardar las cabeceras, Bitcoin las descarga una vez solo para comprobar su trabajo (anti-DoS):
    // mientras tanto «headers» sigue en 0 y el avance está en presynced_headers de cada par
    presync: peers.reduce((m, p) => Math.max(m, p.presynced_headers ?? -1), -1),
    // Altura que dicen tener los pares (referencia mientras aún no hay cabeceras propias)
    peerHeight: peers.reduce((m, p) => Math.max(m, p.startingheight ?? -1), -1),
    sizeOnDisk: chain.size_on_disk, lastBlockTime: best ? best.time : chain.time,
    peers: { total: peers.length, in: peers.filter((p) => p.inbound).length, out: peers.filter((p) => !p.inbound).length,
      byNetwork: countBy(peers, (p) => p.network) },
    onion: (netinfo.localaddresses || []).map((a) => `${a.address}:${a.port}`),
    reachable: netinfo.networks.filter((n) => n.reachable).map((n) => n.name),
    mempool: { txs: mempool.size, bytes: mempool.bytes, usage: mempool.usage, minFee: mempool.mempoolminfee },
    warnings: netinfo.warnings,
    list: peers.map((p) => {
      const { host } = splitAddr(p.addr);
      const hidden = p.inbound && (p.network === 'onion' || p.network === 'i2p') ;
      return {
        addr: hidden ? null : p.addr, network: p.network, inbound: p.inbound, type: p.connection_type,
        client: (p.subver || '').replace(/^\/|\/$/g, ''), ping: p.pingtime ?? null,
        since: p.conntime, recv: p.bytesrecv, sent: p.bytessent,
        country: ['ipv4', 'ipv6'].includes(p.network) ? country(host) : null,
      };
    }),
  };
}

async function electrs(port = 50001) {
  const [tip, version] = await Promise.all([
    electrumCall('blockchain.headers.subscribe', [], 6000, port),
    electrumCall('server.version', ['panel', '1.4'], 6000, port).catch(() => null),
  ]);
  return { height: tip.height, version: Array.isArray(version) ? version[0] : null };
}

async function mempoolApi(port = 8999) {
  const [height, fees, mp] = await Promise.all([
    httpJson(`http://127.0.0.1:${port}/api/v1/blocks/tip/height`),
    httpJson(`http://127.0.0.1:${port}/api/v1/fees/recommended`).catch(() => null),
    httpJson(`http://127.0.0.1:${port}/api/v1/mempool`).catch(() => null),
  ]);
  return { height: Number(height), fees, count: mp && mp.count, vsize: mp && mp.vsize };
}

async function monero() {
  const info = await httpJson('http://127.0.0.1:18081/get_info', { timeout: 8000, auth: MONERO_AUTH });
  const conns = await httpJson('http://127.0.0.1:18081/json_rpc',
    { method: 'POST', body: { jsonrpc: '2.0', id: '0', method: 'get_connections' }, timeout: 8000, auth: MONERO_AUTH })
    .then((r) => (r.result && r.result.connections) || []).catch(() => []);
  // Hora del último bloque (para «hace cuánto»)
  const lastBlockTime = await httpJson('http://127.0.0.1:18081/json_rpc',
    { method: 'POST', body: { jsonrpc: '2.0', id: '0', method: 'get_last_block_header' }, timeout: 8000, auth: MONERO_AUTH })
    .then((r) => (r.result && r.result.block_header && r.result.block_header.timestamp) || null).catch(() => null);
  // Con XMR_SYNC=tor monerod lleva "proxy=" y los pares de internet van por Tor; con XMR_SYNC=internet, directos
  const proxied = /^proxy=/m.test(readText(path.join(MONERO_DIR, 'bitmonero.conf')) || '');
  const zone = { 1: proxied ? 'clearnet vía Tor' : 'clearnet', 2: 'IPv6', 3: 'I2P', 4: 'Tor' };
  return {
    version: info.version, height: info.height, target: info.target_height, lastBlockTime,
    pruned: moneroPruned(),
    synchronized: info.synchronized, busySyncing: info.busy_syncing,
    txPool: info.tx_pool_size, dbSize: info.database_size, nettype: info.nettype,
    out: info.outgoing_connections_count, in: info.incoming_connections_count,
    byZone: countBy(conns, (c) => `${zone[c.address_type] || c.address_type} ${c.incoming ? 'entrante' : 'saliente'}`),
    updateAvailable: info.update_available,
    list: conns.map((c) => {
      const net = { 1: 'ipv4', 2: 'ipv6', 3: 'i2p', 4: 'onion' }[c.address_type] || String(c.address_type);
      const host = c.host || splitAddr(c.address).host;
      return {
        addr: c.address, network: net, inbound: c.incoming, height: c.height, since: Math.round(Date.now() / 1000) - (c.live_time || 0),
        state: c.state, recv: c.recv_count, sent: c.send_count, pruned: !!c.pruning_seed,
        viaTor: proxied && (net === 'ipv4' || net === 'ipv6'),
        country: net === 'ipv4' || net === 'ipv6' ? country(host) : null,
      };
    }),
  };
}

async function i2p() {
  const html = await new Promise((resolve, reject) => {
    const req = http.get('http://127.0.0.1:7070/', { timeout: 5000 }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(d));
    });
    req.on('timeout', () => req.destroy(new Error('sin respuesta')));
    req.on('error', reject);
  });
  const text = html.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]*>/g, ' ').replace(/&#[0-9]+;/g, ' ');
  const grab = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  return {
    status: grab(/Network status:\s*([^\n]+)/),
    tunnelSuccess: grab(/Tunnel creation success rate:\s*([0-9]+%)/),
    routers: grab(/Routers:\s*([0-9]+)/),
    clientTunnels: grab(/Client Tunnels:\s*([0-9]+)/),
    transitTunnels: grab(/Transit Tunnels:\s*([0-9]+)/),
    uptime: grab(/Uptime:\s*([^\n]+)/),
    version: grab(/Version:\s*([0-9.]+)/),
  };
}

function tor() {
  const hs = (n) => readText(path.join(HOME, '.tor-nodo', n, 'hostname'));
  return {
    onions: { electrs: hs('hs-electrs') && `${hs('hs-electrs')}:50001`, mempool: hs('hs-mempool'), monero: hs('hs-monero') && `${hs('hs-monero')}:18084`, xmrExplorer: hs('hs-xmr-explorer') },
  };
}

// Discos de las cadenas: uno por sistema de archivos, con lo que guarda cada uno
function dataDisks(disk) {
  const sys = (() => { try { return fs.statSync('/').dev; } catch { return null; } })();
  const out = new Map();
  const dirs = [['Bitcoin', BTC_DATADIR], ['bloques', BLOCKS_DIR], ['electrs', ELECTRS_DIR], ['Monero', MONERO_DIR]];
  if (KNOTS_ON) dirs.push(['Knots', KNOTS_DATADIR], ...(KNOTS_WEB ? [['electrs Knots', KNOTS_ELECTRS_DIR]] : []));
  for (const [label, dir] of dirs) {
    if (!dir) continue;
    let dev; try { dev = fs.statSync(dir).dev; } catch { continue; }
    if (!out.has(dev)) out.set(dev, { what: [], path: dir, system: dev === sys, ...(disk(dir) || {}) });
    out.get(dev).what.push(label);
  }
  return [...out.values()];
}

function system() {
  const disk = (p) => { try { const s = fs.statfsSync(p); return { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch { return null; } };
  let temp = null;
  try {
    for (const z of fs.readdirSync('/sys/class/thermal').filter((d) => d.startsWith('thermal_zone'))) {
      const v = parseInt(readText(`/sys/class/thermal/${z}/temp`), 10);
      if (v > 0) { temp = Math.max(temp || 0, v / 1000); }
    }
  } catch {}
  const mem = readText('/proc/meminfo') || '';
  const kb = (k) => { const m = mem.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')); return m ? parseInt(m[1], 10) * 1024 : null; };
  return {
    hostname: os.hostname(), uptimeSec: Math.round(os.uptime()), load: os.loadavg(), cpus: os.cpus().length,
    mem: { total: kb('MemTotal'), available: kb('MemAvailable') },
    swap: { total: kb('SwapTotal'), free: kb('SwapFree') },
    disks: { system: disk('/'), data: dataDisks(disk) },
    nodeName: NODE_NAME, allowIps: ALLOW_IPS, xmrExplorerPort: SERVICES.some(([u]) => u === 'xmr-explorer') ? XMR_EXPLORER_PORT : null,
    temp,
    explorers: { btc: SERVICES.some(([u]) => u === 'mempool-backend'), knots: SERVICES.some(([u]) => u === 'mempool-knots-backend'), xmr: SERVICES.some(([u]) => u === 'xmr-explorer') },
    lanIp: process.env.LAN_IP || (() => { for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.family === 'IPv4' && !a.internal) return a.address; return null; })(),
  };
}

function certInfo() {
  try {
    const { X509Certificate } = require('crypto');
    const c = new X509Certificate(fs.readFileSync(path.join(HOME, '.electrs-ssl/cert.pem')));
    return { validTo: c.validTo, names: c.subjectAltName, sha256: c.fingerprint256 };
  } catch { return null; }
}


// ---------- logs ----------
// Fuentes: el journal de cada servicio de usuario y dos archivos (Bitcoin Core escribe en debug.log, no en el journal).
const LOG_FILES = {
  'bitcoind-debug': { label: 'Bitcoin Core (debug.log)', file: path.join(BTC_DATADIR, 'debug.log') },
  'monerod-file': { label: 'Monero (bitmonero.log)', file: path.join(MONERO_DIR, 'bitmonero.log') },
  ...(KNOTS_ON ? { 'knots-debug': { label: 'Bitcoin Knots (debug.log)', file: path.join(KNOTS_DATADIR, 'debug.log') } } : {}),
};
const LOG_SOURCES = [
  { id: 'all', label: 'Todos' },
  ...SERVICES.map(([u, l]) => ({ id: u, label: l })),
  ...Object.entries(LOG_FILES).map(([id, f]) => ({ id, label: f.label })),
];
// Con Ethereum instalado (su LXC), también sus logs, que se piden por SSH
const logSources = () => (eth.instalado() ? [...LOG_SOURCES, ...Object.entries(eth.SERVICIOS).map(([id, label]) => ({ id: `eth-${id}`, label }))] : LOG_SOURCES);
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
// Por si algún programa escribe una contraseña o un token en el log: se oculta el valor.
const REDACT = [
  [/\b(rpc)?(password|passwd|pass|rpcauth|auth|token|secret|cookie|apikey|api_key)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, (m, a, k, sep) => `${a || ''}${k}${sep}<oculto>`],
  [/(authorization:\s*)(digest|basic|bearer)\s+.*/gi, '$1<oculto>'],
];
const redact = (t) => REDACT.reduce((acc, [re, rep]) => acc.replace(re, rep), t);
function levelOf(prio, msg) {
  if (prio !== undefined && prio !== null && prio <= 3) return 'error';
  if (prio === 4) return 'warn';
  if (/\b(error|errors|fatal|failed|failure|crit(ical)?|panic|exception|denegado)\b|\bERR:|\tERROR\t/i.test(msg)) return 'error';
  if (/\b(warn|warning|stale|timeout|timed out)\b|\tWARNING\t/i.test(msg)) return 'warn';
  return 'info';
}
function clean(msg) { return redact(String(msg).replace(ANSI, '').replace(/\r/g, '')); }

async function journalLogs(units, lines) {
  const args = ['--user', '--no-pager', '-o', 'json', '-n', String(lines),
    '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_USER_UNIT,USER_UNIT,SYSLOG_IDENTIFIER'];
  for (const u of units) args.push('-u', `${u}.service`);
  const out = await run('journalctl', args, 15000);
  const res = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    let msg = j.MESSAGE;
    if (Array.isArray(msg)) msg = Buffer.from(msg).toString('utf8');
    if (msg == null) continue;
    const unit = String(j.USER_UNIT || j._SYSTEMD_USER_UNIT || j.SYSLOG_IDENTIFIER || '').replace(/\.service$/, '');
    const prio = j.PRIORITY !== undefined ? parseInt(j.PRIORITY, 10) : null;
    const text = clean(msg);
    for (const t of text.split('\n')) if (t.trim()) res.push({ ts: Math.floor(Number(j.__REALTIME_TIMESTAMP) / 1000), src: unit, level: levelOf(prio, t), msg: t });
  }
  return res;
}

function tailFile(file, lines) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const want = Math.min(size, Math.max(64 * 1024, lines * 400), 8 * 1024 * 1024);
    const buf = Buffer.alloc(want);
    fs.readSync(fd, buf, 0, want, size - want);
    const arr = buf.toString('utf8').split('\n');
    if (want < size) arr.shift(); // primera línea cortada
    return arr.filter((l) => l.trim()).slice(-lines);
  } finally { fs.closeSync(fd); }
}
function fileLogs(id, lines) {
  const src = id === 'bitcoind-debug' ? 'bitcoind' : 'monerod';
  let lastTs = 0;
  return tailFile(LOG_FILES[id].file, lines).map((raw) => {
    let ts = null; let msg = raw; let prio = null;
    let m = raw.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s(.*)$/); // debug.log
    if (m) { ts = Date.parse(m[1]); msg = m[2]; }
    m = raw.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d+)\t\[[^\]]*\]\t(\w+)\t\S+\t\S+\t(.*)$/); // bitmonero.log (UTC)
    if (m) { ts = Date.parse(`${m[1]}T${m[2]}Z`); msg = m[4]; prio = { ERROR: 3, WARNING: 4 }[m[3]] ?? 6; }
    if (ts === null || Number.isNaN(ts)) ts = lastTs; // líneas de continuación
    lastTs = ts;
    msg = clean(msg);
    return { ts, src, level: levelOf(prio, msg), msg };
  });
}

async function getLogs(src, lines) {
  if (src === 'all') {
    const [j, b] = await Promise.all([
      journalLogs(SERVICES.map(([u]) => u), lines),
      Promise.resolve().then(() => fileLogs('bitcoind-debug', lines)).catch(() => []),
    ]);
    return j.concat(b).sort((x, y) => x.ts - y.ts).slice(-lines);
  }
  if (LOG_FILES[src]) return fileLogs(src, lines);
  if (src.startsWith('eth-') && eth.instalado()) {
    return (await eth.logs(src.slice(4), lines)).flatMap((x) => clean(x.msg).split('\n').filter((t) => t.trim())
      .map((t) => ({ ts: x.ts, src: src.slice(4), level: levelOf(x.prio, t), msg: t })));
  }
  if (SERVICES.some(([u]) => u === src)) return journalLogs([src], lines);
  throw new Error('fuente desconocida');
}


// ---------- precios ----------
// Por defecto se piden por el SOCKS de tor-nodo (127.0.0.1:9050) para que las fuentes no vean tu IP. En
// Admin → Precios (PRECIOS_RED en nodo.conf) se puede elegir «internet» (directo) o «no» (no se piden), y qué
// fuentes se usan y en qué orden (PRECIOS_FUENTES, ver fuentes-precios.js). Se lee de nodo.conf en cada vuelta,
// así que los cambios valen sin reiniciar el panel.
// CoinGecko (API pública gratuita sin clave, con límite por IP; las salidas de Tor se comparten) da además
// las gráficas y las variaciones, así que se le piden pocas cosas:
//  - 1 petición en cada vuelta (cada PRECIOS_MINUTOS, 5 por defecto): /coins/markets en EUR (BTC y XMR). XMR/BTC se calcula como XMR/EUR ÷ BTC/EUR.
//  - 2 peticiones cada CHART_INTERVAL_MS: histórico de 7 días en EUR de BTC y de XMR (la gráfica XMR/BTC sale de dividirlos).
// Si CoinGecko responde con error (p. ej. 429 por límite), se espera cada vez más (hasta 30 min) antes de volver
// a pedirle; las demás fuentes se piden en cada vuelta igualmente.
const PRICE_INTERVAL_MS = () => admin.precioMinutos() * 60 * 1000;   // se lee de nodo.conf en cada vuelta
const CHART_INTERVAL_MS = 30 * 60 * 1000;
// Cada fuente puede tener sus propios minutos (PRECIOS_MINUTOS_FUENTE); si no, los generales
// Cada cuántos minutos se pide a una fuente: los suyos (PRECIOS_MINUTOS_FUENTE) o los generales, y estos como poco
// su mínimo (CoinGecko, 10)
const minutosDe = (id) => admin.precioMinutosFuente()[id] || Math.max(admin.precioMinutos(), (FP.POR_ID[id] || {}).minutosMinimo || 0);
const PRICE_FRESH_MS = (id) => Math.max(30 * 60 * 1000, 3 * minutosDe(id) * 60 * 1000);   // un precio más viejo no se usa como principal
let pedidaAt = {};   // última vez que se pidió a cada fuente (para respetar sus minutos)
const CG = 'https://api.coingecko.com/api/v3';
const PRICE_VIA = { tor: 'Tor (127.0.0.1:9050)', internet: 'internet' };
let prices = { updatedAt: null, error: null, red: 'tor', via: PRICE_VIA.tor };
let charts = { bitcoin: [], monero: [] }; let chartsAt = 0;
// Estado de cada fuente: { precios: {btc_eur…}, at, error, errorAt }
let fuentesEstado = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url, cuerpo = null) {   // con cuerpo: POST de JSON
  const red = admin.precioRed();
  const proxy = red === 'tor' ? ['--socks5-hostname', '127.0.0.1:9050'] : [];
  let out;
  try {
    out = await run('curl', ['-sS', '--fail', '-L', '--max-redirs', '3', '-b', '', '--max-time', '45', ...proxy,
      '-H', 'Accept: application/json', '-A', 'Mozilla/5.0',
      ...(cuerpo ? ['-X', 'POST', '-H', 'Content-Type: application/json', '--data-raw', JSON.stringify(cuerpo)] : []), url], 50000);
  } catch (e) {
    if (red === 'tor' && /\(7\)|\(97\)|port 9050/.test(e.message)) {
      throw new Error('Tor no responde en 127.0.0.1:9050 (¿tor-nodo parado?). Puedes pedirlos por internet en Admin → Precios.');
    }
    throw e;
  }
  try { return JSON.parse(out); } catch {
    // Suele ser una página de bloqueo (p. ej. de Cloudflare a las salidas de Tor): se enseña su principio
    if (/incapsula|_Incapsula_|cf-chl|challenge-platform|<iframe/i.test(out)) {
      throw new Error(`no deja pasar la petición: pide una comprobación anti-bots en el navegador${red === 'tor' ? ' (bloquea las salidas de Tor; desactívala o pide los precios por internet)' : ''}`);
    }
    const ini = out.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    throw new Error(`la respuesta no es JSON${ini ? `: «${ini}»` : ' (vacía)'}`);
  }
}
const cgGet = (pathq) => getJson(`${CG}${pathq}`);
// Monedas de CoinGecko y sus pares en EUR (los pares contra BTC se calculan dividiendo por BTC/EUR)
const CG_MONEDAS = { bitcoin: 'btc', monero: 'xmr', ethereum: 'eth' };
// Qué monedas hay que pedir a CoinGecko según los pares activos (BTC hace falta también para XMR/BTC y ETH/BTC)
function cgMonedas(q = admin.precioPares()) {
  const m = [];
  if (q.has('btc_eur') || q.has('xmr_btc') || q.has('eth_btc')) m.push('bitcoin');
  if (q.has('xmr_eur') || q.has('xmr_btc')) m.push('monero');
  if (q.has('eth_eur') || q.has('eth_btc')) m.push('ethereum');
  return m;
}
async function refreshCharts() {
  const out = {};
  for (const id of cgMonedas()) {
    const j = await cgGet(`/coins/${id}/market_chart?vs_currency=eur&days=7`);
    out[id] = (j.prices || []).filter((p) => Array.isArray(p) && isFinite(p[1]));
    await sleep(3000);
  }
  charts = out; chartsAt = Date.now();
}
// Divide dos series (XMR/EUR ÷ BTC/EUR) emparejando cada punto con el de hora más cercana.
function ratioSeries(num, den) {
  if (!num.length || !den.length) return [];
  let j = 0; const out = [];
  for (const [t, v] of num) {
    while (j + 1 < den.length && Math.abs(den[j + 1][0] - t) <= Math.abs(den[j][0] - t)) j++;
    if (Math.abs(den[j][0] - t) < 2 * 3600e3 && den[j][1]) out.push([t, v / den[j][1]]);
  }
  return out;
}
function pairFrom(m, series) {
  const r = {
    price: m.current_price, change24h: m.price_change_percentage_24h_in_currency ?? m.price_change_percentage_24h,
    change7d: m.price_change_percentage_7d_in_currency ?? null,
    high24h: m.high_24h, low24h: m.low_24h, marketCap: m.market_cap, volume: m.total_volume,
    ath: m.ath, athDate: m.ath_date, rank: m.market_cap_rank, lastUpdated: m.last_updated,
  };
  return withSeries(r, series);
}
function withSeries(r, series) {
  r.sparkline = series.map((p) => p[1]); r.sparkTimes = series.map((p) => p[0]);
  if (series.length > 1 && r.change7d == null) r.change7d = (r.price / series[0][1] - 1) * 100;
  return r;
}
async function refreshPrices() {
  const monedas = cgMonedas();
  if (Date.now() - chartsAt > CHART_INTERVAL_MS || monedas.some((m) => !charts[m])) {
    try { await refreshCharts(); } catch (e) { console.error(`Gráficas: ${e.message}`); }
    await sleep(3000);
  }
  const eur = await cgGet(`/coins/markets?vs_currency=eur&ids=${monedas.join(',')}&price_change_percentage=24h,7d`);
  const nuevos = {};
  for (const id of monedas) {
    const m = Array.isArray(eur) && eur.find((x) => x.id === id);
    if (!m) throw new Error('respuesta incompleta de CoinGecko');
    nuevos[`${CG_MONEDAS[id]}_eur`] = pairFrom(m, charts[id] || []);
  }
  // XMR/BTC y ETH/BTC: su precio en EUR ÷ BTC/EUR
  const rel = (a, c) => (a == null || c == null ? null : ((1 + a / 100) / (1 + c / 100) - 1) * 100);
  for (const id of ['monero', 'ethereum']) {
    const b = CG_MONEDAS[id];
    if (!nuevos[`${b}_eur`] || !nuevos.btc_eur) continue;
    const ser = ratioSeries(charts[id] || [], charts.bitcoin || []);
    const r = withSeries({
      price: nuevos[`${b}_eur`].price / nuevos.btc_eur.price,
      change24h: rel(nuevos[`${b}_eur`].change24h, nuevos.btc_eur.change24h),
      change7d: rel(nuevos[`${b}_eur`].change7d, nuevos.btc_eur.change7d),
      derived: true,
    }, ser);
    const day = ser.filter((p) => p[0] >= Date.now() - 24 * 3600e3).map((p) => p[1]).concat(r.price);
    r.high24h = Math.max(...day); r.low24h = Math.min(...day);
    nuevos[`${b}_btc`] = r;
  }
  const limpio = { ...prices };
  for (const p of ['btc_eur', 'xmr_eur', 'xmr_btc', 'eth_eur', 'eth_btc']) delete limpio[p];
  prices = { ...limpio, ...nuevos, updatedAt: Date.now(), chartsAt, error: null, errorAt: null };
}
let priceFails = 0, priceTimer = null, priceBusy = false, priceAgain = false, cgNextAt = 0;
async function priceLoop() {
  clearTimeout(priceTimer);
  if (priceBusy) { priceAgain = true; return; }   // ya hay una vuelta en marcha: se repite al acabar
  priceBusy = true;
  try { await priceRound(); } finally { priceBusy = false; }
  if (priceAgain) { priceAgain = false; priceLoop(); }
}
function fuenteOk(id, p) {
  fuentesEstado[id] = { ...fuentesEstado[id], precios: p, at: Date.now(), error: null, errorAt: null };
  HP.guardar(admin.precioDir(), id, p).catch(() => {});   // al historial (carpeta de precios)
}
function fuenteError(id, e) {
  fuentesEstado[id] = { ...fuentesEstado[id], error: `${e.message}`.slice(0, 200), errorAt: Date.now() };
  console.error(`Precios (${FP.POR_ID[id].nombre}): ${fuentesEstado[id].error}`);
}
async function priceRound() {
  const red = admin.precioRed();
  if (red === 'no') {
    // Desactivados: se olvidan los últimos y se mira cada minuto si se vuelven a activar
    prices = { updatedAt: null, error: null, red, via: null, disabled: true, nextAt: null };
    fuentesEstado = {}; pedidaAt = {};
    priceFails = 0; cgNextAt = 0;
    priceTimer = setTimeout(priceLoop, 60 * 1000);
    return;
  }
  if (prices.red !== red) { prices = { ...prices, red, via: PRICE_VIA[red], disabled: false, error: null }; fuentesEstado = {}; pedidaAt = {}; priceFails = 0; cgNextAt = 0; }
  const activas = admin.precioFuentes();
  const q = admin.precioPares();
  if (activas.includes('coingecko') && cgMonedas(q).length) {
    if (Date.now() >= cgNextAt) {
      try {
        await refreshPrices(); priceFails = 0;
        fuenteOk('coingecko', Object.fromEntries(['btc_eur', 'xmr_eur', 'xmr_btc', 'eth_eur', 'eth_btc'].filter((p) => prices[p]).map((p) => [p, prices[p].price])));
      } catch (e) {
        priceFails++;
        prices = { ...prices, error: `${e.message}`.slice(0, 200), errorAt: Date.now() };
        fuenteError('coingecko', e);
      }
      // sin fallos: cada 5 min; con fallos: 5, 10, 20, 30 min (respeta el límite de CoinGecko)
      const cgMs = minutosDe('coingecko') * 60 * 1000;
      cgNextAt = Date.now() + (priceFails ? Math.max(cgMs, Math.min(5 * 60 * 1000 * 2 ** (priceFails - 1), 30 * 60 * 1000)) : cgMs) - 5000;
    }
  } else if (prices.updatedAt || prices.error) {
    // CoinGecko desactivada (o sin pares que pedirle): se quitan sus datos (gráficas y variaciones)
    prices = { updatedAt: null, error: null, red, via: PRICE_VIA[red], disabled: false };
    charts = { bitcoin: [], monero: [] }; chartsAt = 0; priceFails = 0; cgNextAt = 0;
  }
  for (const id of activas) {
    const f = FP.POR_ID[id];
    if (!f || !f.pedir) continue;
    // Sin pares activos que dar, no se le pide nada (menos datos)
    if (!f.pares.some((p) => q.has(p))) { delete fuentesEstado[id]; continue; }
    // A cada una, cuando le toca según sus minutos (5 s de margen por lo que tarda la vuelta)
    if (pedidaAt[id] && Date.now() - pedidaAt[id] < minutosDe(id) * 60 * 1000 - 5000) continue;
    pedidaAt[id] = Date.now();
    try { fuenteOk(id, await f.pedir(getJson, q)); } catch (e) { fuenteError(id, e); }
  }
  // Las que se han desactivado dejan de salir
  for (const id of Object.keys(fuentesEstado)) if (!activas.includes(id)) delete fuentesEstado[id];
  // Historial previo: unas pocas descargas por vuelta (las que falten de las fuentes y pares activos)
  try { await descargarHistorial(10); } catch (e) { console.error(`Historial de precios: ${e.message}`); }
  // La próxima vuelta, cuando le toque a la primera fuente (como poco dentro de 15 s)
  // Las que no dan ningún par activo no cuentan: no se les pide nada y harían repetir la vuelta sin parar
  const toca = activas.filter((id) => { const f = FP.POR_ID[id]; return id === 'coingecko' ? cgMonedas(q).length : f && f.pedir && f.pares.some((p) => q.has(p)); })
    .map((id) => (id === 'coingecko' ? cgNextAt + 5000 : (pedidaAt[id] || 0) + minutosDe(id) * 60 * 1000));
  const espera = Math.max(15 * 1000, Math.min(PRICE_INTERVAL_MS(), ...toca.map((x) => x - Date.now())));
  prices.nextAt = Date.now() + espera;
  priceTimer = setTimeout(priceLoop, espera);
}
// Historial previo de cada fuente y par activos (una sola vez; ver historial en fuentes-precios.js). Si falla,
// se reintenta más tarde (1 h, 2 h… hasta 6 h; si la fuente limita las peticiones, 429, a los 15 min). Va dentro
// de la vuelta de precios, así que no se cruza con ella. De CoinGecko, una sola por vuelta (su límite es bajo y ya
// se le piden los precios y las gráficas), y ninguna mientras sus precios estén fallando.
const descargas = { pendientes: [], errores: {} };   // estado para /api/precios.json
const reintentos = {};
async function descargarHistorial(max) {
  const dir = admin.precioDir(), q = admin.precioPares();
  const pendientes = [];
  for (const id of admin.precioFuentes()) {
    const f = FP.POR_ID[id];
    if (!f || !f.historial) continue;
    for (const par of f.pares) if (q.has(par) && !(await HP.descargado(dir, id, par))) pendientes.push([f, par]);
  }
  descargas.pendientes = pendientes.map(([f, par]) => `${f.id}/${par}`);
  let hechas = 0, cg = 0;
  for (const [f, par] of pendientes) {
    const k = `${f.id}/${par}`;
    if (hechas >= max) break;
    if (reintentos[k] && Date.now() < reintentos[k].at) continue;
    if (f.id === 'coingecko' && (cg >= 1 || priceFails)) continue;
    if (f.id === 'coingecko') cg++;
    hechas++;
    try {
      const pts = await f.historial(getJson, par);
      const n = await HP.mezclar(dir, f.id, par, pts || []);   // null: esa fuente no tiene historial de ese par
      console.log(`Historial de precios: ${f.nombre} ${FP.NOMBRE_PAR[par]}: ${n} precios descargados`);
      delete reintentos[k]; delete descargas.errores[k];
      descargas.pendientes = descargas.pendientes.filter((x) => x !== k);
    } catch (e) {
      const n = ((reintentos[k] || {}).n || 0) + 1;
      const limite = /\b429\b/.test(e.message);   // demasiadas peticiones: no es un fallo, se reintenta pronto
      reintentos[k] = { n, at: Date.now() + (limite ? 15 * 60e3 : Math.min(n, 6) * 3600e3) };
      descargas.errores[k] = limite ? 'límite de peticiones (429): se reintenta en 15 min' : `${e.message}`.slice(0, 200);
      console.error(`Historial de precios (${f.nombre} ${FP.NOMBRE_PAR[par]}): ${descargas.errores[k]}`);
    }
    await sleep(3000);
  }
}
// Precio principal de cada par: el de la primera fuente activa (por prioridad) que lo tenga reciente
function preciosPrincipales() {
  const out = {};
  const q = admin.precioPares();
  for (const par of FP.PARES.filter((p) => q.has(p))) {
    for (const id of admin.precioFuentes()) {
      if ((FP.POR_ID[id] || {}).swap) continue;   // los swaps (Wagyu, ChangeNOW) dan cotizaciones de cambio, no el precio
      const e = fuentesEstado[id];
      const v = e && e.precios && e.precios[par];
      if (v && Date.now() - e.at < PRICE_FRESH_MS(id)) { out[par] = { precio: v, fuente: id, at: e.at }; break; }
    }
  }
  // XMR/BTC y ETH/BTC: si ninguna lo da directo, se calculan con los precios en euros (si el par está activo)
  for (const b of ['xmr', 'eth']) {
    const k = `${b}_btc`, e = out[`${b}_eur`];
    if (q.has(k) && !out[k] && e && out.btc_eur) {
      out[k] = { precio: e.precio / out.btc_eur.precio, fuente: `${e.fuente}+${out.btc_eur.fuente}`, at: Math.min(e.at, out.btc_eur.at), calculado: true };
    }
  }
  return out;
}
// Lo que lee la página Precios: los datos de CoinGecko (gráficas, variaciones) con el precio de la fuente principal
function preciosVista() {
  const pr = preciosPrincipales();
  const v = { ...prices, intervalMs: PRICE_INTERVAL_MS(), now: Date.now() };
  const nombre = (f) => String(f).split('+').map((x) => (FP.POR_ID[x] || {}).nombre || x).join(' + ');
  for (const par of ['btc_eur', 'xmr_eur', 'xmr_btc', 'eth_eur', 'eth_btc', 'xbt_eur', 'xbt_btc']) {
    if (!pr[par]) { delete v[par]; continue; }   // par desactivado o sin precio
    if (v[par]) {
      if (pr[par].fuente !== 'coingecko') {
        v[par] = { ...v[par], price: pr[par].precio, fuente: nombre(pr[par].fuente), ...(par === 'xmr_btc' ? { derived: !!pr[par].calculado } : {}) };
      }
    } else v[par] = { price: pr[par].precio, fuente: nombre(pr[par].fuente), sparkline: [], sparkTimes: [], derived: par === 'xmr_btc' && pr[par].calculado };
  }
  if (!v.updatedAt) {
    const ats = Object.values(pr).map((x) => x.at);
    if (ats.length) v.updatedAt = Math.max(...ats);
  }
  v.fuentes = [...new Set(Object.values(pr).flatMap((x) => String(x.fuente).split('+')))].map((x) => FP.POR_ID[x].nombre);
  // Si CoinGecko falla pero hay precio de otra fuente, solo faltan las gráficas: se avisa aparte
  if (v.error && pr.btc_eur && pr.btc_eur.fuente !== 'coingecko') { v.errorGraficas = v.error; v.error = null; }
  // Error general solo si no hay precios de ninguna fuente
  if (!v.error && !Object.keys(pr).length) {
    const errs = Object.entries(fuentesEstado).filter(([, e]) => e.error).map(([id, e]) => `${FP.POR_ID[id].nombre}: ${e.error}`);
    if (errs.length) v.error = errs.join(' · ').slice(0, 400);
  }
  return v;
}
// /api/precios.json: todos los precios de todas las fuentes (en inglés, /api/prices.json: ver pricesEn)
async function preciosJson() {
  const red = admin.precioRed();
  const activas = admin.precioFuentes();
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const pr = preciosPrincipales();
  const ahora = Date.now();
  const fresco = (id) => { const e = fuentesEstado[id]; return e && e.precios && ahora - e.at < PRICE_FRESH_MS(id) ? e : null; };
  const pct = (a, b) => (a && b ? Math.round((a / b - 1) * 1e4) / 100 : null);   // % con 2 decimales
  const monedas = (par) => { const [b, c] = par.split('_'); return { base: b.toUpperCase(), cotiza: c.toUpperCase() }; };
  // Precio más alto y más bajo de cada par entre los exchanges activos con precio reciente (sin los swaps)
  const comparar = (par) => {
    const xs = activas.filter((id) => !(FP.POR_ID[id] || {}).swap).map((id) => [id, (fresco(id) || { precios: {} }).precios[par]]).filter(([, v]) => v);
    if (!xs.length) return null;
    const max = xs.reduce((a, b) => (b[1] > a[1] ? b : a)), min = xs.reduce((a, b) => (b[1] < a[1] ? b : a));
    return { fuentes: xs.length, max: { precio: max[1], fuente: max[0] }, min: { precio: min[1], fuente: min[0] }, diferencia_pct: pct(max[1], min[1]) };
  };
  const mercadoXmrBtc = pr.xmr_btc && pr.xmr_btc.precio;
  return {
    generado: new Date().toISOString(),
    esquema: 2,                    // sube si cambia o desaparece algún campo (los nuevos se añaden sin subirlo)
    // Otras direcciones de la API de precios
    api: {
      historial: '/api/precios/historial?fuente=<id>&par=<par>&rango=24h|7d|30d|1a|todo',
      extremos: '/api/precios/extremos?rango=24h|7d|30d|1a',
    },
    conexion: red,                 // tor | internet | no
    cada_segundos: PRICE_INTERVAL_MS() / 1000,
    proxima: red === 'no' || !prices.nextAt ? null : iso(prices.nextAt),
    // Precio de cada par según la prioridad de Admin → Precios
    precios: Object.fromEntries(Object.entries(pr).map(([par, x]) => [par, {
      precio: x.precio, fuente: x.fuente, actualizado: iso(x.at), ...(x.calculado ? { calculado: true } : {}),
      ...monedas(par), edad_segundos: Math.round((ahora - x.at) / 1000),
      entre_exchanges: comparar(par),
    }])),
    // Swaps (Wagyu, ChangeNOW): cotización de cambio con su comisión, distinta en cada sentido; no cuentan para
    // «precios». vender_xmr: BTC que da por 1 XMR; comprar_xmr: XMR que da por 1 BTC (y lo que sale cada XMR)
    swaps: FP.FUENTES.filter((f) => f.swap && activas.includes(f.id)).map((f) => {
      const e = fuentesEstado[f.id] || {}, p = e.precios || {};
      const vende = p.xmr_btc || null, compra = p.btc_xmr || null, pagas = compra ? 1 / compra : null;
      return {
        id: f.id, nombre: f.nombre,
        vender_xmr: vende ? { btc_por_1_xmr: vende, vs_mercado_pct: pct(vende, mercadoXmrBtc) } : null,
        comprar_xmr: compra ? { xmr_por_1_btc: compra, btc_por_xmr: pagas, vs_mercado_pct: pct(mercadoXmrBtc, pagas) } : null,
        diferencia_compra_venta_pct: pct(pagas, vende),
        actualizado: iso(e.at), error: e.error || null, error_hora: iso(e.errorAt),
        reciente: !!(e.precios && e.at && ahora - e.at < PRICE_FRESH_MS(f.id)),   // su última cotización buena aún vale
      };
    }),
    // Todos los pares que conoce el panel y si están activos (Admin → Precios)
    pares: FP.PARES.map((p) => ({ id: p, nombre: FP.NOMBRE_PAR[p], ...monedas(p), activo: admin.precioPares().has(p) })),
    fuentes: FP.FUENTES.map((f) => {
      const e = fuentesEstado[f.id] || {};
      const prioridad = activas.indexOf(f.id);
      return {
        id: f.id, nombre: f.nombre, web: f.web, pares: f.pares, nota: f.nota || null,
        // swap: en precios, xmr_btc = BTC que da por 1 XMR y btc_xmr = XMR que da por 1 BTC
        ...(f.swap ? { swap: true } : {}),
        activa: prioridad >= 0, prioridad: prioridad >= 0 ? prioridad + 1 : null,
        cada_minutos: minutosDe(f.id), minutos_propios: admin.precioMinutosFuente()[f.id] != null,
        precios: e.precios || {}, actualizado: iso(e.at), error: e.error || null, error_hora: iso(e.errorAt),
        // reciente: su último precio bueno aún vale (aunque la última petición haya fallado)
        reciente: !!(e.precios && e.at && ahora - e.at < PRICE_FRESH_MS(f.id)), minutos_minimo: f.minutosMinimo || null,
      };
    }),
    // Qué hay en el historial (por fuente, los pares con precios guardados); se lee en /api/precios/historial
    historial: { guardados: await HP.guardados(admin.precioDir()), error: (HP.ultimoError() || {}).mensaje || null,
      // descargas del historial previo que faltan («fuente/par») y las que han fallado (se reintentan)
      descargas_pendientes: descargas.pendientes, errores_descarga: descargas.errores },
  };
}
// /api/precios/historial?fuente=kraken&par=btc_eur&rango=7d: precios guardados. Sin fuente, todas las que
// tengan ese par; sin par, todos los pares de esa fuente. rango: 24h, 7d, 30d, 1a o todo
const RANGOS = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5, '1a': 365 * 864e5, todo: Infinity };
async function preciosHistorial(q) {
  const dir = admin.precioDir();
  const rango = RANGOS[q.get('rango')] ? q.get('rango') : '7d';
  const hasta = Date.now(), desde = rango === 'todo' ? 0 : hasta - RANGOS[rango];
  const fuente = q.get('fuente') || '', par = q.get('par') || '';
  if (!fuente && !par) throw new Error('falta fuente o par');
  const g = await HP.guardados(dir);
  const series = [];
  for (const [f, pares] of Object.entries(g)) {
    if (fuente && f !== fuente) continue;
    for (const p of pares) {
      if (par && p !== par) continue;
      const puntos = await HP.leer(dir, f, p, desde, hasta, 500);
      if (puntos.length) series.push({ fuente: f, nombre: (FP.POR_ID[f] || {}).nombre || f, par: p, puntos });
    }
  }
  return { rango, desde: desde ? new Date(desde).toISOString() : null, hasta: new Date(hasta).toISOString(), series };
}
// /api/precios/extremos?rango=7d: el precio más alto y el más bajo guardados de cada fuente y par en ese rango
// (24h, 7d, 30d o 1a), con su hora: { rango, desde, hasta, extremos: { par: [{ fuente, nombre, max: [t, v], min: [t, v] }] } }
const extremosCache = new Map();   // rango → { at, j }
async function preciosExtremos(q) {
  const rango = ['24h', '7d', '30d', '1a'].includes(q.get('rango')) ? q.get('rango') : '7d';
  const c = extremosCache.get(rango);
  if (c && Date.now() - c.at < 60 * 1000) return c.j;
  const dir = admin.precioDir();
  const hasta = Date.now(), desde = hasta - RANGOS[rango];
  const out = {};
  for (const [f, pares] of Object.entries(await HP.guardados(dir))) {
    for (const p of pares) {
      const e = await HP.extremos(dir, f, p, desde, hasta);
      if (e) (out[p] = out[p] || []).push({ fuente: f, nombre: (FP.POR_ID[f] || {}).nombre || f, max: e.max, min: e.min });
    }
  }
  const j = { rango, desde: new Date(desde).toISOString(), hasta: new Date(hasta).toISOString(), extremos: out };
  extremosCache.set(rango, { at: Date.now(), j });
  return j;
}
// ---- La misma API con los nombres en inglés (/api/prices.json, /api/prices/history, /api/prices/extremes) ----
// Se traduce lo que dan preciosJson, preciosHistorial y preciosExtremos. «schema» es la versión de este formato:
// sube solo si se quita, renombra o cambia de significado un campo (los nuevos se añaden sin subirlo).
const RANGO_EN = { '1y': '1a', all: 'todo' }, RANGE_EN = { '1a': '1y', todo: 'all' };
function qEn(q) {   // source, pair, range → fuente, par, rango
  const o = new URLSearchParams();
  if (q.get('source')) o.set('fuente', q.get('source'));
  if (q.get('pair')) o.set('par', q.get('pair'));
  if (q.get('range')) o.set('rango', RANGO_EN[q.get('range')] || q.get('range'));
  return o;
}
const isoEn = (x) => x || null;
const extremoEn = (m) => (m ? { price: m.precio, source: m.fuente } : null);
// Sin errores: si una petición falla, se sigue dando el último precio
// bueno con la hora en que se obtuvo (updated), aunque ya sea viejo. Los errores solo se ven en el panel (Admin → Precios).
// Un par activo sin precio reciente de ninguna fuente lleva el último que dio cualquier exchange activo (el más nuevo).
function ultimoPrecio(par) {
  let mejor = null;
  for (const id of admin.precioFuentes()) {
    const e = fuentesEstado[id], v = e && e.precios && e.precios[par];
    if ((FP.POR_ID[id] || {}).swap || !v || !e.at) continue;
    if (!mejor || e.at > mejor.at) mejor = { v, id, at: e.at };
  }
  if (!mejor) return null;
  const [b, c] = par.split('_');
  return { price: mejor.v, source: mejor.id, updated: new Date(mejor.at).toISOString(), age_seconds: Math.round((Date.now() - mejor.at) / 1000),
    base: b.toUpperCase(), quote: c.toUpperCase(), across_exchanges: null };
}
function pricesEn(j) {
  return {
    generated: j.generado,
    schema: 1,
    api: {
      history: '/api/prices/history?source=<id>&pair=<pair>&range=24h|7d|30d|1y|all',
      extremes: '/api/prices/extremes?range=24h|7d|30d|1y',
    },
    connection: j.conexion === 'no' ? 'off' : j.conexion,     // tor | internet | off
    interval_seconds: j.cada_segundos,
    next_update: isoEn(j.proxima),
    prices: Object.fromEntries(Object.entries(j.precios).map(([par, x]) => [par, {
      price: x.precio, source: x.fuente, updated: x.actualizado, age_seconds: x.edad_segundos,
      base: x.base, quote: x.cotiza, ...(x.calculado ? { computed: true } : {}),
      across_exchanges: x.entre_exchanges ? {
        sources: x.entre_exchanges.fuentes, max: extremoEn(x.entre_exchanges.max), min: extremoEn(x.entre_exchanges.min),
        spread_pct: x.entre_exchanges.diferencia_pct,
      } : null,
    }]).concat(FP.PARES.filter((par) => admin.precioPares().has(par) && !j.precios[par]).map((par) => [par, ultimoPrecio(par)]).filter(([, x]) => x))),
    swaps: j.swaps.map((w) => ({
      id: w.id, name: w.nombre,
      sell_xmr: w.vender_xmr ? { btc_per_xmr: w.vender_xmr.btc_por_1_xmr, vs_market_pct: w.vender_xmr.vs_mercado_pct } : null,
      buy_xmr: w.comprar_xmr ? { xmr_per_btc: w.comprar_xmr.xmr_por_1_btc, btc_cost_per_xmr: w.comprar_xmr.btc_por_xmr,
        vs_market_pct: w.comprar_xmr.vs_mercado_pct } : null,
      buy_sell_spread_pct: w.diferencia_compra_venta_pct,
      updated: w.actualizado,
    })),
    pairs: j.pares.map((p) => ({ id: p.id, name: p.nombre, base: p.base, quote: p.cotiza, active: p.activo })),
    sources: j.fuentes.map((f) => ({
      id: f.id, name: f.nombre, website: f.web, pairs: f.pares, note: f.nota, ...(f.swap ? { swap: true } : {}),
      active: f.activa, priority: f.prioridad, interval_minutes: f.cada_minutos, custom_interval: f.minutos_propios,
      prices: f.precios, updated: f.actualizado,
    })),
    history: { saved: j.historial.guardados, pending_downloads: j.historial.descargas_pendientes },
  };
}
function historyEn(j) {
  return { range: RANGE_EN[j.rango] || j.rango, from: j.desde, to: j.hasta,
    series: j.series.map((x) => ({ source: x.fuente, name: x.nombre, pair: x.par, points: x.puntos })) };
}
function extremesEn(j) {
  return { range: RANGE_EN[j.rango] || j.rango, from: j.desde, to: j.hasta,
    extremes: Object.fromEntries(Object.entries(j.extremos).map(([par, xs]) => [par,
      xs.map((x) => ({ source: x.fuente, name: x.nombre, max: x.max, min: x.min }))])) };
}
// Herramientas → Alertas de precios (avisa por SimpleX): el precio principal de cada par y los swaps, solo recientes
require('./alertas-precios').iniciar({
  aviso: require('./avisos').avisar,
  precios: () => {
    const activas = admin.precioFuentes(), swaps = {}, nombres = {};
    for (const f of FP.FUENTES) {
      nombres[f.id] = f.nombre;
      const e = fuentesEstado[f.id];
      if (f.swap && activas.includes(f.id) && e && e.precios && Date.now() - e.at < PRICE_FRESH_MS(f.id)) {
        swaps[f.id] = { xmr_btc: e.precios.xmr_btc || null, btc_xmr: e.precios.btc_xmr || null };
      }
    }
    return { pares: preciosPrincipales(), swaps, nombres };
  },
});
// Al cambiar la conexión o las fuentes en Admin → Precios, se piden enseguida
admin.alCambiarPrecios(() => { chartsAt = 0; cgNextAt = 0; pedidaAt = {}; priceLoop(); });
priceLoop();

// Bitcoin Knots: el nodo, su electrs y su mempool
// ¿Cadena de Monero podada? Lo dice el bitmonero.conf que escribe install.sh
function moneroPruned() {
  const c = readText(path.join(MONERO_DIR, 'bitmonero.conf'));
  return c == null ? null : /^\s*prune-blockchain\s*=\s*1/m.test(c);
}

async function knots() {
  const [node, e, m] = await Promise.all([safe(() => bitcoin(knotsRpc)), KNOTS_WEB ? safe(() => electrs(50011)) : null, KNOTS_WEB ? safe(() => mempoolApi(8998)) : null]);
  return { ...node, syncMode: KNOTS_SYNC, electrs: e, mempool: m };
}

// ---------- ¿sale por Nym? (icono de la cabecera) ----------
// Cada 10 min, nodo-red-test nym: IP directa y si es de un nodo de salida de Nym (reutiliza los datos 6 h si la IP
// no cambia). Contacta ipleak.net y, si hace falta, la API de Nym y el directorio de NymVPN.
const RED_NYM = path.join(HOME, '.cache', 'nodo-cripto', 'red-nym.json');
const RED_TEST = path.join(HOME, '.local', 'bin', 'nodo-red-test');
let nymInfo = null;
const datosNym = (n = {}) => ({ nombre: n.nombre || null, ciudad: n.ciudad || null, codigo: n.codigo || null, id: n.id ?? null,
  host: n.host || null, red: n.red || null, rendimiento: n.rendimiento ?? null });
function leerNym() {
  try {
    const j = JSON.parse(fs.readFileSync(RED_NYM, 'utf8'));
    const n = (j.nym && j.nym.nodo) || {};
    // El LXC de Ethereum (si está): su IP la da su agente y aquí se ve si sale por Nym
    const ei = eth.ipSalida();
    const eo = ei && ei.ip ? (j.otras || []).find((x) => x.ip === ei.ip) : null;
    const ethNym = !eth.instalado() ? null : !ei ? { pendiente: true } : ei.error ? { error: ei.error }
      : !eo ? { ip: ei.ip, proveedor: ei.proveedor || null, pendiente: true }   // su IP aún no se ha comprobado contra Nym
      : { ip: ei.ip, proveedor: ei.proveedor || null, usa: !!(eo && eo.usa), comprobado: eo ? j.hecho : null, ...datosNym(eo && eo.nodo) };
    nymInfo = { usa: !!(j.nym && j.nym.usa), error: (j.nym && j.nym.error) || null, comprobado: j.hecho, ip: (j.directa || {}).ip || null,
      proveedor: (j.directa || {}).proveedor || null, nombre: n.nombre || null, ciudad: n.ciudad || null, codigo: n.codigo || null,
      id: n.id ?? null, host: n.host || null, red: n.red || null, rendimiento: n.rendimiento ?? null, eth: ethNym };
  } catch { nymInfo = null; }
}
function comprobarNym() {
  if (!fs.existsSync(RED_TEST)) return;
  const ei = eth.ipSalida();
  execFile(RED_TEST, ['nym', ...(ei && ei.ip ? [ei.ip] : [])], { timeout: 180000 }, () => leerNym());
}
leerNym();
setTimeout(comprobarNym, 20000);
setInterval(comprobarNym, 10 * 60 * 1000);
// Si la IP de Ethereum llega (o cambia) entre dos comprobaciones, se comprueba en ese momento
let ipEthVista = null;
setInterval(() => { const ei = eth.ipSalida(); const ip = ei && ei.ip; if (ip && ip !== ipEthVista) { ipEthVista = ip; comprobarNym(); } }, 60 * 1000);

// ---------- nodos conectados de Ethereum ----------
// El agente del LXC da los pares de Reth (ejecución, admin_peers por su IPC) y de Nimbus (consenso, API REST);
// aquí se juntan en una lista como la de Bitcoin, con el país de la base GeoIP local.
function ethConPares(e) {
  const pa = e && e.estado && e.estado.pares;
  if (!pa) return e;
  const red = (host) => (host.includes(':') ? 'ipv6' : 'ipv4');
  const list = [], errores = {};
  for (const [capa, l] of [['reth', pa.reth], ['nimbus', pa.nimbus]]) {
    if (!Array.isArray(l)) { if (l && l.error) errores[capa] = l.error; continue; }
    for (const p of l) {
      const host = p.addr ? splitAddr(p.addr).host : null;
      const network = p.net || (host ? red(host) : null);
      list.push({ capa, addr: p.addr || null, network, inbound: !!p.inbound, client: p.client || null, eth: p.eth ?? null,
        country: host && (network === 'ipv4' || network === 'ipv6') ? country(host) : null });
    }
  }
  const { pares, ...estado } = e.estado;
  return { ...e, estado, list, listErrores: errores };
}

// ---------- caché ----------
let snapshot = { updatedAt: null };
let busy = false;
// Knots va en su propio ciclo, para que una respuesta lenta no retrase el resto de la página. Si un día no
// contesta a tiempo, se siguen enseñando sus últimos datos buenos (hasta 5 min) con el aviso en «lento».
let knotsUltimo = null, knotsBueno = null, knotsOcupado = false;
async function refreshKnots() {
  if (knotsOcupado) return;
  knotsOcupado = true;
  try {
    const k = await safe(knots);
    if (k && !k.error) { knotsBueno = { datos: k, ts: Date.now() }; knotsUltimo = k; }
    else if (knotsBueno && Date.now() - knotsBueno.ts < 5 * 60 * 1000) knotsUltimo = { ...knotsBueno.datos, lento: k.error };
    else knotsUltimo = k;
  } finally { knotsOcupado = false; }
}
if (KNOTS_ON) { refreshKnots(); setInterval(refreshKnots, INTERVAL_MS); }

async function refresh() {
  if (busy) return;
  busy = true;
  try {
    const [svc, b, e, m, x, i, k] = await Promise.all([safe(services), BTC_ON ? safe(bitcoin) : null, ELECTRS_ON ? safe(electrs) : null, MEMPOOL_ON ? safe(mempoolApi) : null, MONERO_ON ? safe(monero) : null, I2P_ON ? safe(i2p) : null, KNOTS_ON ? knotsUltimo : null]);
    snapshot = { updatedAt: Date.now(), services: svc, bitcoin: b, electrs: e, mempool: m, monero: x, i2p: i, knots: k, tor: tor(), system: system(), cert: certInfo() };
    revisarParados();
  } finally { busy = false; }
}
refresh();
setInterval(refresh, INTERVAL_MS);

// Servicios parados a propósito (Admin → Servicios) y cadenas apagadas en la web de los exploradores
const parados = require('./parados');
let webOff = { btc: false, knots: false, xmr: false, eth: false };
function revisarParados() {
  const estados = {};
  for (const s of Array.isArray(snapshot.services) ? snapshot.services : []) estados[s.id] = s.active;
  // Si el LXC no contesta, su último estado es viejo: no sirve para quitar marcas
  const e = eth.snapshot(), es = e && e.fase === 'instalado' && !e.error && e.estado && e.estado.services;
  if (es) for (const id of ['reth', 'nimbus']) if (es[id] && es[id].active) estados[id] = es[id].active;
  try {
    parados.revisar(estados);
    webOff = parados.web(estados);
    if (snapshot.system && snapshot.system.explorers) {
      const x = snapshot.system.explorers;
      snapshot.system.explorers = { btc: x.btc && !webOff.btc, knots: x.knots && !webOff.knots, xmr: x.xmr && !webOff.xmr };
    }
  } catch { /* sin disco: sigue como estaba */ }
}

// ---------- registro de sincronización (Admin → terminal → pestaña «Sincronización») ----------
// Cada vez que cambia la altura de una cadena (o de un índice) se apunta una línea: hora, cadena y bloque. Se
// miran los datos del estado cada 5 s; durante la sincronización salen varios bloques de golpe (+N). Solo son
// alturas, lo mismo que ya da /api/status. Las últimas 500 líneas, en memoria.
const SINCRO_MAX = 500;
const sincroLineas = [];
const SINCRO_ARRANQUE = Date.now();
let sincroSeq = 0;
const sincroVisto = {};
let electrsKnotsIdx = {};   // altura del índice del electrs de Knots mientras indexa (de su registro)
function sincroApuntar(cadena, altura) {
  if (!Number.isFinite(altura) || altura < 0) return;
  const antes = sincroVisto[cadena];
  sincroVisto[cadena] = altura;
  if (antes === altura) return;   // la primera vez se apunta también (mas: null), como punto de partida
  sincroLineas.push({ n: ++sincroSeq, ts: Date.now(), cadena, bloque: altura, mas: antes === undefined ? null : altura - antes });
  if (sincroLineas.length > SINCRO_MAX) sincroLineas.splice(0, sincroLineas.length - SINCRO_MAX);
}
// El electrs de Knots no contesta por Electrum hasta acabar el índice: mientras, se lee su registro
// («Tx indexing is up to height=…», «History indexing is up to height=…»)
function leerElectrsKnots() {
  if (!KNOTS_WEB) return;
  execFile('journalctl', ['--user', '-u', 'electrs-knots', '-o', 'cat', '-n', '60', '--no-pager'], { timeout: 8000 }, (err, out) => {
    if (err || !out) return;
    const r = {};
    for (const m of String(out).matchAll(/(Tx|History) indexing is up to height=(\d+)/g)) r[m[1]] = +m[2];
    electrsKnotsIdx = r;
  });
}
function sincroVuelta() {
  const s = snapshot || {};
  if (s.bitcoin && !s.bitcoin.error) sincroApuntar('Bitcoin Core', s.bitcoin.blocks);
  if (s.electrs && !s.electrs.error) sincroApuntar('electrs', s.electrs.height);
  const k = KNOTS_ON ? knotsUltimo : null;
  if (k && !k.error) sincroApuntar('Bitcoin Knots', k.blocks);
  if (k && k.electrs && !k.electrs.error && Number.isFinite(k.electrs.height)) sincroApuntar('electrs Knots', k.electrs.height);
  else {
    if (electrsKnotsIdx.Tx !== undefined) sincroApuntar('electrs Knots (tx)', electrsKnotsIdx.Tx);
    if (electrsKnotsIdx.History !== undefined) sincroApuntar('electrs Knots (historial)', electrsKnotsIdx.History);
  }
  if (s.monero && !s.monero.error && Number.isFinite(s.monero.height)) sincroApuntar('Monero', s.monero.height - 1);
  const e = eth.snapshot();
  const reth = e && e.estado && e.estado.reth;
  if (reth && Number.isFinite(reth.block)) sincroApuntar('Ethereum', reth.block);
  leerElectrsKnots();
}
setInterval(sincroVuelta, 5000);

// Avisos por SimpleX (informes y alertas): leen el mismo estado que la página
require('./avisos').iniciar(() => ({ ...snapshot, ethereum: eth.snapshot(), nym: nymInfo }));
// Herramientas → Vigilar direcciones (avisa por SimpleX)
require('./vigilancia').iniciar({ aviso: require('./avisos').avisar, ipEth: () => { const s = eth.snapshot(); return s && s.fase === 'instalado' ? s.ip : null; } });
require('./analizador').iniciar({ ipEth: () => { const s = eth.snapshot(); return s && s.fase === 'instalado' ? s.ip : null; } });

// ---------- nodos.json: dónde está cada nodo, para la multicartera (app aparte, en otro LXC) ----------
// Solo direcciones, puertos, si cada nodo está activo y al día, y la huella del certificado: sin contraseñas.
// Se sirve en /api/nodos.json solo a CARTERA_IPS (IPs o redes CIDR IPv4, separadas por comas) y a 127.0.0.1.
// También se deja una copia en ~/.config/nodo-cripto/nodos.json (por si se monta en el LXC de la cartera).
const LAN_IP = process.env.LAN_IP || '';
const NODOS_JSON = path.join(HOME, '.config', 'nodo-cripto', 'nodos.json');
const ip4n = (ip) => {
  const m = String(ip || '').replace(/^::ffff:/, '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m || m.slice(1).some((x) => +x > 255)) return null;
  return ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0;
};
function redes(lista) {
  return String(lista || '').split(',').map((x) => x.trim()).filter(Boolean).map((e) => {
    const [ip, bits = '32'] = e.split('/'); const n = ip4n(ip), b = +bits;
    if (n === null || !/^\d{1,2}$/.test(bits) || b > 32) { console.error(`entrada no válida en la lista de IPs: "${e}"`); return null; }
    const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
    return { net: (n & mask) >>> 0, mask };
  }).filter(Boolean);
}
const enRedes = (nets, ip) => { const n = ip4n(ip); return n !== null && nets.some((a) => ((n & a.mask) >>> 0) === a.net); };
const CARTERA_NETS = redes(process.env.CARTERA_IPS);
const MONERO_LIBRE_NETS = redes(ALLOW_IPS);   // las mismas redes que monero-rpc-auth deja entrar sin contraseña
const hayServicio = (u) => SERVICES.some(([x]) => x === u);
const sinError = (x) => (x && !x.error ? x : null);
const btcAlDia = (b) => (b ? !b.ibd && b.headers > 0 && b.blocks === b.headers : null);

// ipCliente: para decir si Monero le pedirá contraseña (null = la copia en disco, que no sabe quién la lee)
// Enlaces a los exploradores de la web del nodo, para abrir una transacción, dirección o bloque desde la cartera.
// Plantillas con {txid}, {direccion} y {bloque} (altura o hash). Por https (certificado autofirmado: tls.sha256) y
// por http. null si ese explorador no está en marcha (o no tiene esa página: Monero no busca direcciones).
const OTTERSCAN_DIST = path.join(HOME, 'otterscan', 'dist', 'index.html');
function explorador(baseHttps, baseHttp, { direccion = true } = {}) {
  const urls = (b) => ({ web: b, tx: `${b}tx/{txid}`, direccion: direccion ? `${b}address/{direccion}` : null, bloque: `${b}block/{bloque}` });
  return { https: urls(baseHttps), http: urls(baseHttp) };
}

function nodosJson(ipCliente = null) {
  const s = snapshot, cert = s.cert || null;
  const b = sinError(s.bitcoin), k = sinError(s.knots), x = sinError(s.monero);
  const e = eth.snapshot(), est = e && e.estado, reth = est && sinError(est.reth), nimbus = est && sinError(est.nimbus);
  const electrum = (tcp, ssl) => ({ host: LAN_IP, puerto_tcp: hayServicio(tcp[0]) ? tcp[1] : null, puerto_ssl: hayServicio(ssl[0]) ? ssl[1] : null });
  return {
    version: 1,
    generado: new Date().toISOString(),
    actualizado: s.updatedAt ? new Date(s.updatedAt).toISOString() : null,
    nodo: { nombre: NODE_NAME || os.hostname(), ip: LAN_IP, panel: `http://${LAN_IP}:${PORT}` },
    // Certificado autofirmado de electrs SSL, la web de mempool (443/8443) y el explorador de Monero: fijar esta huella
    tls: cert ? { sha256: cert.sha256, caduca: cert.validTo } : null,
    bitcoin: {
      activo: BTC_ON, red: 'mainnet', sincronizado: BTC_ON ? btcAlDia(b) : null, bloques: b ? b.blocks : null,
      electrum: ELECTRS_ON ? electrum(['electrs', 50001], ['electrs-ssl', 50002]) : null,
      mempool: MEMPOOL_ON ? { api: `https://${LAN_IP}/api/v1/`, api_http: `http://${LAN_IP}/api/v1/` } : null,
      explorador: BTC_ON && MEMPOOL_ON && hayServicio('mempool-frontend') && !webOff.btc ? explorador(`https://${LAN_IP}/btc/`, `http://${LAN_IP}/btc/`) : null,
    },
    knots: {
      activo: KNOTS_ON, red: 'mainnet', sincronizado: KNOTS_ON ? btcAlDia(k) : null, bloques: k ? k.blocks : null,
      electrum: KNOTS_ON && KNOTS_WEB ? electrum(['electrs-knots', 50011], ['electrs-knots-ssl', 50012]) : null,
      mempool: KNOTS_ON && KNOTS_WEB ? { api: `https://${LAN_IP}/knots/api/v1/`, api_http: `http://${LAN_IP}/knots/api/v1/` } : null,
      explorador: KNOTS_ON && KNOTS_WEB && hayServicio('mempool-frontend') && !webOff.knots ? explorador(`https://${LAN_IP}/knots/`, `http://${LAN_IP}/knots/`) : null,
    },
    monero: {
      activo: MONERO_ON, red: 'mainnet', sincronizado: MONERO_ON && x ? !!x.synchronized : null, bloques: x ? x.height : null,
      // RPC restringido para carteras (18089) y completo (18081), los dos a través de monero-rpc-auth (Digest)
      rpc: MONERO_ON && hayServicio('monero-rpc-auth') ? {
        url: `http://${LAN_IP}:18089`, url_completo: `http://${LAN_IP}:18081`, auth: 'digest',
        requiere_password: ipCliente ? !enRedes(MONERO_LIBRE_NETS, ipCliente) : null,
      } : null,
      explorador: MONERO_ON && hayServicio('xmr-explorer') && hayServicio('mempool-frontend') && !webOff.xmr
        ? explorador(`https://${LAN_IP}/xmr/`, `http://${LAN_IP}/xmr/`, { direccion: false }) : null,
    },
    ethereum: {
      activo: !!(e && e.fase === 'instalado'), red: 'mainnet',
      sincronizado: reth ? !reth.syncing && !(nimbus && (nimbus.isSyncing || nimbus.elOffline)) : null,
      chain_id: reth && reth.chainId != null ? reth.chainId : (e && e.fase === 'instalado' ? 1 : null),
      rpc: e && e.fase === 'instalado' && e.ip ? { url: `http://${e.ip}:8545`, apis: ['eth', 'net', 'web3', 'ots'] } : null,
      // Otterscan en el puerto 5100 de la web del nodo (lo compila install.sh)
      explorador: e && e.fase === 'instalado' && hayServicio('mempool-frontend') && fs.existsSync(OTTERSCAN_DIST) && !webOff.eth
        ? explorador(`https://${LAN_IP}:5100/`, `http://${LAN_IP}:5100/`) : null,
    },
  };
}

// Copia en disco: se reescribe solo si cambia algo (sin contar las horas)
let nodosGuardado = '';
function guardarNodosJson() {
  try {
    const j = nodosJson(); const clave = JSON.stringify({ ...j, generado: null, actualizado: null });
    if (clave === nodosGuardado) return;
    fs.mkdirSync(path.dirname(NODOS_JSON), { recursive: true });
    const tmp = `${NODOS_JSON}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', { mode: 0o644 });
    fs.renameSync(tmp, NODOS_JSON);
    nodosGuardado = clave;
  } catch (e) { console.error(`nodos.json: ${e.message}`); }
}
setTimeout(guardarNodosJson, 15000);
setInterval(guardarNodosJson, 60 * 1000);

// ---------- servidor web ----------
const INDEX = path.join(__dirname, 'index.html');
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

http.createServer((req, res) => {
  if (!ipLocal(req.socket.remoteAddress)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Solo desde la red local'); }
  const url = req.url.split('?')[0];
  if (url === '/api/sincro') {
    const desde = Number(new URL(req.url, 'http://x').searchParams.get('desde')) || 0;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    // arranque: cambia cada vez que se reinicia el panel (la numeración vuelve a empezar)
    return res.end(JSON.stringify({ arranque: SINCRO_ARRANQUE, lineas: sincroLineas.filter((l) => l.n > desde) }));
  }
  if (url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    if (nymInfo) leerNym();   // por si el agente de Ethereum ha dado su IP después de la última comprobación
    return res.end(JSON.stringify({ ...snapshot, ethereum: ethConPares(eth.snapshot()), nym: nymInfo }));
  }
  if (url === '/api/nodos.json') {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (ip !== '127.0.0.1' && ip !== '::1' && !enRedes(CARTERA_NETS, ip)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: `Esta IP (${ip}) no está en CARTERA_IPS de nodo.conf` }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(nodosJson(ip), null, 2));
  }
  if (url === '/api/logs') {
    const q = new URL(req.url, 'http://x').searchParams;
    const src = q.get('src') || 'all';
    const lines = Math.min(Math.max(parseInt(q.get('lines') || '500', 10) || 500, 10), 5000);
    getLogs(src, lines).then((entries) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ src, lines, sources: logSources(), entries, now: Date.now() }));
    }, (e) => {
      res.writeHead(src === 'all' || logSources().some((x) => x.id === src) ? 500 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message, sources: logSources() }));
    });
    return;
  }
  if (url.startsWith('/api/admin/')) return admin.handle(req, res, url, SERVICES);
  // El script de Proxmox que crea el LXC de Ethereum (con su contraseña de un solo uso)
  if (url.startsWith('/eth/')) return eth.publico(req, res, url);
  if (url === '/herramientas' || url === '/herramientas.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' });
    return fs.createReadStream(path.join(__dirname, 'herramientas.html')).pipe(res);
  }
  if (url === '/admin' || url === '/admin.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' });
    return fs.createReadStream(path.join(__dirname, 'admin.html')).pipe(res);
  }
  if (url === '/api/prices') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(preciosVista()));
  }
  // API de precios para otras apps, en inglés (guía en apps/panel/PRICES-API.md): /api/prices.json,
  // /api/prices/history y /api/prices/extremes. Las de español (/api/precios.json, /api/precios/historial,
  // /api/precios/extremos) son las que usa el propio panel y siguen igual.
  const apiPrecios = (fn, en, codigoError) => {
    fn().then((j) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      j = en ? en(j) : j;
      res.end(url.endsWith('.json') || url === '/api/precios' ? JSON.stringify(j, null, 2) : JSON.stringify(j));
    }, (e) => { res.writeHead(codigoError, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
  };
  const q = () => new URL(req.url, 'http://x').searchParams;
  if (url === '/api/prices.json') return apiPrecios(preciosJson, pricesEn, 500);
  if (url === '/api/prices/history') {
    return apiPrecios(() => (q().get('source') || q().get('pair') ? preciosHistorial(qEn(q())) : Promise.reject(new Error('source or pair required'))), historyEn, 400);
  }
  if (url === '/api/prices/extremes') return apiPrecios(() => preciosExtremos(qEn(q())), extremesEn, 500);
  if (url === '/api/precios.json' || url === '/api/precios') return apiPrecios(preciosJson, null, 500);
  if (url === '/api/precios/extremos') return apiPrecios(() => preciosExtremos(q()), null, 500);
  if (url === '/api/precios/historial') return apiPrecios(() => preciosHistorial(q()), null, 400);
  if (url === '/precios' || url === '/precios.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'precios.html')).pipe(res);
  }
  if (url === '/logs' || url === '/logs.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'logs.html')).pipe(res);
  }
  if (url === '/i18n.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'i18n.js')).pipe(res);
  }
  if (url === '/sincro.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(__dirname, 'sincro.js')).pipe(res);
  }
  if (['/btc.svg', '/knots.svg', '/xmr.svg', '/eth.svg', '/favicon.svg'].includes(url)) {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400' });
    return fs.createReadStream(path.join(__dirname, url.slice(1))).pipe(res);
  }
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(INDEX).pipe(res);
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, HOST, () => console.log(`panel en http://${HOST}:${PORT}`));
