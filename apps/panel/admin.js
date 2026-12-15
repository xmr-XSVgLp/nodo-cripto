// Página de administración del panel (/panel/admin).
// - Entrada con contraseña: solo se guarda su hash scrypt en ~/.nodo-admin (lo crea "./install.sh admin").
// - Acciones cerradas: arrancar / parar / reiniciar servicios, cambiar unos pocos ajustes de nodo.conf
//   y cambiar la contraseña de esta página o la del RPC de Monero.
//   Los ajustes se validan uno a uno (nodo.conf lo lee bash) y los aplica install.sh en segundo plano.
// - Nunca ejecuta comandos que vengan de la petición.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const HOME = os.homedir();
const HASH_FILE = path.join(HOME, '.nodo-admin');
const REPO = process.env.NODO_REPO || '';
const CONF = REPO ? path.join(REPO, 'nodo.conf') : '';
const RPC_LOGIN = path.join(HOME, '.monero-rpc-login');
const COOKIE = 'nodo_admin';
const SESSION_IDLE_MS = 30 * 60 * 1000;      // se cierra tras 30 min sin usarla
const SESSION_MAX_MS = 8 * 60 * 60 * 1000;   // y como mucho a las 8 h
const FAIL_WINDOW_MS = 15 * 60 * 1000;       // 5 contraseñas mal en 15 min -> bloqueo hasta que pasen
const FAIL_MAX = 5;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// Servicios que no se pueden parar desde aquí: sin ellos no se llega a esta página
const NO_STOP = new Set(['panel', 'mempool-frontend']);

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
const sessions = new Map(); // token -> { created, seen }
let failures = [];

function cookieToken(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})`));
  return m ? m[1] : null;
}

function session(req) {
  const t = cookieToken(req);
  const s = t && sessions.get(t);
  if (!s) return null;
  const now = Date.now();
  if (now - s.seen > SESSION_IDLE_MS || now - s.created > SESSION_MAX_MS) { sessions.delete(t); return null; }
  s.seen = now;
  return t;
}

// ---------- nodo.conf ----------
const SETTINGS = {
  BITCOIN_DBCACHE: { group: 'bitcoin', check: (v) => /^\d{3,5}$/.test(v) && +v >= 300 && +v <= Math.min(16384, Math.floor(os.totalmem() / 1048576 / 2)) },
  BITCOIN_TOR_ONLY: { group: 'bitcoin', check: (v) => v === '0' || v === '1' },
  BITCOIN_PRIVATEBROADCAST: { group: 'bitcoin', check: (v) => v === '0' || v === '1' },
  ALLOW_IPS: { group: 'monero', check: validAllowIps },
  NODE_NAME: { group: 'node', check: validHost },
  XMR_SYNC: { group: 'xmrnet', check: (v) => v === 'tor' || v === 'internet' },
  XMR_TX: { group: 'xmrnet', check: (v) => v === 'tor' || ((v === 'i2p' || v === 'tor+i2p') && i2pInstalled()) },
};
// Qué pasos de install.sh aplican cada grupo de ajustes
// node: el certificado se vuelve a emitir con el nombre nuevo (y reinicia las webs con SSL) y el panel lo muestra
const APPLY = { bitcoin: ['bitcoin'], monero: ['rpcproxy', 'panel'], xmrnet: ['monero'], node: ['ssl', 'panel'] };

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
let job = (() => { try { return JSON.parse(fs.readFileSync(JOB_FILE, 'utf8')); } catch { return null; } })(); // { unit, steps, started }

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).toString().trim().split('\n')[0]));
      resolve(stdout.toString());
    });
  });
}

// Ojo: no se pregunta a systemd por la unidad por su nombre ("systemctl show"): cuando la tarea acaba,
// systemd la borra y cada consulta le hace intentar cargarla otra vez y llenar el journal de avisos.
// Se mira el log (journalctl no carga unidades) y, si aún no ha acabado, la lista de unidades cargadas.
async function jobState() {
  if (!job) return null;
  if (job.done) return { unit: job.unit, steps: job.steps, started: job.started, running: false, finished: true, ...job.done };
  let log = '';
  try { log = await run('journalctl', ['--user', '-u', job.unit, '-o', 'cat', '--no-pager', '-n', '400']); } catch { /* sin log */ }
  // Fuera los mensajes del propio systemd sobre la unidad temporal ("Started …", "Failed to open …/transient/…")
  log = log.split('\n').filter((l) => !l.startsWith(`${job.unit}.service:`) && !/^(Started|Finished|Stopped) nodo-admin-/.test(l) && !/^\S*\[systemd-run\]/.test(l)).join('\n');
  // El envoltorio escribe "nodo-admin: fin <código>" al acabar install.sh
  const fin = log.match(/^nodo-admin: fin (\d+)$/m);
  log = log.replace(/^nodo-admin: fin \d+\n?/m, '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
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

async function startJob(steps) {
  if (job) { const s = await jobState(); if (s && s.running) throw Object.assign(new Error('Ya hay una tarea en marcha: espera a que termine.'), { status: 409 }); }
  const unit = `nodo-admin-${Date.now()}`;
  await run('systemd-run', ['--user', `--unit=${unit}`, '--collect', '--quiet', `--property=WorkingDirectory=${REPO}`,
    '/bin/bash', '-c', 'bash "$0" "$@"; echo "nodo-admin: fin $?"', path.join(REPO, 'install.sh'), ...steps]);
  job = { unit, steps, started: Date.now() };
  saveJob();
  return job;
}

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
      sessions.set(token, { created: now, seen: now });
      return send(res, 200, { ok: true }, {
        'Set-Cookie': `${COOKIE}=${token}; Path=/panel; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MAX_MS / 1000}`,
      });
    }

    const token = session(req);
    if (!token) return send(res, 401, { error: 'Sesión caducada: vuelve a entrar.' });

    if (req.method === 'POST' && route === 'logout') {
      sessions.delete(token);
      return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/panel; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
    }

    if (req.method === 'GET' && route === 'state') {
      return send(res, 200, {
        settings: CONF && fs.existsSync(CONF) ? readConf() : null,
        maxDbcache: Math.min(16384, Math.floor(os.totalmem() / 1048576 / 2)),
        ramMb: Math.round(os.totalmem() / 1048576),
        i2p: CONF && fs.existsSync(CONF) ? i2pInstalled() : true,
        lanIp: lanIp(),
        services: services.map(([id, name]) => ({ id, name, canStop: !NO_STOP.has(id) })),
        job: await jobState(),
      });
    }

    if (req.method === 'POST' && route === 'service') {
      const { unit, action } = await readBody(req);
      if (!services.some(([u]) => u === unit)) return send(res, 400, { error: 'Servicio desconocido.' });
      if (!['restart', 'stop', 'start'].includes(action)) return send(res, 400, { error: 'Acción no válida.' });
      if (action === 'stop' && NO_STOP.has(unit)) return send(res, 400, { error: 'Este servicio no se puede parar desde el panel.' });
      await run('systemctl', ['--user', '--no-block', action, `${unit}.service`]);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && route === 'settings') {
      if (!CONF || !fs.existsSync(CONF)) return send(res, 409, { error: 'No encuentro nodo.conf (NODO_REPO).' });
      const { group, values } = await readBody(req);
      if (!APPLY[group] || typeof values !== 'object' || !values) return send(res, 400, { error: 'Grupo no válido.' });
      const changes = {};
      for (const [k, v] of Object.entries(values)) {
        const s = SETTINGS[k];
        const val = k === 'ALLOW_IPS' ? String(v).replace(/\s+/g, '') : String(v).trim(); // en la lista de IPs sobran los espacios
        if (!s || s.group !== group) return send(res, 400, { error: `Ajuste no permitido: ${k}` });
        if (!s.check(val)) return send(res, 400, { error: `Valor no válido para ${k}: ${val}` });
        changes[k] = val;
      }
      const cur = readConf();
      const diff = Object.fromEntries(Object.entries(changes).filter(([k, v]) => cur[k] !== v));
      if (!Object.keys(diff).length) return send(res, 200, { ok: true, unchanged: true });
      if (job) { const s = await jobState(); if (s && s.running) return send(res, 409, { error: 'Ya hay una tarea en marcha: espera a que termine.' }); }
      writeConf(diff);
      const j = await startJob(APPLY[group]);
      return send(res, 200, { ok: true, changed: diff, job: j.unit });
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
      for (const t of sessions.keys()) if (t !== token) sessions.delete(t);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && route === 'job') return send(res, 200, { job: await jobState() });

    return send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return send(res, e.status || 500, { error: e.message });
  }
}

module.exports = { handle };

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
