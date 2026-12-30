// Página de administración del panel (/panel/admin).
// - Entrada con contraseña: solo se guarda su hash scrypt en ~/.nodo-admin (lo crea "./install.sh admin").
// - Acciones cerradas: arrancar / parar / reiniciar servicios, cambiar unos pocos ajustes de nodo.conf
//   (red, horario de conexión, copias de seguridad…), cortar o conectar la red, hacer copias, mover o
//   copiar las cadenas y cambiar la contraseña de esta página o la del RPC de Monero.
//   Los ajustes se validan uno a uno (nodo.conf lo lee bash) y los aplica install.sh en segundo plano.
//   Las tareas largas (install.sh, nodo-cadena, nodo-backup) van como unidades de systemd aparte.
// - Nunca ejecuta comandos que vengan de la petición: solo programas fijos con argumentos validados.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const eth = require('./eth');
const avisos = require('./avisos');
const vigilancia = require('./vigilancia');
const alertasPrecios = require('./alertas-precios');
const analizador = require('./analizador');
const parados = require('./parados');
const FP = require('./fuentes-precios');

const HOME = os.homedir();
const HASH_FILE = path.join(HOME, '.nodo-admin');
const REPO = process.env.NODO_REPO || '';
const CONF = REPO ? path.join(REPO, 'nodo.conf') : '';
const RPC_LOGIN = path.join(HOME, '.monero-rpc-login');
const SECRETOS = path.join(HOME, '.nodo-secretos');
const BIN = path.join(HOME, '.local', 'bin');
const CACHE = path.join(HOME, '.cache', 'nodo-cripto');
const HELPER = '/usr/local/sbin/nodo-root';
const COOKIE = 'nodo_admin';
const SESSION_IDLE_MS = 30 * 60 * 1000;      // se cierra tras 30 min sin usarla
const SESSION_MAX_MS = 8 * 60 * 60 * 1000;   // y como mucho a las 8 h
const FAIL_WINDOW_MS = 15 * 60 * 1000;       // 5 contraseñas mal en 15 min -> bloqueo hasta que pasen
const FAIL_MAX = 5;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// El panel no se puede parar desde aquí: sin él no se llega a esta página
const NO_STOP = new Set(['panel']);

// ---------- contraseña ----------
function hashPassword(pass) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pass, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}

function readHash() {
  try { return fs.readFileSync(HASH_FILE, 'utf8').trim(); } catch { return null; }
}

function checkPassword(pass) {
  const stored = readHash();
  if (!stored || typeof pass !== 'string' || pass.length > 1024) return Promise.resolve(false);
  const [alg, N, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return Promise.resolve(false);
  const want = Buffer.from(hash, 'base64');
  return new Promise((resolve) => {
    crypto.scrypt(pass, Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem }, (err, got) => {
      resolve(!err && got.length === want.length && crypto.timingSafeEqual(got, want));
    });
  });
}

// ---------- sesiones ----------
// Se guardan en disco para que sigan abiertas aunque el panel se reinicie (al aplicar ajustes, al actualizar…).
// Solo se guarda el SHA-256 de cada token: con el archivo no se puede entrar. Caducan igual que antes.
const SESSIONS_FILE = path.join(HOME, '.cache', 'nodo-cripto', 'sesiones-admin.json');
const tokHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const sessions = new Map(); // sha256(token) -> { created, seen }
let failures = [];
let sessionsSaved = 0;

function sessionValid(s, now) { return now - s.seen <= SESSION_IDLE_MS && now - s.created <= SESSION_MAX_MS; }

function saveSessions() {
  sessionsSaved = Date.now();
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true, mode: 0o700 });
    const tmp = `${SESSIONS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch { /* sin disco: solo se pierden al reiniciar */ }
}

(function loadSessions() {
  try {
    const now = Date.now();
    for (const [h, v] of Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')))) {
      if (/^[0-9a-f]{64}$/.test(h) && v && Number.isFinite(v.created) && Number.isFinite(v.seen) && sessionValid(v, now)) sessions.set(h, { created: v.created, seen: v.seen });
    }
  } catch { /* no hay sesiones guardadas */ }
})();

function cookieToken(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})`));
  return m ? m[1] : null;
}

function session(req) {
  const t = cookieToken(req);
  const h = t && tokHash(t);
  const s = h && sessions.get(h);
  if (!s) return null;
  const now = Date.now();
  if (!sessionValid(s, now)) { sessions.delete(h); saveSessions(); return null; }
  s.seen = now;
  if (now - sessionsSaved > 60000) saveSessions();   // «última vez usada», como mucho una escritura por minuto
  return t;
}

// ---------- nodo.conf ----------
const b01 = (v) => v === '0' || v === '1';
const numOrEmpty = (min, max) => (v) => v === '' || (/^\d{1,7}$/.test(v) && +v >= min && +v <= max);
const HHMM = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const RUTA = (v) => /^(\/[A-Za-z0-9._-]+)+$/.test(v) && v.length <= 200 && !v.split('/').some((p) => p === '.' || p === '..');
const SETTINGS = {
  BITCOIN_DBCACHE: { group: 'bitcoin', check: (v) => /^\d{3,5}$/.test(v) && +v >= 300 && +v <= Math.min(16384, Math.floor(os.totalmem() / 1048576 / 2)) },
  NODE_NAME: { group: 'node', check: validHost },
  ALLOW_IPS: { group: 'monero', check: validAllowIps },
  // Red
  TOR_ACTIVO: { group: 'red', check: b01 },
  I2P_ACTIVO: { group: 'red', check: b01 },
  BITCOIN_TOR_ONLY: { group: 'red', check: b01 },
  BITCOIN_PRIVATEBROADCAST: { group: 'red', check: b01 },
  BITCOIN_LISTEN: { group: 'red', check: b01 },
  BITCOIN_MAXCONN: { group: 'red', check: numOrEmpty(8, 1000) },
  BITCOIN_MAXUPLOAD: { group: 'red', check: numOrEmpty(0, 10000000) },
  XMR_SYNC: { group: 'red', check: (v) => v === 'tor' || v === 'internet' },
  XMR_TX: { group: 'red', check: (v) => v === 'tor' || ((v === 'i2p' || v === 'tor+i2p') && i2pInstalled()) },
  XMR_OUT_PEERS: { group: 'red', check: numOrEmpty(0, 1000) },
  XMR_IN_PEERS: { group: 'red', check: numOrEmpty(0, 1000) },
  XMR_LIMIT_UP: { group: 'red', check: numOrEmpty(1, 10000000) },
  XMR_LIMIT_DOWN: { group: 'red', check: numOrEmpty(1, 10000000) },
  KNOTS_SYNC: { group: 'red', check: (v) => ['internet', 'tor', 'local'].includes(v) },
  // Precios (CoinGecko): por Tor, directos por internet o no pedirlos
  PRECIOS_RED: { group: 'precios', check: (v) => ['tor', 'internet', 'no'].includes(v) },
  // Fuentes activas, en orden de prioridad (vacío: todas). Ver fuentes-precios.js
  PRECIOS_FUENTES: { group: 'precios', check: (v) => FP.listaValida(v) },
  // Pares activos (vacío: todos); solo se piden esos
  PRECIOS_PARES: { group: 'precios', check: (v) => FP.paresValidos(v) },
  // Cada cuántos minutos se piden (vacío: 5)
  PRECIOS_MINUTOS: { group: 'precios', check: numOrEmpty(1, 1440) },
  // Cada cuántos minutos se pide a cada fuente («kraken:1,coingecko:10»; la que no está, PRECIOS_MINUTOS)
  PRECIOS_MINUTOS_FUENTE: { group: 'precios', check: (v) => FP.minutosValidos(v) },
  // Horario de conexión
  HORARIO: { group: 'horario', check: b01 },
  HORARIO_DESDE: { group: 'horario', check: HHMM },
  HORARIO_HASTA: { group: 'horario', check: HHMM },
  HORARIO_DIAS: { group: 'horario', check: (v) => /^[1-7]{1,7}$/.test(v) && new Set(v).size === v.length },
  // Copias de seguridad
  BACKUP_DESTINO: { group: 'backup', check: (v) => ['', 'carpeta', 'nfs', 'smb'].includes(v) },
  BACKUP_CARPETA: { group: 'backup', check: (v) => v === '' || RUTA(v) },
  BACKUP_NAS_SERVIDOR: { group: 'backup', check: (v) => v === '' || validHost(v) },
  BACKUP_NAS_RECURSO: { group: 'backup', check: (v) => v === '' || RUTA(v) || /^[A-Za-z0-9._$-]+(\/[A-Za-z0-9._-]+)*$/.test(v) },
  BACKUP_NAS_USUARIO: { group: 'backup', check: (v) => v === '' || /^[A-Za-z0-9._@-]{1,64}$/.test(v) },
  BACKUP_NAS_DOMINIO: { group: 'backup', check: (v) => v === '' || /^[A-Za-z0-9._-]{1,64}$/.test(v) },
  BACKUP_FRECUENCIA: { group: 'backup', check: (v) => ['diaria', 'semanal', 'manual'].includes(v) },
  BACKUP_HORA: { group: 'backup', check: HHMM },
  BACKUP_GUARDAR: { group: 'backup', check: (v) => /^\d{1,3}$/.test(v) && +v >= 1 && +v <= 365 },
  BACKUP_CIFRAR: { group: 'backup', check: b01 },
};
// Qué pasos de install.sh aplican cada grupo de ajustes (vacío: no hace falta; el horario lo lee nodo-horario)
// node: el certificado se vuelve a emitir con el nombre nuevo (y reinicia las webs con SSL) y el panel lo muestra
const APPLY = { bitcoin: ['bitcoin'], monero: ['rpcproxy', 'panel'], node: ['ssl', 'panel'], red: ['tor', 'i2p', 'bitcoin', 'knots', 'monero', 'avisos', 'panel'], horario: [], precios: [], backup: ['backups'] };

// Comprobaciones entre ajustes del mismo grupo (con los valores que quedarían)
function crossCheck(group, v, secretsIn) {
  if (group === 'red') {
    if (v.TOR_ACTIVO === '0' && v.BITCOIN_TOR_ONLY === '1') return 'Sin Tor, Bitcoin no puede ir «solo por Tor».';
    if (v.TOR_ACTIVO === '0' && v.XMR_SYNC === 'tor') return 'Sin Tor, Monero no puede sincronizar por Tor.';
    if (v.TOR_ACTIVO === '0' && v.KNOTS_SYNC === 'tor' && readConf(['INSTALL_KNOTS']).INSTALL_KNOTS === '1') return 'Sin Tor, Bitcoin Knots no puede ir por Tor: elige «por internet».';
    if (v.TOR_ACTIVO === '0' && precioRed() === 'tor') return 'Sin Tor, los precios no se pueden pedir por Tor: cámbialo antes en Admin → Precios.';
    if (v.BITCOIN_PRIVATEBROADCAST === '1' && v.BITCOIN_TOR_ONLY !== '1') return 'El envío privado de transacciones necesita «solo por Tor».';
  }
  if (group === 'precios' && v.PRECIOS_RED === 'tor' && readConf(['TOR_ACTIVO']).TOR_ACTIVO === '0') return 'Tor está desactivado (Red → General): elige «Internet» o «No pedirlos».';
  if (group === 'precios' && !FP.leerLista(v.PRECIOS_FUENTES).length) return 'Deja al menos una fuente activa (o elige «No pedirlos»).';
  if (group === 'horario' && v.HORARIO === '1' && v.HORARIO_DESDE === v.HORARIO_HASTA) return 'La franja no puede empezar y acabar a la misma hora.';
  if (group === 'backup') {
    const d = v.BACKUP_DESTINO;
    if (d === 'carpeta' && !v.BACKUP_CARPETA) return 'Pon la carpeta de las copias.';
    if ((d === 'nfs' || d === 'smb') && (!v.BACKUP_NAS_SERVIDOR || !v.BACKUP_NAS_RECURSO)) return 'Pon el servidor y el recurso del NAS.';
    if (d === 'nfs' && !RUTA(v.BACKUP_NAS_RECURSO)) return 'En NFS el recurso es la carpeta exportada, p. ej. /volume1/backups.';
    if (d === 'smb' && RUTA(v.BACKUP_NAS_RECURSO)) return 'En SMB el recurso es el nombre compartido (p. ej. backups), sin / al principio.';
    if (d === 'smb' && !v.BACKUP_NAS_USUARIO) return 'Pon el usuario del NAS.';
    if (d === 'smb' && !secretsIn.BACKUP_SMB_PASS && !readSecret('BACKUP_SMB_PASS')) return 'Pon la contraseña del NAS.';
    if (d && v.BACKUP_CIFRAR === '1' && !secretsIn.BACKUP_PASS && !readSecret('BACKUP_PASS')) return 'Pon la frase de cifrado de las copias (o desactiva el cifrado).';
    if (d === 'carpeta' && chainDirs().some((c) => v.BACKUP_CARPETA === c || v.BACKUP_CARPETA.startsWith(`${c}/`))) return 'Las copias no pueden ir dentro de la carpeta de una cadena.';
  }
  return null;
}

// ---------- ~/.nodo-secretos (contraseñas que no van en nodo.conf) ----------
function readSecret(k) {
  try { const m = fs.readFileSync(SECRETOS, 'utf8').match(new RegExp(`^${k}=(.*)$`, 'm')); return m ? m[1] : ''; } catch { return ''; }
}
function writeSecrets(changes) {
  let txt = ''; try { txt = fs.readFileSync(SECRETOS, 'utf8'); } catch { /* nuevo */ }
  for (const [k, v] of Object.entries(changes)) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    txt = re.test(txt) ? txt.replace(re, () => `${k}=${v}`) : `${txt.replace(/\n?$/, txt ? '\n' : '')}${k}=${v}\n`;
  }
  const tmp = `${SECRETOS}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, txt, { mode: 0o600 });
  fs.renameSync(tmp, SECRETOS);
}

// Nombre del nodo: un nombre DNS (nodo.lan, cryptonode.casa…) o una IPv4
function validHost(v) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v.split('.').every((o) => +o <= 255);
  return v.length <= 253 && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(v) && !/^[0-9.]+$/.test(v);
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return null;
}
function i2pInstalled() { return readConf(['INSTALL_I2P']).INSTALL_I2P !== '0'; }

function validAllowIps(v) {
  if (v === '') return true;
  const parts = v.split(',');
  return parts.length <= 20 && parts.every((e) => {
    const m = e.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/);
    return m && m.slice(1, 5).every((o) => +o <= 255) && (m[5] === undefined || +m[5] <= 32);
  });
}

const CHAIN_KEYS = { bitcoin: ['BITCOIN_DIR', 'Bitcoin'], electrs: ['ELECTRS_DIR', 'electrs-db'], monero: ['MONERO_DIR', 'Monero'] };
function chainDir(c) {
  const v = readConf(['DATA_DIR', CHAIN_KEYS[c][0]]);
  const own = (v[CHAIN_KEYS[c][0]] || '').replace(/\/+$/, '');
  return own || `${(v.DATA_DIR || '/mnt/Blockchain').replace(/\/+$/, '')}/${CHAIN_KEYS[c][1]}`;
}
function chainDirs() { return Object.keys(CHAIN_KEYS).map(chainDir); }
// Bitcoin Knots (no está en CHAIN_KEYS: su carpeta se elige en Cadenas → Nodos, pero se puede mover o separar)
// Knots activado, o desactivado pero con su cadena aún en el disco (nodo.conf guarda sus carpetas)
function knotsConCarpetas(k) {
  if (k.INSTALL_KNOTS === '1') return true;
  const d = noSlash(k.KNOTS_DIR);
  return !!d && fs.existsSync(d);
}
function knotsDir() { return noSlash(readConf(['KNOTS_DIR']).KNOTS_DIR) || '/mnt/knots/Bitcoin'; }
// Carpetas de bloques aparte (BITCOIN_BLOCKSDIR / KNOTS_BLOCKSDIR)
function blocksDirs() { const v = readConf(['BITCOIN_BLOCKSDIR', 'KNOTS_BLOCKSDIR']); return [noSlash(v.BITCOIN_BLOCKSDIR), noSlash(v.KNOTS_BLOCKSDIR)].filter(Boolean); }
// Historial de precios (PRECIOS_DIR; por defecto DATA_DIR/precios): lo escribe el panel y se mueve en «Carpetas»
function precioDir() {
  const v = readConf(['DATA_DIR', 'PRECIOS_DIR']);
  return noSlash(v.PRECIOS_DIR) || `${noSlash(v.DATA_DIR) || '/mnt/Blockchain'}/precios`;
}

function readConf(keys = Object.keys(SETTINGS)) {
  const vals = {};
  for (const f of [path.join(REPO, 'nodo.conf.example'), CONF]) {
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && keys.includes(m[1])) vals[m[1]] = m[2].trim();
    }
  }
  return vals;
}

function writeConf(changes) {
  let txt = fs.readFileSync(CONF, 'utf8');
  for (const [k, v] of Object.entries(changes)) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    txt = re.test(txt) ? txt.replace(re, () => `${k}=${v}`) : `${txt.replace(/\n?$/, '\n')}${k}=${v}\n`;
  }
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  fs.copyFileSync(CONF, `${CONF}.bak-${stamp.slice(0, 8)}-${stamp.slice(8)}`);
  const tmp = `${CONF}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, txt, { mode: fs.statSync(CONF).mode & 0o777 });
  fs.renameSync(tmp, CONF);
}

// ---------- tareas (install.sh en segundo plano, como unidad de systemd aparte) ----------
// Se guarda en disco: aplicar ajustes de Monero reinicia el propio panel
const JOB_FILE = path.join(HOME, '.cache', 'nodo-admin-tarea.json');
// Copia de la salida de cada tarea en un archivo: si el journal del usuario no la guarda (o ya la ha rotado),
// se lee de ahí. Se guardan las últimas 10.
const JOB_LOGS = path.join(HOME, '.cache', 'nodo-admin-tareas');
const jobLogFile = (unit) => path.join(JOB_LOGS, `${unit}.log`);
let job = (() => { try { return JSON.parse(fs.readFileSync(JOB_FILE, 'utf8')); } catch { return null; } })(); // { unit, steps, started }

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr || err.message).toString().trim().split('\n')[0]), { stdout: String(stdout || '') }));
      resolve(stdout.toString());
    });
  });
}

// Ojo: no se pregunta a systemd por la unidad por su nombre ("systemctl show"): cuando la tarea acaba,
// systemd la borra y cada consulta le hace intentar cargarla otra vez y llenar el journal de avisos.
// Se mira el log (journalctl no carga unidades) y, si aún no ha acabado, la lista de unidades cargadas.
async function jobState() {
  if (!job) return null;
  // Marcada con error porque el journal no tenía el final, pero el archivo dice que acabó bien: se corrige
  if (job.done && !job.done.ok && !job.done.revisada) {
    job.done.revisada = true;
    try {
      const f = fs.readFileSync(jobLogFile(job.unit), 'utf8');
      if (/^nodo-admin: fin 0$/m.test(f)) {
        job.done = { ok: true, revisada: true, log: f.split('\n').slice(-400).join('\n').replace(/^nodo-admin: fin \d+\n?/m, '').replace(/\x1b\[[0-9;?]*[A-La-ln-z]/g, '').replace(/\r/g, '') };
      }
    } catch { /* sin copia */ }
    saveJob();
  }
  if (job.done) return { unit: job.unit, steps: job.steps, started: job.started, running: false, finished: true, ...job.done };
  let log = '';
  try { log = await run('journalctl', ['--user', '-u', job.unit, '-o', 'cat', '--no-pager', '-n', '400']); } catch { /* sin log */ }
  // Fuera los mensajes del propio systemd sobre la unidad temporal ("Started …", "Failed to open …/transient/…")
  log = log.split('\n').filter((l) => !l.startsWith(`${job.unit}.service:`) && !/^(Started|Finished|Stopped) nodo-admin-/.test(l) && !/^\S*\[systemd-run\]/.test(l)).join('\n');
  // La copia en archivo (últimas 400 líneas) manda si el journal no tiene salida o no tiene la línea de fin: el
  // journal del usuario puede perder líneas o guardarlas tarde (p. ej. cuando la tarea reinicia el propio panel)
  const finRe = /^nodo-admin: fin \d+$/m;
  if (!log.replace(finRe, '').trim() || !finRe.test(log)) {
    try { const f = fs.readFileSync(jobLogFile(job.unit), 'utf8').split('\n').slice(-400).join('\n'); if (f.trim() && (finRe.test(f) || !log.trim())) log = f; } catch { /* sin copia */ }
  }
  // El envoltorio escribe "nodo-admin: fin <código>" al acabar install.sh
  const fin = log.match(/^nodo-admin: fin (\d+)$/m);
  // Se guardan los colores (\e[…m) para pintarlos en la página; fuera el resto de secuencias de terminal
  log = log.replace(/^nodo-admin: fin \d+\n?/m, '').replace(/\x1b\[[0-9;?]*[A-La-ln-z]/g, '').replace(/\r/g, '');
  let running = false;
  if (!fin) {
    try { running = (await run('systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', `${job.unit}.service`])).trim() !== ''; } catch { /* nada */ }
  }
  if (!fin && !running && !job.checkedAgain) {
    // Puede que el journal aún no haya guardado las últimas líneas: se mira otra vez en la siguiente consulta
    job.checkedAgain = true;
    return { unit: job.unit, steps: job.steps, started: job.started, running: true, finished: false, ok: false, log };
  }
  if (fin || !running) {
    // Terminada: se guarda el resultado y no se vuelve a consultar
    job.done = { ok: !!fin && fin[1] === '0', log: fin ? log : `${log}\n(la tarea terminó sin acabar install.sh)`.trim() };
    saveJob();
    return jobState();
  }
  return { unit: job.unit, steps: job.steps, started: job.started, running: true, finished: false, ok: false, log };
}

function saveJob() {
  try { fs.mkdirSync(path.dirname(JOB_FILE), { recursive: true }); fs.writeFileSync(JOB_FILE, JSON.stringify(job)); } catch { /* solo se pierde el seguimiento */ }
}

async function busy() {
  if (!job) return false;
  const s = await jobState();
  return !!(s && s.running);
}

// Tarea en segundo plano: un programa fijo (install.sh o una herramienta de ~/.local/bin) con argumentos ya validados
async function startTask(label, prog, args) {
  if (await busy()) throw Object.assign(new Error('Ya hay una tarea en marcha: espera a que termine.'), { status: 409 });
  const unit = `nodo-admin-${Date.now()}`;
  try {
    fs.mkdirSync(JOB_LOGS, { recursive: true });
    const viejos = fs.readdirSync(JOB_LOGS).filter((f) => /^nodo-admin-\d+\.log$/.test(f)).sort();
    for (const f of viejos.slice(0, Math.max(0, viejos.length - 9))) fs.rmSync(path.join(JOB_LOGS, f), { force: true });
  } catch { /* sin copia en archivo: queda el journal */ }
  // La salida va al journal y, con tee, también al archivo ($0); con pipefail el código es el de la herramienta.
  // Ojo: systemd sustituye $NOMBRE y ${NOMBRE} en la orden, así que aquí solo valen $0, $@ y $?
  await run('systemd-run', ['--user', `--unit=${unit}`, '--collect', '--quiet', `--property=WorkingDirectory=${REPO}`,
    `--setenv=NODO_REPO=${REPO}`, '--setenv=NODO_WEB=0', '--setenv=NODO_COLOR=1',
    '/bin/bash', '-c', 'set -o pipefail; exec 3>>"$0" || exec 3>/dev/null; "$@" 2>&1 | tee -a /dev/fd/3; echo "nodo-admin: fin $?" | tee -a /dev/fd/3',
    jobLogFile(unit), prog, ...args]);
  job = { unit, steps: [label], started: Date.now() };
  saveJob();
  return job;
}
// Con bash (como nodo-actualizar): funciona aunque install.sh haya perdido el permiso de ejecución
const startJob = (steps) => startTask(`./install.sh ${steps.join(' ')}`, '/bin/bash', [path.join(REPO, 'install.sh'), ...steps]);

// ---------- red, horario, copias, cadenas ----------
async function netState() {
  try { return JSON.parse(await run(path.join(BIN, 'nodo-horario'), ['estado'], 10000)); } catch { return null; }
}

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

// Desde dónde actualiza nodo-actualizar: GitHub (por defecto) o un Forgejo/Gitea de la red local. Solo en el nodo.
const ORIGEN_FILE = path.join(HOME, '.config', 'nodo-cripto', 'actualizar-origen.json');
const URL_GIT = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~-]+)+\/?$/;
function leerOrigen() {
  const j = readJson(ORIGEN_FILE) || {};
  return { origen: j.origen === 'forgejo' ? 'forgejo' : 'github', forgejo: typeof j.forgejo === 'string' ? j.forgejo : '' };
}
function guardarOrigen(o) {
  fs.mkdirSync(path.dirname(ORIGEN_FILE), { recursive: true });
  const tmp = `${ORIGEN_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
  fs.renameSync(tmp, ORIGEN_FILE);
}

let helperCache = null;
async function helperOk() {
  if (helperCache && Date.now() - helperCache.at < 60000) return helperCache.ok;
  let ok = false;
  if (fs.existsSync(HELPER)) { try { await run('sudo', ['-n', '-l', HELPER], 5000); ok = true; } catch { ok = false; } }
  helperCache = { ok, at: Date.now() };
  return ok;
}

let containerCache = null;
async function inContainer() {
  if (containerCache !== null) return containerCache;
  let v = '';
  try { v = (await run('systemd-detect-virt', ['-c'], 3000)).trim(); } catch (e) { v = 'none'; }
  containerCache = !!v && v !== 'none';
  return containerCache;
}

async function dfInfo(dir) {
  // El sistema de archivos de la carpeta (o de la primera carpeta que exista hacia arriba)
  let d = dir;
  while (d !== '/' && !fs.existsSync(d)) d = path.dirname(d);
  try {
    const out = (await run('df', ['-B1', '--output=target,size,avail', d], 5000)).trim().split('\n')[1].trim().split(/\s+/);
    return { mount: out[0], total: +out[1], free: +out[2] };
  } catch { return null; }
}

const sizeCache = new Map(); // carpeta -> { bytes, at }
async function dirSize(dir) {
  const c = sizeCache.get(dir);
  if (c && Date.now() - c.at < 10 * 60 * 1000) return c.bytes;
  try {
    const bytes = +(await run('du', ['-sb', dir], 180000)).split('\t')[0];
    sizeCache.set(dir, { bytes, at: Date.now() });
    return bytes;
  } catch { return null; }
}

function hasChain(c, dir) {
  try {
    if (c === 'bitcoin') return fs.existsSync(path.join(dir, 'chainstate'));
    if (c === 'monero') return fs.statSync(path.join(dir, 'lmdb', 'data.mdb')).size > 0;
    return fs.readdirSync(dir).some((f) => { try { return fs.statSync(path.join(dir, f)).isDirectory() && fs.readdirSync(path.join(dir, f)).length > 0; } catch { return false; } });
  } catch { return false; }
}

async function chainsState() {
  const chains = [];
  for (const c of Object.keys(CHAIN_KEYS)) {
    const dir = chainDir(c);
    const exists = fs.existsSync(dir);
    chains.push({ id: c, dir, exists, has: exists && hasChain(c, dir), bytes: exists ? await dirSize(dir) : null, fs: await dfInfo(dir) });
  }
  const blocks = noSlash(readConf(['BITCOIN_BLOCKSDIR']).BITCOIN_BLOCKSDIR) || '';
  // Bloques de Bitcoin Core aparte, Bitcoin Knots y Ethereum (este, solo para ver tamaño y espacio libre: va en su LXC)
  const extra = [];
  if (blocks) {
    const exists = fs.existsSync(blocks);
    extra.push({ id: 'bitcoin-bloques', dir: blocks, exists, has: exists && fs.existsSync(path.join(blocks, 'blocks')), bytes: exists ? await dirSize(blocks) : null, fs: await dfInfo(blocks) });
  }
  const k = readConf(['INSTALL_KNOTS', 'KNOTS_DIR', 'KNOTS_ELECTRS_DIR', 'KNOTS_EXPLORADOR', 'KNOTS_BLOCKSDIR']);
  // Con Knots desactivado sus carpetas siguen saliendo si existen (para ver cuánto ocupan y moverlas con él parado)
  if (knotsConCarpetas(k)) {
    const kb = noSlash(k.KNOTS_BLOCKSDIR);
    const dirs = [['knots', noSlash(k.KNOTS_DIR) || '/mnt/knots/Bitcoin', 'bitcoin'], ...(kb ? [['knots-bloques', kb, 'bloques']] : []),
      ['knots-electrs', noSlash(k.KNOTS_ELECTRS_DIR) || '/mnt/knots/electrs-db', 'electrs']];
    for (const [id, dir, tipo] of dirs) {
      const exists = fs.existsSync(dir);
      const has = exists && (tipo === 'bloques' ? fs.existsSync(path.join(dir, 'blocks')) : hasChain(tipo, dir));
      // electrs de Knots: solo si está activado o su carpeta tiene un índice (una carpeta vacía no cuenta)
      if (id === 'knots-electrs' && k.KNOTS_EXPLORADOR !== '1' && !has) continue;
      if (k.INSTALL_KNOTS !== '1' && !has) continue;
      extra.push({ id, dir, exists, has, bytes: exists ? await dirSize(dir) : null, fs: await dfInfo(dir) });
    }
  }
  {
    const dir = precioDir(), exists = fs.existsSync(dir);
    let has = false;
    try { has = exists && fs.readdirSync(dir).length > 0; } catch { /* sin permiso */ }
    extra.push({ id: 'precios', dir, exists, has, bytes: exists ? await dirSize(dir) : null, fs: await dfInfo(dir) });
  }
  if (eth.instalado()) {
    try {
      for (const c of await eth.carpetas()) {
        extra.push({ id: `eth-${c.id}`, dir: c.path, exists: true, has: c.bytes > 0, bytes: c.bytes, remoto: true,
          fs: { mount: c.mount, total: c.total, free: c.free } });
      }
    } catch (e) { extra.push({ id: 'eth', error: e.message, remoto: true }); }
  }
  return { chains, extra, mounts: await mountList(), blocksDir: blocks, knots: k.INSTALL_KNOTS === '1', knotsBlocksDir: noSlash(k.KNOTS_BLOCKSDIR) || '' };
}

// Discos montados donde podría ir una cadena (para sugerir destinos)
async function mountList() {
  const seen = new Set(); const mounts = [];
  let txt = ''; try { txt = fs.readFileSync('/proc/self/mounts', 'utf8'); } catch { /* nada */ }
  for (const line of txt.split('\n')) {
    const [, target, type] = line.split(' ');
    if (!target || !/^(ext[234]|xfs|btrfs|zfs|f2fs|nfs4?|cifs|fuseblk)$/.test(type)) continue;
    const t = target.replace(/\\040/g, ' ');
    if (!(t === '/' || /^\/(mnt|media|srv)\//.test(t)) || seen.has(t)) continue;
    seen.add(t);
    const info = await dfInfo(t);
    let writable = false; try { fs.accessSync(t, fs.constants.W_OK); writable = true; } catch { /* no */ }
    if (info) mounts.push({ path: t, type, total: info.total, free: info.free, writable, system: t === '/' });
  }
  return mounts;
}

// ---------- nodos: activar, configurar y desactivar Bitcoin Knots y Monero ----------
// Se cambia nodo.conf y se aplica con install.sh, que al desactivar para y quita sus servicios (las cadenas se quedan).
// Política del mempool de Knots (bitcoin.conf). Vacío = lo que trae Knots por defecto.
const KNOTS_POLICY = {
  datacarrier: { key: 'KNOTS_DATACARRIER', ok: (v) => /^[01]$/.test(v) },
  datacarriersize: { key: 'KNOTS_DATACARRIERSIZE', ok: (v) => /^\d{1,6}$/.test(v) },
  rejectparasites: { key: 'KNOTS_REJECTPARASITES', ok: (v) => /^[01]$/.test(v) },
  permitbaremultisig: { key: 'KNOTS_BAREMULTISIG', ok: (v) => /^[01]$/.test(v) },
  maxmempool: { key: 'KNOTS_MAXMEMPOOL', ok: (v) => /^\d{1,5}$/.test(v) && +v >= 5 },
};
const NODE_KEYS = ['INSTALL_BITCOIN', 'INSTALL_ELECTRS', 'INSTALL_MEMPOOL', 'INSTALL_KNOTS', 'KNOTS_DIR', 'KNOTS_ELECTRS_DIR', 'KNOTS_DBCACHE',
  'KNOTS_SYNC', 'KNOTS_VERSION', 'KNOTS_EXPLORADOR', 'TOR_ACTIVO', 'INSTALL_MONERO', 'MONERO_PRUNE', 'INSTALL_XMR_EXPLORER', 'INSTALL_MONERO_RPC_PROXY', 'INSTALL_I2P', 'BITCOIN_BLOCKSDIR',
  'KNOTS_BLOCKSDIR', 'BITCOIN_TOR_ONLY', 'XMR_SYNC', ...Object.values(KNOTS_POLICY).map((p) => p.key)];
const NODE_STEPS = { bitcoin: ['tor', 'bitcoin', 'knots', 'electrs', 'mempool', 'panel'], knots: ['knots', 'electrs', 'mempool', 'panel'], monero: ['tor', 'i2p', 'monero', 'rpcproxy', 'explorador', 'mempool', 'panel'] };
const NEED_GB = { knots: 950, knotsElectrs: 600, moneroPruned: 140, moneroFull: 300 };
const noSlash = (v) => String(v || '').replace(/\/+$/, '');
const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

// ¿La cadena de Monero de esa carpeta está podada? (lo dice el bitmonero.conf que deja install.sh)
function moneroPruned(dir) {
  try { return /^\s*prune-blockchain\s*=\s*1/m.test(fs.readFileSync(path.join(dir, 'bitmonero.conf'), 'utf8')); } catch { return null; }
}
// ¿Existe ya la base de datos de mempool de Knots? (con el usuario y la contraseña de mempool)
function dbExists(db) {
  const pass = readSecret('DB_PASS');
  if (!pass) return Promise.resolve(false);
  return new Promise((resolve) => execFile('mariadb', ['-u', 'mempool', '-h', '127.0.0.1', '-e', `USE \`${db}\``],
    { timeout: 5000, env: { ...process.env, MYSQL_PWD: pass } }, (err) => resolve(!err)));
}
// El ayudante de root sabe crear esa base de datos (versión nueva, instalada con ./install.sh sistema)
async function helperDb() {
  try { return fs.readFileSync(HELPER, 'utf8').includes('mempool-db-knots') && await helperOk(); } catch { return false; }
}

async function nodesState() {
  const c = readConf(NODE_KEYS);
  const kd = noSlash(c.KNOTS_DIR) || '/mnt/knots/Bitcoin', ke = noSlash(c.KNOTS_ELECTRS_DIR) || '/mnt/knots/electrs-db';
  const md = chainDir('monero');
  const web = c.INSTALL_MEMPOOL !== '0' && c.INSTALL_ELECTRS !== '0';
  const kweb = web && c.KNOTS_EXPLORADOR === '1';   // electrs y mempool de Knots (los de la cadena BLAKE2b)
  return {
    bitcoin: { enabled: c.INSTALL_BITCOIN !== '0', dir: chainDir('bitcoin'), electrs: c.INSTALL_ELECTRS !== '0', mempool: web, has: hasChain('bitcoin', chainDir('bitcoin')),
      blocksDir: noSlash(c.BITCOIN_BLOCKSDIR) || '', torOnly: c.TOR_ACTIVO !== '0' && c.BITCOIN_TOR_ONLY !== '0' },
    knots: { enabled: c.INSTALL_KNOTS === '1', dir: kd, electrsDir: ke, base: path.dirname(kd), dbcache: c.KNOTS_DBCACHE || '2048',
      blocksDir: noSlash(c.KNOTS_BLOCKSDIR) || '', sync: c.KNOTS_SYNC || 'tor', version: c.KNOTS_VERSION || '', web: kweb, webPossible: web, has: hasChain('bitcoin', kd), fs: await dfInfo(kd),
      policy: Object.fromEntries(Object.entries(KNOTS_POLICY).map(([k, p]) => [k, c[p.key] || ''])), electrsHas: hasChain('electrs', ke),
      dbReady: kweb ? await dbExists('mempool_knots') : true, helperDb: await helperDb(), tor: c.TOR_ACTIVO !== '0' },
    monero: { enabled: c.INSTALL_MONERO !== '0', dir: md, prune: c.MONERO_PRUNE || '1', explorer: c.INSTALL_XMR_EXPLORER !== '0',
      rpcproxy: c.INSTALL_MONERO_RPC_PROXY !== '0', sync: c.TOR_ACTIVO !== '0' && (c.XMR_SYNC || 'tor') === 'tor' ? 'tor' : 'internet', has: hasChain('monero', md), pruned: moneroPruned(md), fs: await dfInfo(md) },
    mounts: await mountList(),
    maxDbcache: Math.min(16384, Math.floor(os.totalmem() / 1048576 / 2)),
    need: NEED_GB,
  };
}

// Devuelve { changes, aviso } o { error }
async function nodeChanges(b) {
  const st = await nodesState();
  const { nodo, accion } = b;
  if (!['bitcoin', 'knots', 'monero'].includes(nodo)) return { error: 'Nodo no válido.' };
  const n = st[nodo];
  if (!['activar', 'guardar', 'desactivar'].includes(accion)) return { error: 'Acción no válida.' };
  // Bitcoin Core: solo activar o desactivar (su carpeta se cambia en «Carpetas»)
  if (nodo === 'bitcoin') {
    if (accion === 'guardar') return { error: 'Acción no válida.' };
    if (accion === 'desactivar') {
      if (!n.enabled) return { error: 'Ya está desactivado.' };
      if (st.knots.enabled && st.knots.sync === 'local') return { error: 'Knots está sincronizando desde tu Bitcoin Core: cámbialo antes a «por internet» o «por Tor».' };
      return { changes: { INSTALL_BITCOIN: '0' }, aviso: `Se paran y se quitan Bitcoin Core, su electrs y el explorador /btc/. La cadena se queda en ${n.dir}: si lo vuelves a activar, sigue desde ahí.` };
    }
    if (n.enabled) return { error: 'Ya está activado.' };
    return { changes: { INSTALL_BITCOIN: '1' }, aviso: n.has ? `Sigue desde la cadena que hay en ${n.dir}.` : `En ${n.dir} no hay cadena: se descargará desde cero (unos 800 GB).` };
  }
  if (accion === 'desactivar') {
    if (!n.enabled) return { error: 'Ya está desactivado.' };
    return { changes: { [nodo === 'knots' ? 'INSTALL_KNOTS' : 'INSTALL_MONERO']: '0' },
      aviso: `Se paran y se quitan sus servicios. La cadena se queda en ${n.dir}: si la vuelves a activar con esa carpeta, sigue desde ahí.` };
  }
  if (accion === 'activar' && n.enabled) return { error: 'Ya está activado.' };
  if (accion === 'guardar' && !n.enabled) return { error: 'Primero actívalo.' };
  const blocks = noSlash(readConf(['BITCOIN_BLOCKSDIR']).BITCOIN_BLOCKSDIR);
  const avisos = [];
  const libre = async (dir, gb) => { const f = await dfInfo(dir); if (f && f.free < gb * 1e9) avisos.push(`En ese disco quedan ${Math.round(f.free / 1e9)} GB libres y hacen falta unos ${gb} GB.`); };

  if (nodo === 'knots') {
    const base = noSlash(String(b.carpeta || '').trim());
    if (!RUTA(base)) return { error: 'Pon una ruta absoluta sin espacios (p. ej. /mnt/disco2/knots).' };
    const kd = `${base}/Bitcoin`;
    // El índice del electrs se queda donde esté (se puede haber movido en «Carpetas») si no cambia la carpeta de Knots,
    // también al volver a activarlo: nodo.conf guarda KNOTS_ELECTRS_DIR aunque Knots esté desactivado
    const ke = kd === n.dir ? n.electrsDir : `${base}/electrs-db`;
    const otras = [...(st.bitcoin.enabled ? [chainDir('bitcoin'), chainDir('electrs')] : []), ...(st.monero.enabled ? [st.monero.dir] : []), blocks].filter(Boolean);
    for (const o of otras) if (overlaps(kd, o) || overlaps(ke, o) || overlaps(base, o)) return { error: `Se solapa con ${o}: Knots necesita su propia carpeta.` };
    if (!['internet', 'tor'].includes(b.sync)) return { error: 'Elige por dónde sincroniza.' };
    if (b.sync === 'tor' && !n.tor) return { error: 'Tor está desactivado (Admin → Red): elige «por internet» o activa Tor.' };
    const db = String(b.dbcache || '');
    if (!/^\d{3,5}$/.test(db) || +db < 300 || +db > st.maxDbcache) return { error: `La caché tiene que estar entre 300 y ${st.maxDbcache} MB.` };
    if (n.enabled && kd !== n.dir && n.has) return { error: `La cadena de Knots ya tiene datos en ${n.dir}: no se cambia de carpeta desde aquí (cópiala tú a la nueva con Knots parado, o desactívalo y actívalo con la carpeta nueva para empezar de cero).` };
    const exp = String(b.explorador ?? (n.web ? '1' : '0'));
    if (!['0', '1'].includes(exp)) return { error: 'Valores no válidos.' };
    if (exp === '1' && !n.webPossible) return { error: 'El explorador de Knots necesita electrs y mempool activados en nodo.conf (INSTALL_ELECTRS=1, INSTALL_MEMPOOL=1).' };
    if (exp === '1' && !(await dbExists('mempool_knots')) && !n.helperDb) return { error: 'El explorador de Knots necesita su base de datos y crearla pide permisos de root. Una sola vez, en una terminal del nodo: cd ~/nodo-cripto && ./install.sh sistema   (instala el ayudante nuevo del panel). Después vuelve aquí.' };
    const pol = {};
    for (const [k, p] of Object.entries(KNOTS_POLICY)) {
      const v = String((b.politica || {})[k] ?? n.policy[k] ?? '').trim();
      if (v !== '' && !p.ok(v)) return { error: `Valor no válido en la política del mempool (${k}).` };
      pol[p.key] = v;
    }
    if (!n.enabled && !hasChain('bitcoin', kd)) await libre(base, NEED_GB.knots);
    if (exp === '1' && !n.web && !hasChain('electrs', ke)) {
      await libre(path.dirname(ke), NEED_GB.knotsElectrs);
      avisos.push('La primera vez se compilan su electrs y su mempool (puede tardar una hora) y el electrs indexa la cadena cuando Knots termine de sincronizar (días, en un disco duro).');
    }
    return { changes: { INSTALL_KNOTS: '1', KNOTS_DIR: kd, KNOTS_ELECTRS_DIR: ke, KNOTS_SYNC: b.sync, KNOTS_DBCACHE: db, KNOTS_EXPLORADOR: exp, ...pol }, aviso: avisos.join(' ') };
  }

  // Monero
  const dir = noSlash(String(b.carpeta || '').trim());
  if (!RUTA(dir)) return { error: 'Pon una ruta absoluta sin espacios (p. ej. /mnt/disco2/Monero).' };
  if (!['0', '1'].includes(b.prune) || !['0', '1'].includes(b.explorer) || !['0', '1'].includes(b.rpcproxy)) return { error: 'Valores no válidos.' };
  const otras = [chainDir('bitcoin'), chainDir('electrs'), ...(st.knots.enabled ? [st.knots.dir, st.knots.electrsDir] : []), blocks].filter(Boolean);
  for (const o of otras) if (overlaps(dir, o)) return { error: `Se solapa con ${o}: Monero necesita su propia carpeta.` };
  const tiene = hasChain('monero', dir);
  const podada = tiene ? moneroPruned(dir) : null;
  if (podada !== null && String(+podada) !== b.prune) {
    return { error: `En ${dir} hay una cadena de Monero ${podada ? 'podada' : 'completa'}: una cadena podada no se puede convertir en completa (ni al revés). Elige una carpeta vacía y se descargará de nuevo.` };
  }
  if (n.enabled && dir !== n.dir && n.has) avisos.push(`La cadena de ahora se queda en ${n.dir}: bórrala cuando ya no la necesites.`);
  if (!tiene) {
    avisos.push(`Monero descargará la cadena ${b.prune === '1' ? 'podada' : 'completa'} desde cero en ${dir}: tarda días, y mientras tanto el explorador no estará al día.`);
    await libre(dir, b.prune === '1' ? NEED_GB.moneroPruned : NEED_GB.moneroFull);
  }
  return { changes: { INSTALL_MONERO: '1', MONERO_DIR: dir, MONERO_PRUNE: b.prune, INSTALL_XMR_EXPLORER: b.explorer, INSTALL_MONERO_RPC_PROXY: b.rpcproxy }, aviso: avisos.join(' ') };
}

// Servicios de los nodos y la web de los exploradores, en orden de parada
const NODES_STOP_ORDER = ['mempool-frontend', 'mempool-backend', 'mempool-knots-backend', 'xmr-explorer', 'electrs', 'electrs-knots', 'bitcoind', 'bitcoind-knots', 'monerod'];
// «Todo excepto el panel»: también la web de los exploradores, las webs con SSL, el proxy RPC de Monero, Tor e I2P
const ALL_STOP_ORDER = ['mempool-frontend', 'mempool-backend', 'mempool-knots-backend', 'xmr-explorer-ssl', 'xmr-explorer', 'electrs-ssl', 'electrs', 'electrs-knots-ssl', 'electrs-knots', 'monero-rpc-auth', 'bitcoind', 'bitcoind-knots', 'monerod', 'i2pd-nodo', 'tor-nodo'];

// Parar / arrancar un grupo: lo que se para queda marcado como parado a propósito (sin avisos por SimpleX
// ni tarjeta en la web de los exploradores) hasta que se arranque
async function grupoAccion(services, grupo, action) {
  const stop = action === 'stop';
  const pl = parados.plan(grupo, stop, (u) => services.some(([id]) => id === u) && !NO_STOP.has(u));
  if (!pl) return null;
  if (pl.g.eth) {
    if (!eth.instalado()) return { unidades: [] };
    // Con el LXC apagado o sin contestar, «Parar» solo lo marca como parado a propósito (sin avisos)
    const fuera = !!(eth.snapshot() || {}).error;
    parados.marcar(pl.unidades, stop, fuera);
    if (!fuera) await eth.todos(stop);
    return { unidades: pl.unidades };
  }
  const list = stop ? pl.unidades : await enabledOnly(pl.unidades);
  parados.marcar(stop ? list : pl.unidades, stop);
  if (list.length) await run('systemctl', ['--user', '--no-block', stop ? 'stop' : 'start', ...list.map((u) => `${u}.service`)]);
  return { unidades: list };
}

// Solo se arrancan los servicios activados (p. ej. Tor no, si está desactivado en Red)
async function enabledOnly(units) {
  if (!units.length) return [];
  let out = '';
  try { out = await run('systemctl', ['--user', 'is-enabled', ...units.map((u) => `${u}.service`)]); } catch (e) { out = e.stdout || ''; }
  const st = out.trim().split('\n');
  return st.length === units.length ? units.filter((u, i) => st[i].trim() === 'enabled') : units;
}

let redTestRunning = false;

// ---------- peticiones ----------
function send(res, status, obj, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 4096) { reject(Object.assign(new Error('demasiado grande'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(Object.assign(new Error('JSON no válido'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// Contra peticiones lanzadas desde otras webs: las de escritura llevan una cabecera propia (otra web no
// puede ponerla sin permiso CORS, que aquí no se da), la cookie es SameSite=Strict y se mira Sec-Fetch-Site.
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  return req.headers['x-nodo-admin'] === '1' && (!site || site === 'same-origin');
}

async function handle(req, res, url, services) {
  try {
    const route = url.slice('/api/admin/'.length);
    if (req.method === 'GET' && route === 'session') {
      return send(res, 200, { configured: !!readHash(), auth: !!session(req), repo: !!REPO && fs.existsSync(CONF) });
    }
    if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'Petición rechazada (origen).' });

    if (req.method === 'POST' && route === 'login') {
      const now = Date.now();
      failures = failures.filter((t) => now - t < FAIL_WINDOW_MS);
      if (failures.length >= FAIL_MAX) {
        const wait = Math.ceil((failures[0] + FAIL_WINDOW_MS - now) / 60000);
        return send(res, 429, { error: `Demasiados intentos fallidos. Prueba dentro de ${wait} min.` });
      }
      if (!readHash()) return send(res, 409, { error: 'Aún no hay contraseña: ejecuta ./install.sh admin en el nodo.' });
      const { password } = await readBody(req);
      if (!(await checkPassword(password))) {
        failures.push(now);
        await new Promise((r) => setTimeout(r, 1000));
        return send(res, 401, { error: 'Contraseña incorrecta.' });
      }
      failures = [];
      const token = crypto.randomBytes(32).toString('base64url');
      for (const [h, v] of sessions) if (!sessionValid(v, now)) sessions.delete(h);
      sessions.set(tokHash(token), { created: now, seen: now });
      saveSessions();
      return send(res, 200, { ok: true }, {
        'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_MS / 1000}`,
      });
    }

    const token = session(req);
    if (!token) return send(res, 401, { error: 'Sesión caducada: vuelve a entrar.' });

    if (req.method === 'POST' && route === 'logout') {
      sessions.delete(tokHash(token));
      saveSessions();
      return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }

    if (req.method === 'GET' && route === 'state') {
      return send(res, 200, {
        settings: CONF && fs.existsSync(CONF) ? readConf() : null,
        maxDbcache: Math.min(16384, Math.floor(os.totalmem() / 1048576 / 2)),
        ramMb: Math.round(os.totalmem() / 1048576),
        i2p: CONF && fs.existsSync(CONF) ? i2pInstalled() : true,
        lanIp: lanIp(),
        enabled: (() => { const c = readConf(['INSTALL_BITCOIN', 'INSTALL_KNOTS', 'INSTALL_MONERO']); return { bitcoin: c.INSTALL_BITCOIN !== '0', knots: c.INSTALL_KNOTS === '1', monero: c.INSTALL_MONERO !== '0' }; })(),
        services: services.map(([id, name]) => ({ id, name, canStop: !NO_STOP.has(id) })),
        grupos: parados.GRUPOS.map((g) => ({ id: g.id, nombre: g.nombre, unidades: g.unidades, eth: !!g.eth, sinGrupo: !!g.sinGrupo })),
        parados: parados.lista(),
        job: await jobState(),
        net: await netState(),
        backup: readJson(path.join(CACHE, 'backup.json')),
        updates: readJson(path.join(CACHE, 'actualizaciones.json')),
        updOrigen: leerOrigen(),
        secrets: { BACKUP_PASS: !!readSecret('BACKUP_PASS'), BACKUP_SMB_PASS: !!readSecret('BACKUP_SMB_PASS') },
        helper: await helperOk(),
        container: await inContainer(),
        tools: fs.existsSync(path.join(BIN, 'nodo-horario')) && fs.existsSync(path.join(BIN, 'nodo-backup')) && fs.existsSync(path.join(BIN, 'nodo-cadena')) && fs.existsSync(path.join(BIN, 'nodo-actualizar')),
      });
    }

    if (req.method === 'POST' && route === 'service') {
      const { unit, action } = await readBody(req);
      if (!services.some(([u]) => u === unit)) return send(res, 400, { error: 'Servicio desconocido.' });
      if (!['restart', 'stop', 'start'].includes(action)) return send(res, 400, { error: 'Acción no válida.' });
      if (action === 'stop' && NO_STOP.has(unit)) return send(res, 400, { error: 'Este servicio no se puede parar desde el panel.' });
      // Parar el nodo de un grupo (Bitcoin Core, electrs, Knots, Monero) para también lo que depende de él
      const g = parados.grupoDe(unit);
      if (action === 'stop' && g && g.principal === unit) return send(res, 200, { ok: true, ...(await grupoAccion(services, g.id, 'stop')) });
      if (action === 'stop') parados.marcar([unit], true); else parados.marcar([unit], false);
      await run('systemctl', ['--user', '--no-block', action, `${unit}.service`]);
      return send(res, 200, { ok: true });
    }

    // Un grupo de servicios a la vez (Admin → Servicios): Bitcoin Core, Electrum, Knots, Monero, Ethereum
    if (req.method === 'POST' && route === 'grupo') {
      const { grupo, action } = await readBody(req);
      if (!['stop', 'start'].includes(action)) return send(res, 400, { error: 'Acción no válida.' });
      const r = await grupoAccion(services, grupo, action);
      if (!r) return send(res, 400, { error: 'Grupo desconocido.' });
      return send(res, 200, { ok: true, ...r });
    }

    if (req.method === 'POST' && route === 'settings') {
      if (!CONF || !fs.existsSync(CONF)) return send(res, 409, { error: 'No encuentro nodo.conf (NODO_REPO).' });
      const { group, values, secrets: secretsIn = {} } = await readBody(req);
      if (!APPLY[group] || typeof values !== 'object' || !values || typeof secretsIn !== 'object' || !secretsIn) return send(res, 400, { error: 'Grupo no válido.' });
      const changes = {};
      for (const [k, v] of Object.entries(values)) {
        const s = SETTINGS[k];
        const val = k === 'ALLOW_IPS' ? String(v).replace(/\s+/g, '') : String(v).trim(); // en la lista de IPs sobran los espacios
        if (!s || s.group !== group) return send(res, 400, { error: `Ajuste no permitido: ${k}` });
        if (!s.check(val)) return send(res, 400, { error: `Valor no válido para ${k}: ${val}` });
        changes[k] = val;
      }
      // Contraseñas del grupo de copias (van a ~/.nodo-secretos, nunca a nodo.conf)
      const sec = {};
      for (const [k, v] of Object.entries(secretsIn)) {
        if (group !== 'backup' || !['BACKUP_PASS', 'BACKUP_SMB_PASS'].includes(k)) return send(res, 400, { error: `Ajuste no permitido: ${k}` });
        if (v === '' || v == null) continue;
        if (typeof v !== 'string' || /[\r\n]/.test(v) || v.length > 256) return send(res, 400, { error: `Valor no válido para ${k}` });
        if (k === 'BACKUP_PASS' && v.length < 12) return send(res, 400, { error: 'La frase de cifrado debe tener al menos 12 caracteres.' });
        sec[k] = v;
      }
      const cur = readConf();
      const merged = { ...Object.fromEntries(Object.keys(SETTINGS).filter((k) => SETTINGS[k].group === group).map((k) => [k, cur[k] ?? ''])), ...changes };
      const bad = crossCheck(group, merged, sec);
      if (bad) return send(res, 400, { error: bad });
      const diff = Object.fromEntries(Object.entries(changes).filter(([k, v]) => (cur[k] ?? '') !== v));
      if (!Object.keys(diff).length && !Object.keys(sec).length) return send(res, 200, { ok: true, unchanged: true });
      if (APPLY[group].length && await busy()) return send(res, 409, { error: 'Ya hay una tarea en marcha: espera a que termine.' });
      if (Object.keys(sec).length) writeSecrets(sec);
      if (Object.keys(diff).length) writeConf(diff);
      if (group === 'horario') { try { await run(path.join(BIN, 'nodo-horario'), [], 60000); } catch { /* lo aplicará el servicio */ } }
      if (group === 'precios' && Object.keys(diff).length) avisarPrecios();
      if (!APPLY[group].length || !Object.keys(diff).length) return send(res, 200, { ok: true, changed: diff, secrets: Object.keys(sec) });
      const j = await startJob(APPLY[group]);
      return send(res, 200, { ok: true, changed: diff, secrets: Object.keys(sec), job: j.unit });
    }

    if (req.method === 'POST' && route === 'monero-password') {
      const pass = crypto.randomBytes(16).toString('hex');
      const tmp = `${RPC_LOGIN}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `monero:${pass}\n`, { mode: 0o600 });
      fs.renameSync(tmp, RPC_LOGIN);
      await run('systemctl', ['--user', '--no-block', 'restart', 'monero-rpc-auth.service']);
      return send(res, 200, { ok: true, user: 'monero', password: pass });
    }

    if (req.method === 'POST' && route === 'admin-password') {
      const { current, password } = await readBody(req);
      const now = Date.now();
      failures = failures.filter((t) => now - t < FAIL_WINDOW_MS);
      if (failures.length >= FAIL_MAX) return send(res, 429, { error: 'Demasiados intentos fallidos. Prueba más tarde.' });
      if (!(await checkPassword(current))) {
        failures.push(now);
        await new Promise((r) => setTimeout(r, 1000));
        return send(res, 403, { error: 'La contraseña actual no es correcta.' });
      }
      if (typeof password !== 'string' || password.length < 12 || password.length > 1024) return send(res, 400, { error: 'La contraseña nueva debe tener al menos 12 caracteres.' });
      if (password === current) return send(res, 400, { error: 'La contraseña nueva es igual que la actual.' });
      const tmp = `${HASH_FILE}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${hashPassword(password)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, HASH_FILE);
      // Cierra las demás sesiones abiertas (en otros navegadores); esta sigue
      const mine = tokHash(token);
      for (const h of [...sessions.keys()]) if (h !== mine) sessions.delete(h);
      saveSessions();
      return send(res, 200, { ok: true });
    }

    if (route === 'eth' || route.startsWith('eth/')) return await eth.admin(req, res, route, send, readBody);

    // Avisos por SimpleX: activar o desactivar (nodo.conf + ./install.sh avisos); lo demás, en avisos.js
    if (req.method === 'POST' && route === 'avisos/activar') {
      if (!CONF || !fs.existsSync(CONF)) return send(res, 409, { error: 'No encuentro nodo.conf (NODO_REPO).' });
      const { on } = await readBody(req);
      if (typeof on !== 'boolean') return send(res, 400, { error: 'Petición no válida.' });
      if (await busy()) return send(res, 409, { error: 'Ya hay una tarea en marcha: espera a que termine.' });
      writeConf({ INSTALL_AVISOS: on ? '1' : '0' });
      const j = await startJob(['avisos']);
      return send(res, 200, { ok: true, job: j.unit });
    }
    if (route === 'avisos' || route.startsWith('avisos/')) return await avisos.admin(req, res, route, send, readBody);
    if (route === 'vigilancia' || route.startsWith('vigilancia/')) return await vigilancia.admin(req, res, route, send, readBody);
    if (route === 'alertas' || route.startsWith('alertas/')) return await alertasPrecios.admin(req, res, route, send, readBody);
    if (route === 'analizar' || route.startsWith('analizar/')) return await analizador.admin(req, res, route, send, readBody);

    if (req.method === 'GET' && route === 'job') return send(res, 200, { job: await jobState() });

    if (req.method === 'GET' && route === 'chains') return send(res, 200, await chainsState());

    // Test de conexión (IP directa, por Tor, DNS y Nym): el último resultado, o hacerlo ahora (tarda hasta ~2 min)
    if (req.method === 'GET' && route === 'red-test') return send(res, 200, { test: readJson(path.join(CACHE, 'red-test.json')), running: redTestRunning });
    if (req.method === 'POST' && route === 'red-test') {
      const bin = path.join(BIN, 'nodo-red-test');
      if (!fs.existsSync(bin)) return send(res, 409, { error: 'Falta nodo-red-test: actualiza nodo-cripto (Admin → Actualizaciones).' });
      if (redTestRunning) return send(res, 409, { error: 'El test ya está en marcha.' });
      redTestRunning = true;
      try {
        // El LXC de Ethereum hace su parte dentro (por SSH) y su IP se comprueba contra Nym junto a la del nodo
        const ethT = await eth.testRed();
        const ethIp = ethT && ethT.directa && ethT.directa.ip;
        try { await run(bin, ethIp ? ['todo', ethIp] : [], 240000); } catch { /* el resultado (con sus errores) queda en el JSON */ }
        const f = path.join(CACHE, 'red-test.json');
        const test = readJson(f);
        if (test && ethT) {
          const o = (test.otras || []).find((x) => x.ip === ethIp);
          test.lxcs = [{ nombre: 'Ethereum', ...ethT, nym: o ? { usa: o.usa, nodo: o.nodo } : (ethIp && test.nym && test.nym.error ? { error: test.nym.error } : null) }];
          try { fs.writeFileSync(f, JSON.stringify(test), { mode: 0o600 }); } catch { /* solo no se guarda */ }
        }
        return send(res, 200, { test });
      } finally { redTestRunning = false; }
    }

    // Nodos: activar, configurar o desactivar Bitcoin Knots y Monero (cambia nodo.conf y lo aplica install.sh)
    if (req.method === 'GET' && route === 'nodos') return send(res, 200, await nodesState());
    if (req.method === 'POST' && route === 'nodo') {
      if (!CONF || !fs.existsSync(CONF)) return send(res, 409, { error: 'No encuentro nodo.conf (NODO_REPO).' });
      const b = await readBody(req);
      if (await busy()) return send(res, 409, { error: 'Ya hay una tarea en marcha: espera a que termine.' });
      const r = await nodeChanges(b);
      if (r.error) return send(res, 400, { error: r.error });
      const cur = readConf(Object.keys(r.changes));
      const diff = Object.fromEntries(Object.entries(r.changes).filter(([k, v]) => (cur[k] ?? '') !== v));
      if (!Object.keys(diff).length) return send(res, 200, { ok: true, unchanged: true });
      writeConf(diff);
      const j = await startJob(NODE_STEPS[b.nodo]);
      return send(res, 200, { ok: true, changed: diff, aviso: r.aviso || '', job: j.unit });
    }

    // Todos los nodos a la vez (bitcoind, monerod, electrs, mempool, explorador)
    if (req.method === 'POST' && route === 'nodes') {
      const { action } = await readBody(req);
      if (!['stop', 'start', 'stop-all', 'start-all'].includes(action)) return send(res, 400, { error: 'Acción no válida.' });
      const order = action.endsWith('-all') ? ALL_STOP_ORDER : NODES_STOP_ORDER;
      const units = order.filter((u) => services.some(([id]) => id === u));
      const stop = action.startsWith('stop');
      const list = stop ? units : await enabledOnly([...units].reverse());
      parados.marcar(stop ? units : [...units, ...list], stop);
      if (eth.instalado()) parados.marcar(['reth', 'nimbus'], stop);
      if (list.length) await run('systemctl', ['--user', '--no-block', stop ? 'stop' : 'start', ...list.map((u) => `${u}.service`)]);
      await eth.todos(stop);   // y Ethereum, en su LXC
      return send(res, 200, { ok: true });
    }

    // Cortar / conectar la red ahora (hasta el siguiente cambio del horario), o volver al horario
    if (req.method === 'POST' && route === 'network') {
      const { action } = await readBody(req);
      if (!['cortar', 'conectar', 'auto'].includes(action)) return send(res, 400, { error: 'Acción no válida.' });
      if (!fs.existsSync(path.join(BIN, 'nodo-horario'))) return send(res, 409, { error: 'Falta nodo-horario: ejecuta ./install.sh panel en el nodo.' });
      await run(path.join(BIN, 'nodo-horario'), [action], 60000);
      return send(res, 200, { ok: true, net: await netState() });
    }

    if (req.method === 'POST' && route === 'backup') {
      const { action } = await readBody(req);
      const bin = path.join(BIN, 'nodo-backup');
      if (!fs.existsSync(bin)) return send(res, 409, { error: 'Falta nodo-backup: ejecuta ./install.sh panel backups en el nodo.' });
      if (!readConf(['BACKUP_DESTINO']).BACKUP_DESTINO) return send(res, 409, { error: 'Primero elige y guarda el destino de las copias.' });
      if (action === 'test') {
        try { return send(res, 200, { ok: true, output: (await run(bin, ['probar'], 120000)).trim() }); } catch (e) { return send(res, 400, { error: e.message.replace(/^.*ERROR: /, '') }); }
      }
      if (action !== 'now') return send(res, 400, { error: 'Acción no válida.' });
      const j = await startTask('nodo-backup', bin, []);
      return send(res, 200, { ok: true, job: j.unit });
    }

    // Actualizar nodo-cripto desde su repositorio: comprobar (al momento) o instalar (tarea aparte)
    if (req.method === 'POST' && route === 'update') {
      const { action, origen, forgejo } = await readBody(req);
      const bin = path.join(BIN, 'nodo-actualizar');
      if (!fs.existsSync(bin)) return send(res, 409, { error: 'Falta nodo-actualizar: ejecuta ./install.sh panel en el nodo.' });
      // Origen de las actualizaciones (⚙ en Actualizaciones): se guarda y se comprueba enseguida con el nuevo
      if (action === 'origen') {
        if (!['github', 'forgejo'].includes(origen)) return send(res, 400, { error: 'Origen no válido.' });
        const url = String(forgejo || '').trim();
        if (url && !URL_GIT.test(url)) return send(res, 400, { error: 'La dirección del Forgejo tiene que ser como http://IP:3000/usuario/repositorio (sin usuario ni contraseña).' });
        if (origen === 'forgejo' && !url) return send(res, 400, { error: 'Pon la dirección del repositorio en tu Forgejo.' });
        guardarOrigen({ origen, forgejo: url });
        try { await run(bin, ['comprobar'], 150000); } catch (e) { /* el error queda en el JSON */ }
        return send(res, 200, { ok: true, updOrigen: leerOrigen(), updates: readJson(path.join(CACHE, 'actualizaciones.json')) });
      }
      if (action === 'check') {
        try { await run(bin, ['comprobar'], 150000); } catch (e) { /* el error queda en el JSON */ }
        return send(res, 200, { ok: true, updates: readJson(path.join(CACHE, 'actualizaciones.json')) });
      }
      if (action !== 'install') return send(res, 400, { error: 'Acción no válida.' });
      const j = await startTask('nodo-actualizar instalar', bin, ['instalar']);
      return send(res, 200, { ok: true, job: j.unit });
    }

    if (req.method === 'POST' && route === 'chain') {
      const { action, chain, dest, deleteSource } = await readBody(req);
      const bin = path.join(BIN, 'nodo-cadena');
      if (!fs.existsSync(bin)) return send(res, 409, { error: 'Falta nodo-cadena: ejecuta ./install.sh panel en el nodo.' });
      if (!['mover', 'copiar', 'usar', 'separar'].includes(action)) return send(res, 400, { error: 'Acción no válida.' });
      const kc = readConf(['INSTALL_KNOTS', 'KNOTS_DIR', 'KNOTS_ELECTRS_DIR', 'BITCOIN_BLOCKSDIR', 'KNOTS_BLOCKSDIR']);
      const conKnots = knotsConCarpetas(kc);
      const knotsElectrs = noSlash(kc.KNOTS_ELECTRS_DIR) || '/mnt/knots/electrs-db';
      // Carpeta actual de cada cosa que se puede mover (las de Knots, solo con Knots; los bloques, solo si van aparte)
      const actual = { ...Object.fromEntries(Object.keys(CHAIN_KEYS).map((c) => [c, chainDir(c)])),
        ...(conKnots ? { knots: knotsDir(), 'knots-electrs': knotsElectrs } : {}),
        ...(noSlash(kc.BITCOIN_BLOCKSDIR) ? { 'bitcoin-bloques': noSlash(kc.BITCOIN_BLOCKSDIR) } : {}),
        ...(conKnots && noSlash(kc.KNOTS_BLOCKSDIR) ? { 'knots-bloques': noSlash(kc.KNOTS_BLOCKSDIR) } : {}),
        precios: precioDir() };
      if (!actual[chain]) return send(res, 400, { error: 'Cadena no válida.' });
      if (chain === 'precios' && action === 'separar') return send(res, 400, { error: 'Acción no válida.' });
      if (action === 'separar' && !['bitcoin', 'knots'].includes(chain)) return send(res, 400, { error: 'Separar bases de datos y bloques solo vale para Bitcoin Core y Bitcoin Knots.' });
      if (chain.endsWith('-bloques') && !['mover', 'copiar'].includes(action)) return send(res, 400, { error: 'Los bloques solo se pueden mover o copiar.' });
      const d = String(dest || '').trim().replace(/\/+$/, '');
      if (!RUTA(d)) return send(res, 400, { error: 'Pon una ruta absoluta sin espacios (p. ej. /mnt/disco2/Bitcoin).' });
      const cur = actual[chain];
      if (d === cur) return send(res, 400, { error: 'Es la carpeta que ya usa.' });
      for (const o of [...chainDirs(), ...(conKnots ? [knotsDir(), knotsElectrs] : []), ...blocksDirs(), precioDir()].filter(Boolean)) {
        if (o !== cur && (d === o || d.startsWith(`${o}/`) || o.startsWith(`${d}/`))) return send(res, 400, { error: `Se solapa con ${o}.` });
      }
      if (d.startsWith(`${cur}/`) || cur.startsWith(`${d}/`)) return send(res, 400, { error: 'El destino no puede estar dentro de la carpeta actual (ni al revés).' });
      const args = [action, chain, d];
      if ((action === 'mover' || action === 'separar') && deleteSource === true) args.push('--borrar-origen');
      sizeCache.clear();
      const j = await startTask(`nodo-cadena ${args.join(' ')}`, bin, args);
      return send(res, 200, { ok: true, job: j.unit });
    }

    return send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return send(res, e.status || 500, { error: e.message });
  }
}

// Conexión de los precios (la lee server.js en cada vuelta) y aviso para pedirlos enseguida al cambiarla
function precioRed() {
  const v = CONF ? readConf(['PRECIOS_RED']).PRECIOS_RED : '';
  return ['tor', 'internet', 'no'].includes(v) ? v : 'tor';
}
// Fuentes activas en orden de prioridad
// Minutos entre vueltas de precios (1-1440; por defecto 5)
function precioMinutos() {
  const n = parseInt(CONF ? readConf(['PRECIOS_MINUTOS']).PRECIOS_MINUTOS : '', 10);
  return n >= 1 && n <= 1440 ? n : 5;
}
// Minutos de cada fuente que tenga los suyos: { kraken: 1, … }
function precioMinutosFuente() { return FP.leerMinutos(CONF ? readConf(['PRECIOS_MINUTOS_FUENTE']).PRECIOS_MINUTOS_FUENTE : ''); }
// Pares activos (Set)
function precioPares() { return FP.leerPares(CONF ? readConf(['PRECIOS_PARES']).PRECIOS_PARES : ''); }
function precioFuentes() { return FP.leerLista(CONF ? readConf(['PRECIOS_FUENTES']).PRECIOS_FUENTES : ''); }
let preciosCb = null;
const alCambiarPrecios = (fn) => { preciosCb = fn; };
function avisarPrecios() { try { if (preciosCb) preciosCb(); } catch { /* el bucle de precios sigue con su horario */ } }

module.exports = { handle, precioRed, precioFuentes, precioMinutos, precioMinutosFuente, precioPares, precioDir, alCambiarPrecios };

// "node admin.js --hash": lee la contraseña por la entrada estándar e imprime su hash (lo usa install.sh)
if (require.main === module && process.argv[2] === '--hash') {
  let s = '';
  process.stdin.on('data', (c) => { s += c; });
  process.stdin.on('end', () => {
    const pass = s.replace(/\r?\n$/, '');
    if (pass.length < 12) { console.error('La contraseña debe tener al menos 12 caracteres.'); process.exit(1); }
    console.log(hashPassword(pass));
  });
}
