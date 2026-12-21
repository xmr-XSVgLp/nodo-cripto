// Herramientas → Vigilar direcciones: avisa por SimpleX (y lo apunta en la página) cuando entra o sale dinero
// de una dirección. Todo se consulta en los nodos propios, sin servicios de fuera:
// - Bitcoin: la API del backend de mempool del nodo (127.0.0.1:8999, sobre electrs y Bitcoin Core): ve también
//   las transacciones sin confirmar (en la mempool) y avisa otra vez al confirmarse.
// - Ethereum: el RPC de Reth en su LXC (puerto 8545): saldo y número de envíos (nonce) de la dirección. Solo ETH
//   (no tokens) y solo cuando Reth está sincronizado (antes el saldo no es el de ahora).
// - Monero: con la clave de visualización, una cartera de SOLO LECTURA en monero-wallet-rpc (127.0.0.1:18086, lo
//   instala «./install.sh monero») contra el monerod del nodo. Ve las entradas (también en la mempool); las salidas
//   no, porque una cartera de solo lectura no sabe qué se ha gastado. La clave solo se usa para crear la cartera
//   (~/.local/share/nodo-xmr-vigilancia, cifrada con una contraseña propia) y no se guarda en ningún otro sitio.
// Las direcciones se guardan solo en este nodo (~/.config/nodo-cripto/vigilancia.json).
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const FILE = path.join(os.homedir(), '.config', 'nodo-cripto', 'vigilancia.json');
const MEMPOOL = 'http://127.0.0.1:8999/api/v1';
const MAX = 50;
const MIN = 60 * 1000;

function leer() {
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { direcciones: [], actividad: [], confirmaciones: true, ...j }; } catch { return { direcciones: [], actividad: [], confirmaciones: true }; }
}
let V = leer();
function guardar() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
    const tmp = `${FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(V), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error('vigilancia: no se pudo guardar', e.message); }
}

function digest(reto, auth, metodo, uri) {
  const md5 = (x) => crypto.createHash('md5').update(x).digest('hex');
  const p = {};
  reto.replace(/^Digest\s+/i, '').replace(/(\w+)=("([^"]*)"|[^,]*)/g, (_, k, v, q) => { p[k.toLowerCase()] = q !== undefined ? q : v; });
  const i = auth.indexOf(':'), user = auth.slice(0, i), pass = auth.slice(i + 1);
  const cnonce = crypto.randomBytes(8).toString('hex'), nc = '00000001';
  let ha1 = md5(`${user}:${p.realm}:${pass}`);
  if (/MD5-sess/i.test(p.algorithm || '')) ha1 = md5(`${ha1}:${p.nonce}:${cnonce}`);
  const ha2 = md5(`${metodo}:${uri}`);
  const qop = (p.qop || '').split(',').map((x) => x.trim()).includes('auth') ? 'auth' : null;
  const r = qop ? md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}"`;
  if (qop) h += `, cnonce="${cnonce}", nc=${nc}, qop=${qop}`;
  h += `, response="${r}"`;
  if (p.opaque) h += `, opaque="${p.opaque}"`;
  if (p.algorithm) h += `, algorithm=${p.algorithm}`;
  return h;
}
function pedir(url, { metodo = 'GET', cuerpo = null, ms = 20000, auth = null } = {}, cabAuth = null) {
  return new Promise((resolve, reject) => {
    const datos = cuerpo ? JSON.stringify(cuerpo) : null;
    const cab = datos ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(datos) } : {};
    if (cabAuth) cab.Authorization = cabAuth;
    const req = http.request(url, { method: metodo, timeout: ms, headers: cab }, (res) => {
      let t = ''; res.setEncoding('utf8');
      res.on('data', (c) => { t += c; if (t.length > 20e6) req.destroy(new Error('respuesta demasiado grande')); });
      res.on('end', () => {
        if (res.statusCode === 401 && auth && !cabAuth) {
          const reto = [].concat(res.headers['www-authenticate'] || []).find((x) => /^Digest/i.test(x));
          if (reto) return pedir(url, { metodo, cuerpo, ms, auth }, digest(reto, auth, metodo, new URL(url).pathname)).then(resolve, reject);
        }
        if (res.statusCode === 401) return reject(new Error('usuario o contraseña no válidos'));
        if (res.statusCode >= 400) return reject(Object.assign(new Error(t.trim().slice(0, 160) || `HTTP ${res.statusCode}`), { status: res.statusCode }));
        try { resolve(JSON.parse(t)); } catch { reject(new Error('respuesta no válida')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('no contesta')));
    req.on('error', reject);
    if (datos) req.write(datos);
    req.end();
  });
}

// ---------- formato ----------
const btcTxt = (sats) => `${(Math.abs(sats) / 1e8).toLocaleString('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: 8 })} BTC`;
function ethTxt(wei) {
  const w = wei < 0n ? -wei : wei;
  const ent = w / 10n ** 18n, dec = (w % 10n ** 18n).toString().padStart(18, '0').slice(0, 6).replace(/0+$/, '');
  return `${ent.toLocaleString('es-ES')}${dec ? `,${dec}` : ''} ETH`;
}
const corta = (d) => (d.length > 20 ? `${d.slice(0, 10)}…${d.slice(-8)}` : d);
const nombreDe = (a) => (a.nombre ? `«${a.nombre}»` : corta(a.dir));

let avisar = () => {};
let ethIp = () => null;
function apuntar(a, texto, tipo) {
  V.actividad.unshift({ ts: Date.now(), id: a.id, red: a.red, nombre: a.nombre || null, dir: a.dir, tipo, texto });
  V.actividad = V.actividad.slice(0, 200);
  avisar(texto);
}

// ---------- Bitcoin ----------
const RE_BTC = /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;
function efecto(tx, dir) {
  let v = 0;
  for (const o of tx.vout || []) if (o.scriptpubkey_address === dir) v += o.value || 0;
  for (const i of tx.vin || []) if (i.prevout && i.prevout.scriptpubkey_address === dir) v -= i.prevout.value || 0;
  return v;
}
async function saldoBtc(dir) {
  const s = await pedir(`${MEMPOOL}/address/${dir}`);
  const c = s.chain_stats || {}, m = s.mempool_stats || {};
  return { conf: (c.funded_txo_sum || 0) - (c.spent_txo_sum || 0), pend: (m.funded_txo_sum || 0) - (m.spent_txo_sum || 0), txs: (c.tx_count || 0) + (m.tx_count || 0) };
}
async function revisarBtc(a) {
  const [s, txs] = await Promise.all([saldoBtc(a.dir), pedir(`${MEMPOOL}/address/${a.dir}/txs`)]);
  a.saldo = { conf: s.conf, pend: s.pend, txs: s.txs };
  const vistos = a.vistos || (a.vistos = {});
  const primera = !a.listo;
  for (const tx of (Array.isArray(txs) ? txs : []).slice().reverse()) {
    const conf = !!(tx.status && tx.status.confirmed), antes = vistos[tx.txid];
    if (primera) { vistos[tx.txid] = conf ? 'c' : 'm'; continue; }
    const v = efecto(tx, a.dir);
    const que = v >= 0 ? `📥 *Entrada* en ${nombreDe(a)}: +${btcTxt(v)}` : `📤 *Salida* de ${nombreDe(a)}: −${btcTxt(v)}`;
    if (!antes) {
      vistos[tx.txid] = conf ? 'c' : 'm';
      apuntar(a, `${que}${conf ? ` (confirmada, bloque ${Number(tx.status.block_height).toLocaleString('es-ES')})` : ' (sin confirmar, en la mempool)'}\nSaldo: ${btcTxt(s.conf + s.pend)}\ntx ${tx.txid}`, v >= 0 ? 'entrada' : 'salida');
    } else if (antes === 'm' && conf) {
      vistos[tx.txid] = 'c';
      if (V.confirmaciones) apuntar(a, `✅ *Confirmada* en el bloque ${Number(tx.status.block_height).toLocaleString('es-ES')}: ${v >= 0 ? '+' : '−'}${btcTxt(v)} en ${nombreDe(a)}\ntx ${tx.txid}`, 'confirmada');
    }
  }
  // Solo se recuerdan las últimas (la API da las 50 de la mempool y las 25 últimas confirmadas)
  const ids = Object.keys(vistos);
  if (ids.length > 300) for (const k of ids.slice(0, ids.length - 300)) delete vistos[k];
  a.listo = true;
}

// ---------- Ethereum ----------
const RE_ETH = /^0x[0-9a-fA-F]{40}$/;
async function rpcEth(metodo, params) {
  const ip = ethIp();
  if (!ip) throw new Error('el LXC de Ethereum no está instalado');
  const r = await pedir(`http://${ip}:8545`, { metodo: 'POST', cuerpo: { jsonrpc: '2.0', id: 1, method: metodo, params }, ms: 15000 });
  if (r.error) throw new Error(r.error.message || 'error de Reth');
  return r.result;
}
async function revisarEth(a) {
  const s = await rpcEth('eth_syncing', []);
  if (s) { a.espera = 'Ethereum aún se está sincronizando: se vigila cuando acabe'; return; }
  a.espera = null;
  const [b, n] = await Promise.all([rpcEth('eth_getBalance', [a.dir, 'latest']), rpcEth('eth_getTransactionCount', [a.dir, 'latest'])]);
  const saldo = BigInt(b), nonce = Number(BigInt(n));
  if (a.listo && a.saldoWei != null) {
    const antes = BigInt(a.saldoWei), d = saldo - antes, env = nonce - (a.nonce || 0);
    if (d !== 0n || env > 0) {
      let t;
      if (d > 0n) t = `📥 *Entrada* en ${nombreDe(a)}: +${ethTxt(d)}`;
      else if (d < 0n) t = `📤 *Salida* de ${nombreDe(a)}: −${ethTxt(d)}${env > 0 ? ` (${env} ${env === 1 ? 'envío' : 'envíos'})` : ''}`;
      else t = `📤 ${nombreDe(a)} ha hecho ${env} ${env === 1 ? 'envío' : 'envíos'} sin cambiar su saldo de ETH (¿tokens?)`;
      apuntar(a, `${t}\nSaldo: ${ethTxt(saldo)}`, d > 0n ? 'entrada' : 'salida');
    }
  }
  a.saldoWei = saldo.toString(); a.nonce = nonce; a.listo = true;
}

// ---------- Monero ----------
const XMR_RPC = 'http://127.0.0.1:18086/json_rpc';
const XMR_DIR = path.join(os.homedir(), '.local', 'share', 'nodo-xmr-vigilancia');
const XMR_CONF = path.join(os.homedir(), '.config', 'nodo-cripto', 'xmr-vigilancia.conf');
const RE_XMR = /^4[0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/;
const RE_VK = /^[0-9a-fA-F]{64}$/;
const xmrTxt = (p) => `${(Math.abs(p) / 1e12).toLocaleString('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: 12 })} XMR`;
function xmrPass() {
  try { const m = fs.readFileSync(path.join(os.homedir(), '.nodo-secretos'), 'utf8').match(/^XMR_VIGILANCIA_PASS=(.+)$/m); return m ? m[1].trim() : null; } catch { return null; }
}
const xmrInstalado = () => fs.existsSync(XMR_CONF) && !!xmrPass();
async function xmrRpc(metodo, params = {}, ms = 30000) {
  const pass = xmrPass();
  if (!pass || !fs.existsSync(XMR_CONF)) throw new Error('falta monero-wallet-rpc: actualiza el nodo (Admin → Actualizaciones) o ejecuta ./install.sh monero');
  const r = await pedir(XMR_RPC, { metodo: 'POST', cuerpo: { jsonrpc: '2.0', id: '0', method: metodo, params }, ms, auth: `vigilancia:${pass}` });
  if (r.error) throw new Error(`monero-wallet-rpc: ${r.error.message || 'error'}`);
  return r.result;
}
const monerod = () => pedir('http://127.0.0.1:18081/get_info', { ms: 10000 });
// monero-wallet-rpc solo tiene una cartera abierta a la vez: todo lo de Monero va en fila
let xmrFila = Promise.resolve();
function enFila(fn) { const p = xmrFila.then(fn); xmrFila = p.catch(() => {}); return p; }
function conCartera(a, fn, ms) {
  return enFila(async () => {
    await xmrRpc('open_wallet', { filename: a.cartera, password: a.clave }, 120000);
    try { return await fn(); } finally { await xmrRpc('close_wallet', { autosave_current: true }, 120000).catch(() => {}); }
  });
}
async function revisarXmr(a) {
  const info = await monerod();
  const meta = Math.max(info.height || 0, info.target_height || 0);
  if (!info.synchronized) { a.espera = `Monero aún se está sincronizando (bloque ${Number(info.height).toLocaleString('es-ES')} de ${meta.toLocaleString('es-ES')}): se vigila cuando acabe`; return; }
  if (!a.listo) a.espera = `revisando la cadena desde el bloque ${Number(a.desde || 0).toLocaleString('es-ES')} (la primera vez puede tardar)…`;
  const { t, b, h } = await conCartera(a, async () => {
    await xmrRpc('refresh', {}, (a.listo ? 10 : 120) * MIN);
    return { t: await xmrRpc('get_transfers', { in: true, pool: true }), b: await xmrRpc('get_balance', {}), h: await xmrRpc('get_height', {}) };
  });
  a.espera = null;
  // Las entradas de una misma transacción (varias salidas a la cartera) se suman
  const txs = new Map();
  for (const [lista, conf] of [[t.in || [], true], [t.pool || [], false]]) {
    for (const x of lista) {
      const y = txs.get(x.txid) || { amount: 0, conf, height: x.height || 0 };
      y.amount += Number(x.amount) || 0; txs.set(x.txid, y);
    }
  }
  let pend = 0;
  for (const y of txs.values()) if (!y.conf) pend += y.amount;
  a.saldo = { recibido: Number(b.balance) || 0, pend, txs: [...txs.values()].filter((y) => y.conf).length };
  a.altura = h.height;
  const vistos = a.vistos || (a.vistos = {});
  const primera = !a.listo;
  for (const [txid, y] of txs) {
    const antes = vistos[txid];
    if (primera) { vistos[txid] = y.conf ? 'c' : 'm'; continue; }
    if (!antes) {
      vistos[txid] = y.conf ? 'c' : 'm';
      apuntar(a, `📥 *Entrada* en ${nombreDe(a)}: +${xmrTxt(y.amount)}${y.conf ? ` (confirmada, bloque ${Number(y.height).toLocaleString('es-ES')})` : ' (sin confirmar, en la mempool)'}\ntx ${txid}`, 'entrada');
    } else if (antes === 'm' && y.conf) {
      vistos[txid] = 'c';
      if (V.confirmaciones) apuntar(a, `✅ *Confirmada* en el bloque ${Number(y.height).toLocaleString('es-ES')}: +${xmrTxt(y.amount)} en ${nombreDe(a)} (se puede gastar tras 10 bloques, unos 20 min)\ntx ${txid}`, 'confirmada');
    }
  }
  const ids = Object.keys(vistos);
  if (ids.length > 1000) for (const k of ids.slice(0, ids.length - 1000)) delete vistos[k];
  a.listo = true;
}
let corriendoXmr = false;
async function revisarMonero() {
  if (corriendoXmr) return;
  corriendoXmr = true;
  try {
    for (const a of V.direcciones.filter((x) => x.red === 'xmr')) {
      try { await revisarXmr(a); a.error = null; a.revisada = Date.now(); }
      catch (e) { a.error = e.code === 'ECONNREFUSED' ? (e.port === 18081 ? 'Monero no contesta' : 'monero-wallet-rpc no contesta') : e.message; if (a.espera && /revisando/.test(a.espera)) a.espera = null; }
      guardar();
    }
  } finally { corriendoXmr = false; }
}

// ---------- vuelta ----------
let corriendo = false;
async function revisar() {
  if (corriendo) return;
  corriendo = true;
  try {
    for (const a of V.direcciones.filter((x) => x.red !== 'xmr')) {
      try {
        if (a.red === 'btc') await revisarBtc(a); else await revisarEth(a);
        a.error = null; a.revisada = Date.now();
      } catch (e) {
        a.error = e.code === 'ECONNREFUSED' ? (a.red === 'btc' ? 'el explorador de Bitcoin (mempool) no contesta' : 'Reth no contesta en el puerto 8545') : e.message;
      }
    }
    guardar();
  } finally { corriendo = false; }
}

// ---------- admin ----------
function publica(a) {
  const s = a.red === 'btc' ? (a.saldo ? { texto: btcTxt(a.saldo.conf), pend: a.saldo.pend ? `${a.saldo.pend > 0 ? '+' : '−'}${btcTxt(a.saldo.pend)}` : null, txs: a.saldo.txs } : null)
    : a.red === 'xmr' ? (a.saldo ? { texto: xmrTxt(a.saldo.recibido), pend: a.saldo.pend ? `+${xmrTxt(a.saldo.pend)}` : null, txs: a.saldo.txs, soloEntradas: true } : null)
    : (a.saldoWei != null ? { texto: ethTxt(BigInt(a.saldoWei)), pend: null, txs: a.nonce } : null);
  return { id: a.id, red: a.red, dir: a.dir, nombre: a.nombre || null, creada: a.creada, revisada: a.revisada || null, error: a.error || null, espera: a.espera || null, saldo: s };
}
function datos() {
  return { direcciones: V.direcciones.map(publica), actividad: V.actividad.slice(0, 100), confirmaciones: V.confirmaciones, max: MAX, eth: !!ethIp(), xmr: xmrInstalado() };
}

async function admin(req, res, route, send, readBody) {
  try {
    if (req.method === 'GET' && route === 'vigilancia') return send(res, 200, datos());
    if (req.method !== 'POST') return send(res, 404, { error: 'no encontrado' });
    const b = await readBody(req);
    if (route === 'vigilancia/nueva') {
      const red = ['btc', 'eth', 'xmr'].includes(b.red) ? b.red : null;
      let dir = String(b.dir || '').trim();
      const nombre = String(b.nombre || '').replace(/[\x00-\x1f\x7f*_~`]/g, '').trim().slice(0, 40);
      if (!red) return send(res, 400, { error: 'Elige la red.' });
      if (V.direcciones.length >= MAX) return send(res, 400, { error: `Como mucho ${MAX} direcciones.` });
      if (red === 'btc') {
        if (/^bc1/i.test(dir)) dir = dir.toLowerCase();
        if (!RE_BTC.test(dir)) return send(res, 400, { error: 'No parece una dirección de Bitcoin (bc1…, 1… o 3…).' });
        try { await saldoBtc(dir); } catch (e) {
          return send(res, e.status === 400 ? 400 : 409, { error: e.status === 400 ? 'El nodo dice que esa dirección de Bitcoin no es válida.' : `No se puede consultar en el explorador del nodo (${e.code === 'ECONNREFUSED' ? 'mempool no está en marcha' : e.message}).` });
        }
      } else if (red === 'xmr') {
        const vk = String(b.viewkey || '').trim();
        if (/^8/.test(dir) && dir.length === 95) return send(res, 400, { error: 'Es una subdirección (empieza por 8): pon la dirección principal de la cartera (empieza por 4). Se verán también las entradas a sus subdirecciones.' });
        if (!RE_XMR.test(dir)) return send(res, 400, { error: 'No parece la dirección principal de una cartera de Monero (empieza por 4 y tiene 95 caracteres).' });
        if (!RE_VK.test(vk)) return send(res, 400, { error: 'La clave privada de visualización tiene 64 caracteres hexadecimales (en la cartera: Ajustes → Claves → «clave de visualización secreta»).' });
        if (V.direcciones.some((a) => a.red === 'xmr' && a.dir === dir)) return send(res, 400, { error: 'Esa dirección ya se vigila.' });
        let info;
        try { info = await monerod(); } catch { return send(res, 409, { error: 'Monero no contesta: hace falta el nodo de Monero en marcha.' }); }
        const alto = Math.max(info.height || 0, info.target_height || 0);
        // Desde cuándo mirar: unos 720 bloques al día (uno cada 2 min), con un día de margen
        let desde = Math.max(0, alto - 720);
        if (b.desde) {
          const f = Date.parse(`${b.desde}T00:00:00Z`);
          if (!Number.isFinite(f) || f > Date.now()) return send(res, 400, { error: 'Fecha no válida.' });
          desde = Math.max(0, alto - Math.ceil((Date.now() - f) / 86400000 * 720) - 720);
        }
        const id = crypto.randomBytes(6).toString('hex');
        const a = { id, red, dir, nombre, creada: Date.now(), cartera: `v-${id}`, clave: crypto.randomBytes(16).toString('hex'), desde };
        try {
          await enFila(async () => {
            await xmrRpc('generate_from_keys', { restore_height: desde, filename: a.cartera, address: dir, viewkey: vk.toLowerCase(), password: a.clave, autosave_current: true }, 120000);
            await xmrRpc('close_wallet', { autosave_current: true }, 120000).catch(() => {});
          });
        } catch (e) {
          return send(res, e.code === 'ECONNREFUSED' ? 409 : 400, { error: e.code === 'ECONNREFUSED' ? 'monero-wallet-rpc no está en marcha: actualiza el nodo (Admin → Actualizaciones).' : e.message.replace(/^monero-wallet-rpc: /, 'Monero: ') });
        }
        V.direcciones.push(a); guardar();
        setTimeout(() => revisarMonero().catch(() => {}), 1000);   // la primera revisión, ya (puede tardar)
        return send(res, 200, datos());
      } else {
        if (!RE_ETH.test(dir)) return send(res, 400, { error: 'No parece una dirección de Ethereum (0x y 40 caracteres hexadecimales).' });
        if (!ethIp()) return send(res, 409, { error: 'Para vigilar direcciones de Ethereum hace falta el LXC de Ethereum (Admin → Cadenas → Ethereum).' });
        dir = dir.toLowerCase();
      }
      if (V.direcciones.some((a) => a.red === red && a.dir === dir)) return send(res, 400, { error: 'Esa dirección ya se vigila.' });
      const a = { id: crypto.randomBytes(6).toString('hex'), red, dir, nombre, creada: Date.now() };
      V.direcciones.push(a);
      // La primera vuelta solo apunta lo que ya hay (no avisa de movimientos antiguos)
      try { if (red === 'btc') await revisarBtc(a); else await revisarEth(a); a.revisada = Date.now(); } catch (e) { a.error = e.message; }
      guardar();
      return send(res, 200, datos());
    }
    if (route === 'vigilancia/quitar') {
      const a = V.direcciones.find((x) => x.id === String(b.id || ''));
      if (!a) return send(res, 404, { error: 'No encuentro esa dirección.' });
      V.direcciones = V.direcciones.filter((x) => x !== a);
      if (a.red === 'xmr' && /^v-[0-9a-f]{12}$/.test(a.cartera || '')) {
        await enFila(async () => { for (const f of ['', '.keys', '.address.txt']) fs.rmSync(path.join(XMR_DIR, a.cartera + f), { force: true }); });
      }
      guardar();
      return send(res, 200, datos());
    }
    if (route === 'vigilancia/nombre') {
      const a = V.direcciones.find((x) => x.id === String(b.id || ''));
      if (!a) return send(res, 404, { error: 'No encuentro esa dirección.' });
      a.nombre = String(b.nombre || '').replace(/[\x00-\x1f\x7f*_~`]/g, '').trim().slice(0, 40);
      guardar();
      return send(res, 200, datos());
    }
    if (route === 'vigilancia/opciones') {
      V.confirmaciones = !!b.confirmaciones; guardar();
      return send(res, 200, datos());
    }
    if (route === 'vigilancia/revisar') { revisarMonero().catch(() => {}); await revisar(); return send(res, 200, datos()); }
    if (route === 'vigilancia/borrar-actividad') { V.actividad = []; guardar(); return send(res, 200, datos()); }
    return send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
}

function iniciar({ aviso, ipEth }) {
  avisar = aviso; ethIp = ipEth;
  setTimeout(() => { revisar(); setInterval(revisar, MIN); }, 20 * 1000);
  setTimeout(() => { revisarMonero(); setInterval(() => revisarMonero().catch(() => {}), MIN); }, 30 * 1000);
}

module.exports = { iniciar, admin, _prueba: { efecto, btcTxt, ethTxt, xmrTxt, revisar, revisarMonero, V: () => V } };
