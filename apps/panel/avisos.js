// Avisos por SimpleX (Admin → Avisos): informes periódicos del nodo y alertas si algo se cae.
//
// - simplex-chat (CLI oficial de SimpleX, lo instala «./install.sh avisos») corre como bot en 127.0.0.1:5225 y el
//   panel le habla por WebSocket (sin dependencias: cliente WebSocket mínimo, abajo).
// - El bot NO tiene dirección pública: solo se le puede escribir con una invitación de un solo uso que se crea
//   aquí, en Admin. Cada contacto conectado recibe los avisos y puede pedir el estado con /estado.
// - Cada minuto mira el estado que ya recoge el panel (servicios, nodos, discos, Ethereum, Nym) y avisa de lo que
//   falla cuando lleva un rato fallando (y otra vez cuando se arregla). Cada N horas manda un informe.
// Lo que no puede avisar: que se apague todo el LXC (el panel va dentro). Para eso está el informe: si no llega
// a su hora, algo pasa. Al volver a encenderse avisa de que se ha reiniciado.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFile } = require('child_process');

const HOME = os.homedir();
const ESTADO_FILE = path.join(HOME, '.config', 'nodo-cripto', 'avisos.json');
const UNIT = path.join(HOME, '.config', 'systemd', 'user', 'simplex-nodo.service');
const PUERTO = 5225;
const MIN = 60 * 1000, HORA = 60 * MIN;

// ---------- barras de sincronización: las mismas cuentas que la página (sincro.js) ----------
const SINCRO = (() => {
  const w = { I18N: { add() {}, locale: 'es-ES' }, document: { createElement: () => ({}), head: { appendChild() {} } }, Date, Math, Number, String, Array, Object, Intl };
  w.window = w;
  try { vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'sincro.js'), 'utf8'), w, { timeout: 2000 }); } catch (e) { console.error('avisos: sincro.js', e.message); }
  return w.SINCRO || null;
})();
const num = (n) => n == null ? '—' : Number(n).toLocaleString('es-ES');
const pct = (p) => `${p.toLocaleString('es-ES', { maximumFractionDigits: p < 10 ? 2 : 1 })} %`;
function dur(s) {
  if (SINCRO && SINCRO.durTxt) return SINCRO.durTxt(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.round((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
const fecha = (t) => new Date(t).toLocaleString('es-ES', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// ---------- estado guardado ----------
const DEF = { cadaHoras: 12, hora: '09:00', alertas: { caidas: true, sincro: true, disco: true, eth: true, nym: true, arranque: true },
  contactos: {}, invitacion: null, proximo: null, ultimo: null, activos: {}, arranque: null, nymVisto: false, enviados: 0 };
function leer() {
  try { const j = JSON.parse(fs.readFileSync(ESTADO_FILE, 'utf8')); return { ...DEF, ...j, alertas: { ...DEF.alertas, ...(j.alertas || {}) } }; } catch { return { ...DEF }; }
}
let A = leer();
function guardar() {
  try {
    fs.mkdirSync(path.dirname(ESTADO_FILE), { recursive: true, mode: 0o700 });
    const tmp = `${ESTADO_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(A, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, ESTADO_FILE);
  } catch (e) { console.error('avisos: no se pudo guardar', e.message); }
}

// ---------- cliente WebSocket mínimo (solo texto, a 127.0.0.1) ----------
function wsConectar(puerto, { abierto, mensaje, cerrado }) {
  const sock = net.connect(puerto, '127.0.0.1');
  const clave = crypto.randomBytes(16).toString('base64');
  let buf = Buffer.alloc(0), arriba = false, partes = [], fin = false;
  const terminar = (e) => { if (fin) return; fin = true; sock.destroy(); cerrado(e); };
  function trama(op, datos) {
    const p = Buffer.from(datos), m = crypto.randomBytes(4);
    const cab = p.length < 126 ? Buffer.from([0x80 | op, 0x80 | p.length])
      : p.length < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, p.length >> 8, p.length & 255])
        : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(p.length), 2); return b; })();
    for (let i = 0; i < p.length; i++) p[i] ^= m[i & 3];
    sock.write(Buffer.concat([cab, m, p]));
  }
  sock.setTimeout(0);
  sock.on('connect', () => sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${puerto}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${clave}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!arriba) {
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) { if (buf.length > 16384) terminar(new Error('respuesta HTTP demasiado larga')); return; }
      const cab = buf.subarray(0, i).toString();
      const acepta = crypto.createHash('sha1').update(`${clave}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (!/^HTTP\/1\.1 101/.test(cab) || !cab.toLowerCase().includes(acepta.toLowerCase())) return terminar(new Error('simplex-chat no ha aceptado el WebSocket'));
      arriba = true; buf = buf.subarray(i + 4); abierto({ enviar: (s) => trama(1, s), cerrar: () => { try { trama(8, ''); } catch { /* nada */ } terminar(null); } });
    }
    while (buf.length >= 2) {
      const op = buf[0] & 15, finTrama = !!(buf[0] & 0x80), conMascara = !!(buf[1] & 0x80);
      let n = buf[1] & 127, o = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); o = 10; }
      if (n > 64 * 1024 * 1024) return terminar(new Error('mensaje demasiado grande'));
      const m = conMascara ? buf.subarray(o, o + 4) : null; if (conMascara) o += 4;
      if (buf.length < o + n) return;
      let p = Buffer.from(buf.subarray(o, o + n)); buf = buf.subarray(o + n);
      if (m) for (let i = 0; i < p.length; i++) p[i] ^= m[i & 3];
      if (op === 8) return terminar(null);
      if (op === 9) { trama(10, p); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 0) {
        partes.push(p);
        if (finTrama) { const t = Buffer.concat(partes).toString('utf8'); partes = []; try { mensaje(t); } catch (e) { console.error('avisos:', e.message); } }
      }
    }
  });
  sock.on('error', (e) => terminar(e));
  sock.on('close', () => terminar(null));
  return sock;
}

// ---------- el bot ----------
let ws = null, conectado = false, usuario = null, ultimoError = null, esperando = new Map(), corr = 0;
function cmd(texto, ms = 60000) {
  if (!ws || !conectado) return Promise.reject(new Error('SimpleX no está conectado'));
  const id = String(++corr);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { esperando.delete(id); reject(new Error('SimpleX no ha contestado')); }, ms);
    esperando.set(id, (r) => { clearTimeout(t); r && r.type === 'chatCmdError' ? reject(new Error(errorTxt(r.chatError))) : resolve(r); });
    ws.enviar(JSON.stringify({ corrId: id, cmd: texto }));
  });
}
function errorTxt(e) {
  if (!e) return 'error de SimpleX';
  const x = e.errorType || e.agentError || e.storeError || e;
  return `SimpleX: ${x.type || e.type || 'error'}${x.message ? ` (${String(x.message).slice(0, 120)})` : ''}`;
}
function instalado() { return fs.existsSync(UNIT); }

let reintento = null;
function conectar() {
  clearTimeout(reintento); reintento = null;
  if (ws || !instalado()) { if (!ws) reintento = setTimeout(conectar, 60 * 1000); return; }
  ws = wsConectar(PUERTO, {
    abierto: async (c) => {
      ws = Object.assign(ws, c); conectado = true; ultimoError = null;
      try {
        const r = await cmd('/user');
        usuario = r && r.user ? { id: r.user.userId, nombre: r.user.localDisplayName || (r.user.profile || {}).displayName } : null;
        await cmd("/set bot commands 'Estado del nodo':/estado,'Problemas ahora':/problemas,'Ayuda':/ayuda").catch(() => {});
        await contactos();
      } catch (e) { ultimoError = e.message; }
    },
    mensaje: (t) => {
      let j; try { j = JSON.parse(t); } catch { return; }
      if (j.corrId && esperando.has(j.corrId)) { const f = esperando.get(j.corrId); esperando.delete(j.corrId); return f(j.resp); }
      evento(j.resp || {}).catch((e) => console.error('avisos: evento', e.message));
    },
    cerrado: (e) => {
      if (e) ultimoError = `no se puede conectar con simplex-chat (${e.code || e.message})`;
      ws = null; conectado = false; usuario = null;
      for (const f of esperando.values()) f({ type: 'chatCmdError', chatError: { type: 'desconectado' } });
      esperando.clear();
      reintento = setTimeout(conectar, 30 * 1000);
    },
  });
}

// Contactos del bot: solo los que han usado una invitación hecha aquí (el bot no tiene dirección pública)
async function contactos() {
  if (!usuario) return;
  const r = await cmd(`/_contacts ${usuario.id}`);
  const lista = (r.contacts || []).filter((c) => c && c.contactStatus === 'active' && c.activeConn);
  const antes = A.contactos || {};
  A.contactos = {};
  for (const c of lista) A.contactos[c.contactId] = { nombre: (c.profile && c.profile.displayName) || c.localDisplayName, desde: (antes[c.contactId] || {}).desde || Date.now() };
  const nuevos = Object.keys(A.contactos).filter((id) => !antes[id]);
  if (nuevos.length && A.invitacion) A.invitacion = null;   // la invitación de un solo uso ya se ha usado
  guardar();
  for (const id of nuevos) {
    await enviarA(id, `👋 Hola. Soy el bot de avisos de tu nodo${process.env.NODE_NAME ? ` (${process.env.NODE_NAME})` : ''}.\n`
      + `Te mandaré un informe cada ${A.cadaHoras} h y un aviso si algo se cae.\n${AYUDA}`).catch(() => {});
  }
}

const AYUDA = 'Órdenes: /estado (informe ahora), /problemas (lo que falla ahora), /ayuda.';
async function evento(r) {
  if (r.type === 'contactConnected' || r.type === 'contactDeletedByContact' || r.type === 'contactSndReady') return contactos();
  if (r.type !== 'newChatItems') return;
  for (const it of r.chatItems || []) {
    const ci = it.chatInfo || {}, item = it.chatItem || {}, c = item.content || {};
    if (ci.type !== 'direct' || c.type !== 'rcvMsgContent' || !ci.contact) continue;
    const id = String(ci.contact.contactId);
    if (!A.contactos[id]) { await contactos(); if (!A.contactos[id]) continue; }
    const texto = String((c.msgContent && c.msgContent.text) || '').trim().toLowerCase();
    if (texto.startsWith('/estado') || texto === 'estado') await enviarA(id, informe());
    else if (texto.startsWith('/problemas')) await enviarA(id, problemasTxt() || '✅ Ahora mismo no falla nada.');
    else await enviarA(id, AYUDA);
  }
}

function enviarA(id, texto) {
  return cmd(`/_send @${Number(id)} json ${JSON.stringify([{ msgContent: { type: 'text', text: texto }, mentions: {} }])}`);
}
async function enviarTodos(texto) {
  const ids = Object.keys(A.contactos || {});
  if (!ids.length) throw new Error('no hay nadie conectado para recibir los avisos');
  let ok = 0, err = null;
  for (const id of ids) { try { await enviarA(id, texto); ok++; } catch (e) { err = e; } }
  if (!ok && err) throw err;
  A.enviados = (A.enviados || 0) + 1;
  return ok;
}
// Avisos que no se han podido mandar (SimpleX caído): se reintentan en la siguiente vuelta
let cola = [];
function avisar(texto) {
  if (!Object.keys(A.contactos || {}).length) return;
  cola.push(texto);
  if (cola.length > 30) cola = cola.slice(-30);
}
async function vaciarCola() {
  if (!conectado || !cola.length) return;
  const t = cola.join('\n\n'); cola = [];
  try { await enviarTodos(t); } catch (e) { if (/conectado|contestado/.test(e.message)) cola.unshift(t); }
}

// ---------- vigilancia ----------
let fuente = () => ({});
const hist = {};   // muestras de avance por cadena (para el ritmo y el tiempo que queda)
function muestra(clave, v) {
  const h = (hist[clave] = hist[clave] || []), now = Date.now();
  h.push({ t: now, v });
  while (h.length > 2 && now - h[0].t > 3 * HORA) h.shift();
}
function ritmo(clave, ventana = 2 * HORA) {
  const h = hist[clave]; if (!h || h.length < 3) return null;
  const now = Date.now(), a = h.find((x) => now - x.t <= ventana) || h[0], b = h[h.length - 1];
  if (b.t - a.t < 20 * MIN || b.v.pct <= a.v.pct) return null;
  return { porSeg: (b.v.pct - a.v.pct) / ((b.t - a.t) / 1000), resta: Math.round((100 - b.v.pct) / ((b.v.pct - a.v.pct) / ((b.t - a.t) / 1000))) };
}
// Cuándo cambió por última vez la altura de cada cadena (para «lleva X sin bloques nuevos»)
const alturas = {};
function altura(clave, h) {
  const a = alturas[clave];
  if (!a || a.h !== h) alturas[clave] = { h, t: Date.now() };
  return Date.now() - alturas[clave].t;
}

// Lee el estado del nodo como lo ve el panel y devuelve las cadenas con su barra de sincronización
function cadenas(S) {
  const out = [];
  const svc = (id) => (S.services || []).find((x) => x.id === id);
  const sn = SINCRO || {};
  if (S.bitcoin !== undefined && S.bitcoin !== null) out.push({ clave: 'btc', nombre: 'Bitcoin Core', svc: svc('bitcoind'), d: S.bitcoin, s: sn.btc ? sn.btc('btc', S.bitcoin, S.bitcoin && S.bitcoin.headers) : null, h: S.bitcoin && S.bitcoin.blocks, peers: S.bitcoin && S.bitcoin.peers ? S.bitcoin.peers.total : null, sinBloque: 90 * MIN });
  if (S.knots) out.push({ clave: 'knots', nombre: 'Bitcoin Knots', svc: svc('bitcoind-knots'), d: S.knots, s: sn.btc ? sn.btc('knots', S.knots, null) : null, h: S.knots.blocks, peers: S.knots.peers ? S.knots.peers.total : null, sinBloque: 90 * MIN });
  if (S.monero) out.push({ clave: 'xmr', nombre: 'Monero', svc: svc('monerod'), d: S.monero, s: sn.xmr ? sn.xmr('xmr', S.monero) : null, h: S.monero.height, peers: S.monero.error ? null : (S.monero.out || 0) + (S.monero.in || 0), sinBloque: 30 * MIN });
  const e = S.ethereum;
  if (e && e.fase === 'instalado') {
    const es = e.estado || null;
    const r = es && es.reth, n = es && es.nimbus;
    // Reth y Nimbus parados sin error (a mano, dentro del LXC): parado, no es un fallo
    const sv = (es && es.services) || {};
    const apagado = !e.error && ['reth', 'nimbus'].every((id) => sv[id] && sv[id].active === 'inactive');
    out.push({ clave: 'eth', nombre: 'Ethereum', eth: true, apagado, d: r || { error: e.error || 'sin datos del LXC' }, ethErr: e.error, ethTs: e.ts,
      s: r && sn.eth ? sn.eth('eth', JSON.parse(JSON.stringify(r)), n) : null, h: r && !r.error ? r.block : null, peers: r && !r.error ? r.peers : null, sinBloque: 15 * MIN, servicios: es && es.services });
  }
  return out;
}

function discos(S) {
  const l = [];
  const sys = S.system || {};
  const d = sys.disks || {};
  if (d.system && d.system.total) l.push({ nombre: 'sistema', ...d.system });
  for (const x of d.data || []) if (x.total && !x.system) l.push({ nombre: (x.what || []).join(', ') || x.path, ...x });
  const es = S.ethereum && S.ethereum.estado;
  for (const x of (es && es.disks) || []) if (x.total) l.push({ nombre: `Ethereum ${x.path}`, ...x });
  return l.map((x) => ({ ...x, uso: 100 * (1 - x.free / x.total) }));
}

// Problemas de ahora mismo: { clave: { texto, espera } } (espera = cuánto tiene que durar antes de avisar)
// Lo parado a propósito desde el panel (Admin → Servicios) no avisa
const parados = require('./parados');
function problemas(S) {
  const p = {};
  const al = A.alertas;
  if (al.caidas) {
    for (const s of S.services || []) {
      if (parados.es(s.id)) continue;
      if (s.active === 'failed') p[`svc:${s.id}`] = { texto: `🔴 *${s.name}* se ha caído (con error)`, ok: `✅ *${s.name}* vuelve a funcionar`, espera: 2 * MIN };
      else if (s.sub === 'auto-restart' || (s.active === 'activating' && s.restarts > 0)) p[`svc:${s.id}`] = { texto: `🔴 *${s.name}* se cae y se reinicia una y otra vez (${s.restarts} reinicios)`, ok: `✅ *${s.name}* vuelve a funcionar`, espera: 5 * MIN };
    }
  }
  for (const c of cadenas(S)) {
    if (c.eth ? c.apagado || parados.es('reth') || parados.es('nimbus') : c.svc && parados.es(c.svc.id)) continue;
    if (c.eth) {
      if (!al.eth) continue;
      if (c.ethErr && (!c.ethTs || Date.now() - c.ethTs > 5 * MIN)) { p['eth:lxc'] = { texto: `🔴 *Ethereum*: el panel no llega a su LXC (${String(c.ethErr).slice(0, 120)})`, ok: '✅ *Ethereum*: el panel vuelve a llegar a su LXC', espera: 10 * MIN }; continue; }
      for (const [id, v] of Object.entries(c.servicios || {})) {
        if (v && (v.active === 'failed' || v.sub === 'auto-restart')) p[`eth:svc:${id}`] = { texto: `🔴 *Ethereum*: ${id === 'reth' ? 'Reth' : id === 'nimbus' ? 'Nimbus' : id} se ha caído`, ok: `✅ *Ethereum*: ${id === 'reth' ? 'Reth' : id === 'nimbus' ? 'Nimbus' : id} vuelve a funcionar`, espera: 3 * MIN };
      }
    } else if (!al.caidas) continue;
    const activo = c.eth || !c.svc || c.svc.active === 'active';
    if (c.d && c.d.error && activo) { p[`rpc:${c.clave}`] = { texto: `🟠 *${c.nombre}* no contesta (${String(c.d.error).slice(0, 100)})`, ok: `✅ *${c.nombre}* vuelve a contestar`, espera: 10 * MIN }; continue; }
    if (!al.sincro || !c.s || !activo) continue;
    if (c.peers === 0) p[`peers:${c.clave}`] = { texto: `🟠 *${c.nombre}* lleva un rato sin conexiones con otros nodos`, ok: `✅ *${c.nombre}* vuelve a tener conexiones (${c.peers})`, espera: 20 * MIN };
    if (c.h != null) {
      const quieto = altura(c.clave, c.h);
      if (c.s.estado === 'ok' && quieto > c.sinBloque) p[`tip:${c.clave}`] = { texto: `🟠 *${c.nombre}* lleva ${dur(quieto / 1000)} sin bloques nuevos (bloque ${num(c.h)})`, ok: `✅ *${c.nombre}* vuelve a recibir bloques`, espera: 0 };
    }
    if (c.s.estado === 'sync') {
      const h = hist[c.clave];
      const ult = h && h.length ? h[h.length - 1] : null;
      const quieto = h ? h.filter((x) => Date.now() - x.t <= HORA) : [];
      if (ult && quieto.length > 30 && quieto[0].v.pct >= ult.v.pct && quieto[0].v.fase === ult.v.fase && Date.now() - quieto[0].t > 50 * MIN) {
        p[`stall:${c.clave}`] = { texto: `🟠 *${c.nombre}* no avanza en la sincronización desde hace más de 1 h (${c.s.fase ? `${c.s.fase}, ` : ''}${pct(c.s.pct)})`, ok: `✅ *${c.nombre}* vuelve a avanzar en la sincronización`, espera: 0 };
      }
    }
  }
  if (al.disco) {
    for (const d of discos(S)) {
      if (d.uso >= 97) p[`disco:${d.nombre}`] = { texto: `🔴 Disco casi lleno: *${d.nombre}* al ${Math.round(d.uso)} % (quedan ${gb(d.free)})`, ok: `✅ Disco *${d.nombre}* por debajo del 90 %`, espera: 0 };
      else if (d.uso >= 90) p[`disco:${d.nombre}`] = { texto: `🟠 Disco *${d.nombre}* al ${Math.round(d.uso)} % (quedan ${gb(d.free)})`, ok: `✅ Disco *${d.nombre}* por debajo del 90 %`, espera: 0 };
    }
  }
  if (al.nym && S.nym && A.nymVisto && !S.nym.error && S.nym.usa === false) {
    p['nym'] = { texto: `🟠 El nodo ya no sale a internet por Nym (IP de salida ${S.nym.ip || '—'}${S.nym.proveedor ? `, ${S.nym.proveedor}` : ''})`, ok: '✅ El nodo vuelve a salir por Nym', espera: 15 * MIN };
  }
  return p;
}
const gb = (b) => b == null ? '—' : b >= 1e12 ? `${(b / 1e12).toLocaleString('es-ES', { maximumFractionDigits: 2 })} TB` : `${Math.round(b / 1e9).toLocaleString('es-ES')} GB`;

let previo = {}, reinicios = {}, primeraVuelta = true;
const syncDesde = {};   // desde cuándo está cada cadena sincronizando (sin interrupción)
async function vigilar() {
  let S;
  try { S = fuente() || {}; } catch { return; }
  if (!S.updatedAt) return;
  const now = Date.now();
  // Muestras de avance
  for (const c of cadenas(S)) if (c.s) muestra(c.clave, { pct: c.s.pct, fase: c.s.fase || '', estado: c.s.estado, h: c.h });
  if (S.nym && S.nym.usa) { if (!A.nymVisto) { A.nymVisto = true; guardar(); } }

  // Fin de la sincronización: solo si ha estado sincronizando de verdad (más de 30 min seguidos), no por un
  // bloque nuevo que tarda unos segundos en procesarse o un reinicio corto del nodo
  for (const c of cadenas(S)) {
    if (!c.s) continue;
    const antes = previo[c.clave];
    if (c.s.estado === 'sync' && antes !== 'sync') syncDesde[c.clave] = now;
    if (A.alertas.sincro && antes === 'sync' && c.s.estado === 'ok' && syncDesde[c.clave] && now - syncDesde[c.clave] > 30 * MIN) {
      avisar(`🎉 *${c.nombre}* ha terminado de sincronizar (bloque ${num(c.h)})`);
    }
    if (c.s.estado !== 'sync') delete syncDesde[c.clave];
    previo[c.clave] = c.s.estado;
  }
  // Reinicios solos (el servicio se cayó y systemd lo levantó)
  if (A.alertas.caidas) {
    for (const s of S.services || []) {
      const r = reinicios[s.id];
      if (!primeraVuelta && r != null && s.restarts > r && s.active === 'active' && !parados.es(s.id)) avisar(`⚠️ *${s.name}* se ha caído y se ha vuelto a arrancar solo`);
      reinicios[s.id] = s.restarts;
    }
  }
  primeraVuelta = false;

  // Problemas que duran: se avisa una vez, y otra cuando se arreglan
  const p = problemas(S);
  const act = A.activos || {};
  let cambio = false;
  for (const [k, v] of Object.entries(p)) {
    if (!act[k]) { act[k] = { desde: now, avisado: false, texto: v.texto }; cambio = true; }
    act[k].texto = v.texto; act[k].ok = v.ok;
    if (!act[k].avisado && now - act[k].desde >= v.espera) { act[k].avisado = true; cambio = true; avisar(v.texto); }
  }
  for (const k of Object.keys(act)) {
    if (p[k]) continue;
    if (act[k].avisado) avisar(act[k].ok || `✅ Ya no pasa: ${act[k].texto.replace(/^\S+\s/, '')}`);
    delete act[k]; cambio = true;
  }
  A.activos = act;
  if (cambio) guardar();

  // Informe periódico
  if (!A.proximo || A.proximo < now - 2 * HORA) { A.proximo = siguiente(now); guardar(); }
  if (now >= A.proximo) {
    A.proximo = siguiente(now + MIN);
    if (Object.keys(A.contactos || {}).length && conectado) {
      try { await enviarTodos(informe()); A.ultimo = { ts: now, ok: true, alturas: resumenAlturas(S) }; } catch (e) { A.ultimo = { ts: now, ok: false, error: e.message }; }
    }
    guardar();
  }
  await vaciarCola();
}
function resumenAlturas(S) { return Object.fromEntries(cadenas(S).map((c) => [c.clave, { h: c.h, pct: c.s ? c.s.pct : null }])); }

// Próxima hora de informe: «hora», y cada «cadaHoras» desde ella
function siguiente(desde) {
  const [hh, mm] = (A.hora || '09:00').split(':').map(Number);
  const cada = A.cadaHoras * HORA;
  const d = new Date(desde); d.setHours(hh, mm, 0, 0);
  let t = d.getTime();
  while (t - cada > desde) t -= cada;
  while (t <= desde) t += cada;
  return t;
}

// ¿Se ha encendido el nodo hace poco? (después de un apagón o un reinicio)
function arranque() {
  const boot = Date.now() - os.uptime() * 1000;
  if (!A.arranque || Math.abs(A.arranque - boot) > 3 * MIN) {
    const nuevo = !!A.arranque;
    A.arranque = boot; guardar();
    if (nuevo && A.alertas.arranque && os.uptime() < 30 * 60) avisar(`🔌 El nodo se ha vuelto a encender (${fecha(boot)}). Si no lo has reiniciado tú, puede que haya habido un corte de luz.`);
  }
}

// ---------- textos ----------
const ICO = { ok: '✅', sync: '🔄', espera: '⏳', mal: '🔴' };
function lineaCadena(c) {
  if (c.eth ? parados.es('reth') || parados.es('nimbus') : c.svc && parados.es(c.svc.id)) return `⏸️ *${c.nombre}*: parado desde el panel`;
  if (c.apagado) return `⏸️ *${c.nombre}*: parado`;
  if (c.svc && c.svc.active === 'failed') return `🔴 *${c.nombre}*: caído (con error)`;
  if (c.svc && c.svc.active !== 'active') return `⏸️ *${c.nombre}*: ${c.svc.active === 'inactive' ? 'parado' : c.svc.active}`;
  if (c.d && c.d.error) return `🔴 *${c.nombre}*: no contesta`;
  if (!c.s) return `⏳ *${c.nombre}*: sin datos`;
  const pe = c.peers != null ? ` · ${c.peers} conexiones` : '';
  if (c.s.estado === 'ok') return `✅ *${c.nombre}*: sincronizado · bloque ${num(c.h)}${pe}`;
  let l = `${ICO[c.s.estado] || '🔄'} *${c.nombre}*: ${c.s.fase ? `${c.s.fase} · ` : ''}${c.s.texto}`;
  if (c.s.estado === 'sync') {
    l += ` · *${pct(c.s.pct)}*`;
    const r = ritmo(c.clave);
    if (r && c.s.pct < 99.95) l += ` · quedan ~${dur(r.resta)}`;
    const u = A.ultimo && A.ultimo.alturas && A.ultimo.alturas[c.clave];
    if (u && u.pct != null && A.ultimo.ts) l += `\n    desde el último informe: +${(c.s.pct - u.pct).toLocaleString('es-ES', { maximumFractionDigits: 2 })} %${u.h != null && c.h != null && c.h > u.h ? ` (+${num(c.h - u.h)} bloques)` : ''}`;
  }
  return l + pe;
}
function problemasTxt() {
  const act = Object.values(A.activos || {});
  return act.length ? `*Problemas ahora:*\n${act.map((x) => x.texto).join('\n')}` : '';
}
function informe() {
  const S = fuente() || {};
  const l = [];
  const nombre = process.env.NODE_NAME || (S.system && S.system.hostname) || 'nodo';
  const act = Object.values(A.activos || {});
  l.push(`📊 *Informe de ${nombre}* · ${fecha(Date.now())}`);
  l.push(act.length ? `⚠️ ${act.length === 1 ? 'Hay 1 problema' : `Hay ${act.length} problemas`}` : '✅ Todo en orden');
  l.push('');
  for (const c of cadenas(S)) l.push(lineaCadena(c));
  const sv = S.services || [];
  const enMarcha = sv.filter((s) => s.active === 'active').length;
  const tuyos = sv.filter((s) => s.active !== 'active' && parados.es(s.id));
  const caidos = sv.filter((s) => s.active !== 'active' && !parados.es(s.id));
  l.push('');
  l.push(`⚙️ *Servicios*: ${enMarcha} en marcha${caidos.length ? ` · ${caidos.length} sin funcionar (${caidos.map((s) => `${s.name}: ${s.active === 'failed' ? 'con error' : s.active === 'inactive' ? 'parado' : s.active}`).join(', ')})` : ''}${tuyos.length ? ` · ${tuyos.length} parados desde el panel` : ''}`);
  const ds = discos(S);
  if (ds.length) l.push(`💾 *Discos*: ${ds.map((d) => `${d.nombre} ${Math.round(d.uso)} % (${gb(d.free)} libres)`).join(' · ')}`);
  const n = S.nym;
  if (n && !n.error) {
    const sitio = [n.nombre, n.ciudad].filter(Boolean).join(', ');
    l.push(n.usa ? `🌐 *Salida*: por Nym${sitio ? ` · ${sitio}` : ''}` : `🌐 *Salida*: IP ${n.ip || '—'}${n.proveedor ? ` (${n.proveedor})` : ''}, sin Nym`);
    if (n.eth && n.eth.ip) l.push(`    Ethereum: ${n.eth.usa ? `por Nym${n.eth.nombre ? ` · ${n.eth.nombre}` : ''}` : n.eth.pendiente ? `IP ${n.eth.ip}, sin comprobar` : `IP ${n.eth.ip}, sin Nym`}`);
  }
  const sy = S.system || {};
  if (sy.uptimeSec != null) {
    const mem = sy.mem && sy.mem.total ? ` · RAM ${Math.round(100 * (1 - sy.mem.available / sy.mem.total))} %` : '';
    l.push(`🖥️ Encendido desde hace ${dur(sy.uptimeSec)} · carga ${(sy.load || [0])[0].toLocaleString('es-ES', { maximumFractionDigits: 1 })}${mem}${sy.temp ? ` · ${Math.round(sy.temp)} °C` : ''}`);
  }
  if (act.length) { l.push(''); l.push(problemasTxt()); }
  l.push('');
  l.push(`Próximo informe: ${fecha(A.proximo && A.proximo > Date.now() ? A.proximo : siguiente(Date.now()))}`);
  return l.join('\n');
}

// ---------- QR de la invitación (generado aquí, sin programas externos) ----------
const { qrSvg } = require('./qr');
const qrCache = new Map();
function qr(texto) {
  if (!qrCache.has(texto)) { let svg = null; try { svg = qrSvg(texto); } catch (e) { console.error('avisos: QR', e.message); } qrCache.set(texto, svg); }
  return qrCache.get(texto);
}

// ---------- página de admin ----------
async function servicioActivo() {
  return new Promise((resolve) => execFile('systemctl', ['--user', 'is-active', 'simplex-nodo.service'], { timeout: 5000 }, (e, out) => resolve(String(out || '').trim() || 'desconocido')));
}
async function datos() {
  return {
    instalado: instalado(), servicio: instalado() ? await servicioActivo() : null, conectado, usuario: usuario ? usuario.nombre : null, error: conectado ? null : ultimoError,
    contactos: Object.entries(A.contactos || {}).map(([id, c]) => ({ id, nombre: c.nombre, desde: c.desde })),
    invitacion: A.invitacion ? { enlace: A.invitacion.enlace, creada: A.invitacion.creada, qr: qr(A.invitacion.enlace) } : null,
    cadaHoras: A.cadaHoras, hora: A.hora, alertas: A.alertas, proximo: A.proximo, ultimo: A.ultimo ? { ts: A.ultimo.ts, ok: A.ultimo.ok, error: A.ultimo.error || null } : null,
    problemas: Object.values(A.activos || {}).map((x) => ({ texto: x.texto, desde: x.desde, avisado: x.avisado })),
    vista: informe(),
  };
}

async function admin(req, res, route, send, readBody) {
  try {
    if (req.method === 'GET' && route === 'avisos') return send(res, 200, await datos());
    if (req.method !== 'POST') return send(res, 404, { error: 'no encontrado' });
    const b = await readBody(req);
    if (route === 'avisos/invitar') {
      if (!usuario) return send(res, 409, { error: ultimoError || 'SimpleX aún no está listo: espera un momento.' });
      if (A.invitacion && A.invitacion.connId) await cmd(`/_delete :${Number(A.invitacion.connId)} full notify=off`).catch(() => {});
      const r = await cmd(`/_connect ${usuario.id}`, 90000);
      const l = r.connLinkInvitation || {};
      const enlace = l.connShortLink || l.connFullLink;
      if (!enlace) return send(res, 502, { error: 'SimpleX no ha dado ningún enlace.' });
      A.invitacion = { enlace, connId: r.connection ? r.connection.pccConnId : null, creada: Date.now() };
      guardar();
      return send(res, 200, await datos());
    }
    if (route === 'avisos/cancelar') {
      if (A.invitacion && A.invitacion.connId) await cmd(`/_delete :${Number(A.invitacion.connId)} full notify=off`).catch(() => {});
      A.invitacion = null; guardar();
      return send(res, 200, await datos());
    }
    if (route === 'avisos/quitar') {
      const id = String(b.id || '');
      if (!/^\d{1,12}$/.test(id) || !A.contactos[id]) return send(res, 400, { error: 'Contacto no válido.' });
      await enviarA(id, '👋 Te he quitado de los avisos del nodo. Hasta otra.').catch(() => {});
      await cmd(`/_delete @${Number(id)} full`).catch(() => {});
      delete A.contactos[id]; guardar();
      return send(res, 200, await datos());
    }
    if (route === 'avisos/config') {
      const cada = Number(b.cadaHoras);
      if (![1, 2, 3, 4, 6, 8, 12, 24].includes(cada)) return send(res, 400, { error: 'Cada cuántas horas: 1, 2, 3, 4, 6, 8, 12 o 24.' });
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.hora || ''))) return send(res, 400, { error: 'Hora no válida (HH:MM).' });
      const al = {};
      for (const k of Object.keys(DEF.alertas)) al[k] = !!(b.alertas && b.alertas[k]);
      Object.assign(A, { cadaHoras: cada, hora: b.hora, alertas: al });
      A.proximo = siguiente(Date.now());
      guardar();
      return send(res, 200, await datos());
    }
    if (route === 'avisos/probar') {
      const que = b.que === 'informe' ? informe() : '🔔 Mensaje de prueba del panel del nodo: los avisos llegan bien.';
      const n = await enviarTodos(que);
      guardar();
      return send(res, 200, { ok: true, enviados: n });
    }
    return send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return send(res, e.status || 500, { error: e.message });
  }
}

function iniciar(f) {
  fuente = f;
  conectar();
  setTimeout(arranque, 30 * 1000);
  setTimeout(() => { vigilar().catch((e) => console.error('avisos:', e.message)); setInterval(() => vigilar().catch((e) => console.error('avisos:', e.message)), MIN); }, 45 * 1000);
  // Los contactos, por si se ha perdido algún evento
  setInterval(() => { if (conectado) contactos().catch(() => {}); }, 10 * MIN);
}

module.exports = { iniciar, admin, informe, avisar, _vigilar: () => vigilar() };
