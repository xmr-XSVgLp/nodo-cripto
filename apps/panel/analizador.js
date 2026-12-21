// Herramientas → Analizador: subes archivos, carpetas o un .zip y el panel busca carteras (Bitcoin wallet.dat,
// keystore de Ethereum, archivos .keys de Monero), dice de qué tipo son y si están protegidas con contraseña (🔒).
// Las que NO están cifradas se intentan leer (saldo, transacciones, direcciones). NO se piden ni se prueban
// contraseñas: si está cifrada, sale el candado y ya está.
//
// Todo pasa en el nodo. Los archivos se guardan en una carpeta temporal privada (~/.cache/nodo-cripto/analizador)
// y se borran al salir o con el botón «Borrar». Nada sale del nodo.
// - Ethereum: la dirección está en claro dentro del keystore aunque esté cifrado, así que se puede ver su saldo y
//   su número de envíos preguntando a Reth (el LXC de Ethereum), sin la contraseña.
// - Bitcoin / Monero: por ahora solo se detectan y se dice si están cifradas; leer las direcciones y el saldo de
//   un wallet.dat o una cartera de Monero es un paso más que queda para después.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const DIR = path.join(os.homedir(), '.cache', 'nodo-cripto', 'analizador');
const MAX_ARCHIVO = 300 * 1024 * 1024;     // por archivo subido
const MAX_TOTAL = 1024 * 1024 * 1024;      // en total en la carpeta
const MAX_ARCHIVOS = 3000;
const MAX_ZIP_SALIDA = 2 * 1024 * 1024 * 1024;   // tope de lo que sale de un zip (anti «zip bomb»)
const MAX_NOMBRE = 200;

let ethIp = () => null;

// ---------- utilidades ----------
function limpiarNombre(n) {
  // Solo el nombre y, como mucho, subcarpetas; nunca «..» ni rutas absolutas
  const partes = String(n).replace(/\\/g, '/').split('/').map((p) => p.trim()).filter((p) => p && p !== '.' && p !== '..');
  const r = partes.join('/').replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_NOMBRE);
  return r || 'archivo';
}
function tamañoCarpeta() {
  let n = 0, bytes = 0;
  const rec = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) rec(p); else { n++; try { bytes += fs.statSync(p).size; } catch { /* nada */ } } } };
  try { rec(DIR); } catch { /* no existe aún */ }
  return { n, bytes };
}

// ---------- lectura de .zip (sin dependencias) ----------
// Lee el directorio central del zip y saca cada archivo (guardado o «deflate»). Los cifrados se marcan y no se abren.
function* entradasZip(buf) {
  // Fin del directorio central (EOCD): se busca su firma desde el final
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('no parece un zip válido');
  let total = buf.readUInt16LE(eocd + 10), cd = buf.readUInt32LE(eocd + 16);
  if (cd === 0xffffffff || total === 0xffff) throw new Error('zip64 no soportado (comprímelo en formato zip normal)');
  let p = cd;
  for (let i = 0; i < total && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8), metodo = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20), rawSize = buf.readUInt32LE(p + 24);
    const nLen = buf.readUInt16LE(p + 28), eLen = buf.readUInt16LE(p + 30), cLen = buf.readUInt16LE(p + 32);
    const lh = buf.readUInt32LE(p + 42);
    const nombre = buf.toString('utf8', p + 46, p + 46 + nLen);
    p += 46 + nLen + eLen + cLen;
    if (nombre.endsWith('/')) continue;                                  // carpeta
    if (compSize === 0xffffffff || rawSize === 0xffffffff) { yield { nombre, error: 'zip64' }; continue; }
    if (flags & 0x1) { yield { nombre, cifradoZip: true, rawSize }; continue; }   // entrada con contraseña de zip
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) { yield { nombre, error: 'cabecera' }; continue; }
    const lnLen = buf.readUInt16LE(lh + 26), leLen = buf.readUInt16LE(lh + 28);
    const ini = lh + 30 + lnLen + leLen;
    const comp = buf.subarray(ini, ini + compSize);
    yield { nombre, metodo, comp, rawSize };
  }
}
function abrirEntrada(e) {
  if (e.metodo === 0) return e.comp;
  if (e.metodo === 8) return zlib.inflateRawSync(e.comp, { maxOutputLength: Math.min(e.rawSize + 1024, MAX_ZIP_SALIDA) });
  throw new Error(`compresión ${e.metodo} no soportada`);
}

// ---------- detección ----------
const esTexto = (b) => { const n = Math.min(b.length, 1024); for (let i = 0; i < n; i++) { const c = b[i]; if (c === 0 || (c < 9)) return false; } return true; };
// Firma del registro de clave maestra de Bitcoin («\x04mkey»): si está, el wallet.dat está cifrado
const MKEY = Buffer.from('046d6b6579', 'hex');
function detectar(nombre, buf) {
  const base = path.basename(nombre).toLowerCase();
  // Ethereum: keystore v3 (JSON con crypto/ciphertext). La dirección va en claro aunque esté cifrado.
  if (buf.length < 8 * 1024 * 1024 && esTexto(buf) && /^\s*\{/.test(buf.toString('latin1', 0, 64))) {
    let j; try { j = JSON.parse(buf.toString('utf8')); } catch { j = null; }
    if (j && typeof j === 'object') {
      const c = j.crypto || j.Crypto;
      if (j.version === 3 && c && c.ciphertext && c.cipher) {
        const dir = j.address ? ('0x' + String(j.address).replace(/^0x/, '').toLowerCase()) : null;
        return { tipo: 'eth', red: 'Ethereum', que: 'Keystore (cartera de Ethereum)', cifrado: true, direccion: dir && /^0x[0-9a-f]{40}$/.test(dir) ? dir : null };
      }
      // Monero: a veces se guarda la cartera exportada como JSON con "view_key"/"address" (no es lo normal)
      if (j.version !== undefined && (j.seed || j.seed_version)) return { tipo: 'otro', red: 'Electrum', que: 'Cartera de Electrum', cifrado: !!(c || j.use_encryption || /"seed":\s*"[^"]*\+/.test(buf.toString('latin1'))) };
    }
  }
  // Monero: archivo de claves .keys (siempre cifrado, aunque la contraseña sea vacía)
  if (base.endsWith('.keys')) return { tipo: 'xmr', red: 'Monero', que: 'Claves de cartera de Monero (.keys)', cifrado: true };
  // Bitcoin: wallet.dat (Berkeley DB o SQLite). Cifrado si tiene el registro de clave maestra.
  const bdb = buf.length >= 16 && (buf.readUInt32BE(12) === 0x00053162 || buf.readUInt32LE(12) === 0x00053162 || buf.readUInt32BE(0) === 0x00053162 || buf.readUInt32LE(0) === 0x00053162);
  const sqlite = buf.length >= 16 && buf.toString('latin1', 0, 16) === 'SQLite format 3\u0000';
  const marcas = () => { const s = buf.subarray(0, Math.min(buf.length, 32 * 1024 * 1024)); return MKEY_otras.some((m) => s.includes(m)); };
  if (base === 'wallet.dat' || ((bdb || sqlite) && marcas())) {
    const cifrado = buf.subarray(0, Math.min(buf.length, 64 * 1024 * 1024)).includes(MKEY);
    return { tipo: 'btc', red: 'Bitcoin', que: `Cartera de Bitcoin (wallet.dat, ${sqlite ? 'descriptors/SQLite' : 'Berkeley DB'})`, cifrado };
  }
  return null;
}
const MKEY_otras = ['ckey', 'bestblock', 'walletdescriptor', 'keymeta', 'defaultkey'].map((s) => Buffer.from(s, 'latin1'));

// ---------- Ethereum: saldo y envíos desde Reth ----------
function pedirReth(cuerpo, ms = 15000) {
  const ip = ethIp();
  if (!ip) return Promise.reject(new Error('sin-lxc'));
  return new Promise((resolve, reject) => {
    const datos = JSON.stringify(cuerpo);
    const req = http.request(`http://${ip}:8545`, { method: 'POST', timeout: ms, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(datos) } }, (res) => {
      let t = ''; res.setEncoding('utf8'); res.on('data', (c) => { t += c; if (t.length > 1e6) req.destroy(); });
      res.on('end', () => { try { const j = JSON.parse(t); j.error ? reject(new Error(j.error.message)) : resolve(j.result); } catch { reject(new Error('respuesta no válida')); } });
    });
    req.on('timeout', () => req.destroy(new Error('Reth no contesta')));
    req.on('error', reject); req.write(datos); req.end();
  });
}
function ethTxt(wei) {
  const ent = wei / 10n ** 18n, dec = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6).replace(/0+$/, '');
  return `${ent.toLocaleString('es-ES')}${dec ? `,${dec}` : ''} ETH`;
}
async function infoEth(dir) {
  const s = await pedirReth({ jsonrpc: '2.0', id: 1, method: 'eth_syncing', params: [] });
  if (s) return { sincronizando: true };
  const [b, n] = await Promise.all([
    pedirReth({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [dir, 'latest'] }),
    pedirReth({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionCount', params: [dir, 'latest'] }),
  ]);
  const wei = BigInt(b);
  return { direcciones: [{ direccion: dir, saldo: ethTxt(wei), envios: Number(BigInt(n)) }], saldo: ethTxt(wei), txs: Number(BigInt(n)) };
}

// ---------- análisis ----------
let items = [];   // { id, nombre, bytes, ...deteccion, detalle?, detalleError? }
function reset() { items = []; }
function quitarTodo() {
  reset();
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* nada */ }
}

function analizarArchivo(ruta, nombre, origen) {
  let st; try { st = fs.statSync(ruta); } catch { return; }
  if (st.size > MAX_ARCHIVO) { items.push({ id: crypto.randomBytes(6).toString('hex'), nombre, origen, bytes: st.size, error: 'demasiado grande' }); return; }
  const buf = fs.readFileSync(ruta);
  // ¿Es un zip? Se mira dentro (una capa)
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50 && !nombre.toLowerCase().endsWith('.keys')) {
    let n = 0, salida = 0;
    try {
      for (const e of entradasZip(buf)) {
        if (++n > MAX_ARCHIVOS) break;
        if (e.cifradoZip) { const d = detectarTolerante(e.nombre); if (d) items.push({ id: crypto.randomBytes(6).toString('hex'), nombre: e.nombre, origen: `${nombre} (zip)`, bytes: e.rawSize || null, ...d, zipCifrado: true }); continue; }
        if (e.error) continue;
        let datos; try { datos = abrirEntrada(e); } catch { continue; }
        salida += datos.length; if (salida > MAX_ZIP_SALIDA) break;
        const d = detectar(e.nombre, datos);
        if (d) {
          const sub = path.join(DIR, '_zip', crypto.randomBytes(8).toString('hex'));
          fs.mkdirSync(path.dirname(sub), { recursive: true });
          fs.writeFileSync(sub, datos, { mode: 0o600 });
          items.push({ id: crypto.randomBytes(6).toString('hex'), nombre: e.nombre, origen: `${nombre} (zip)`, bytes: datos.length, ruta: sub, ...d });
        }
      }
    } catch (err) { items.push({ id: crypto.randomBytes(6).toString('hex'), nombre, origen, bytes: st.size, error: `zip: ${err.message}` }); }
    return;
  }
  const d = detectar(nombre, buf);
  if (d) items.push({ id: crypto.randomBytes(6).toString('hex'), nombre, origen, bytes: st.size, ruta, ...d });
}
// Para entradas de zip cifradas (no se puede mirar dentro): se adivina por el nombre
function detectarTolerante(nombre) {
  const base = path.basename(nombre).toLowerCase();
  if (base === 'wallet.dat') return { tipo: 'btc', red: 'Bitcoin', que: 'Cartera de Bitcoin (wallet.dat)', cifrado: null };
  if (base.endsWith('.keys')) return { tipo: 'xmr', red: 'Monero', que: 'Claves de cartera de Monero (.keys)', cifrado: true };
  if (/^utc--.*--[0-9a-f]{40}$/i.test(base) || base.endsWith('.json')) return { tipo: 'eth', red: 'Ethereum', que: 'Posible keystore de Ethereum', cifrado: null };
  return null;
}
function analizarTodo() {
  reset();
  try { fs.rmSync(path.join(DIR, '_zip'), { recursive: true, force: true }); } catch { /* nada */ }
  const base = path.join(DIR, 'subidos');
  const rec = (d, rel) => {
    let ent; try { ent = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ent) {
      const p = path.join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) rec(p, r); else analizarArchivo(p, r, 'subido');
      if (items.length > MAX_ARCHIVOS) return;
    }
  };
  rec(base, '');
  items.sort((a, b) => (a.error ? 1 : 0) - (b.error ? 1 : 0) || String(a.nombre).localeCompare(b.nombre));
  return items.length;
}

function publico(it) {
  const { ruta, ...resto } = it;
  return resto;
}

// ---------- rutas de admin ----------
async function subir(req, res, send) {
  const nombre = limpiarNombre(decodeURIComponent(req.headers['x-nombre'] || ''));
  const { bytes } = tamañoCarpeta();
  if (bytes > MAX_TOTAL) return send(res, 413, { error: 'Demasiados datos subidos: borra antes de subir más.' });
  const destino = path.join(DIR, 'subidos', nombre);
  if (!destino.startsWith(path.join(DIR, 'subidos') + path.sep)) return send(res, 400, { error: 'Nombre no válido.' });
  fs.mkdirSync(path.dirname(destino), { recursive: true, mode: 0o700 });
  await new Promise((resolve, reject) => {
    let n = 0; const out = fs.createWriteStream(destino, { mode: 0o600 });
    req.on('data', (c) => { n += c.length; if (n > MAX_ARCHIVO) { req.destroy(); out.destroy(); reject(new Error('archivo demasiado grande')); } });
    req.on('error', reject); out.on('error', reject); out.on('finish', resolve); req.pipe(out);
  });
  return send(res, 200, { ok: true });
}

async function admin(req, res, route, send, readBody) {
  try {
    if (req.method === 'GET' && route === 'analizar') {
      const { n, bytes } = tamañoCarpeta();
      return send(res, 200, { items: items.map(publico), subidos: n, bytes, lxcEth: !!ethIp() });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'no encontrado' });
    if (route === 'analizar/subir') { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); return subir(req, res, send); }
    const b = await readBody(req);
    if (route === 'analizar/analizar') { analizarTodo(); const { n, bytes } = tamañoCarpeta(); return send(res, 200, { items: items.map(publico), subidos: n, bytes, lxcEth: !!ethIp() }); }
    if (route === 'analizar/detalle') {
      const it = items.find((x) => x.id === String(b.id || ''));
      if (!it) return send(res, 404, { error: 'No encuentro ese archivo.' });
      if (it.tipo === 'eth' && it.direccion) {
        try { it.detalle = await infoEth(it.direccion); it.detalleError = null; }
        catch (e) { it.detalleError = e.message === 'sin-lxc' ? 'Hace falta el LXC de Ethereum para ver el saldo.' : e.message; }
      } else {
        it.detalleError = it.tipo === 'eth' ? 'El keystore no trae la dirección.' : 'Leer el saldo y las direcciones de carteras de Bitcoin y Monero es un paso que aún no está hecho.';
      }
      return send(res, 200, { item: publico(it) });
    }
    if (route === 'analizar/borrar') { quitarTodo(); return send(res, 200, { items: [], subidos: 0, bytes: 0, lxcEth: !!ethIp() }); }
    return send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return send(res, e.message && /grande/.test(e.message) ? 413 : 500, { error: e.message });
  }
}

function iniciar({ ipEth }) {
  ethIp = ipEth;
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* nada */ }   // empezar limpio al arrancar el panel
}

module.exports = { iniciar, admin, _prueba: { detectar, entradasZip, abrirEntrada, ethTxt } };
