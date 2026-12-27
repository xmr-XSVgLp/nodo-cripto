// Ethereum en su propio LXC de Proxmox, administrado desde el panel (Admin → Cadenas → Ethereum).
//
// 1. En Admin se eligen IP, disco y RAM y se pulsa «Preparar»: el panel genera el script de Proxmox
//    (ethereum/crear-lxc-eth.sh con tus datos, la clave SSH pública del panel y una contraseña de un solo
//    uso) y da el comando para el host: lo descarga de aquí, comprueba su SHA-256 y lo ejecuta.
// 2. El script crea el LXC con Reth + Nimbus y va contando su avance a /eth/progreso. Al final se registra
//    en /eth/registro con su IP y la clave SSH del LXC (que el panel fija en su known_hosts).
// 3. Desde entonces el panel entra por SSH como eth@LXC, con su clave y solo para las órdenes de
//    nodo-eth-agente (estado, arrancar/parar, logs, actualizar): no tiene una shell en el LXC.
// Las rutas /eth/* no llevan sesión de admin (las llama el host de Proxmox): solo valen con la contraseña de
// un solo uso, que caduca y deja de valer al registrarse.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const HOME = os.homedir();
const REPO = process.env.NODO_REPO || '';
const DIR_ETH = path.join(REPO, 'ethereum');
const ESTADO_FILE = path.join(HOME, '.config', 'nodo-cripto', 'ethereum.json');
const SCRIPT_FILE = path.join(HOME, '.cache', 'nodo-cripto', 'eth-instalar.sh');
const KEY = path.join(HOME, '.ssh', 'nodo-eth');
const KNOWN = path.join(HOME, '.ssh', 'nodo-eth-known_hosts');
const PANEL_PORT = parseInt(process.env.PANEL_PORT || '8090', 10);
const TOKEN_MS = 3 * 60 * 60 * 1000;      // la contraseña del script vale 3 h (se alarga mientras avanza)
const POLL_MS = 15000;
const SERVICIOS = { reth: 'Reth (Ethereum)', nimbus: 'Nimbus (Ethereum)' };
// Servidores públicos de checkpoint (https://eth-clients.github.io/checkpoint-sync-endpoints/): del primero se
// descarga el estado y el segundo comprueba el bloque final. Solo los que aceptan TLS 1.2 (el cliente HTTP de
// Nimbus no habla TLS 1.3; beaconstate.ethstaker.cc solo da TLS 1.3, comprobado el 20 dic 2026).
const CHECKPOINTS = {
  sigp: 'https://mainnet.checkpoint.sigp.io',
  beaconcha: 'https://sync-mainnet.beaconcha.in',
  attestant: 'https://mainnet-checkpoint-sync.attestant.io',
  chainsafe: 'https://beaconstate-mainnet.chainsafe.io',
};

// ---------- utilidades ----------
function run(cmd, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { const e = new Error((stderr || err.message).toString().trim().split('\n').slice(-1)[0] || err.message); e.stdout = stdout; return reject(e); }
      resolve(stdout.toString());
    });
  });
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function escribir(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}
function leerEstado() {
  try { const j = JSON.parse(fs.readFileSync(ESTADO_FILE, 'utf8')); if (j && typeof j === 'object') return j; } catch { /* nada */ }
  return { fase: 'sin' };
}
let E = leerEstado();
const guardar = () => escribir(ESTADO_FILE, JSON.stringify(E, null, 1));

function versionesRepo() {
  const v = {};
  try {
    for (const l of fs.readFileSync(path.join(DIR_ETH, 'versiones.env'), 'utf8').split('\n')) {
      const m = l.match(/^([A-Z0-9_]+)=([A-Za-z0-9._-]*)$/);
      if (m) v[m[1]] = m[2];
    }
  } catch { /* sin repo */ }
  return v;
}

function lanIp() {
  if (process.env.LAN_IP) return process.env.LAN_IP;
  for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return null;
}

// Red del panel: prefijo (/24…) y puerta de enlace, para proponer la IP del LXC de Ethereum
function redPanel() {
  const ip = lanIp();
  let prefijo = 24;
  for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.address === ip && a.cidr) prefijo = +a.cidr.split('/')[1];
  let gw = null;
  try {
    for (const l of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const c = l.trim().split(/\s+/);
      if (c[1] === '00000000' && c[2] && c[2] !== '00000000') { gw = c[2].match(/../g).reverse().map((h) => parseInt(h, 16)).join('.'); break; }
    }
  } catch { /* sin ruta */ }
  return { ip, prefijo, gw };
}

function porDefecto() {
  const r = redPanel();
  let ip = '';
  if (r.ip) { const p = r.ip.split('.'); const n = +p[3] + 1; if (n < 255) ip = `${p.slice(0, 3).join('.')}.${n}/${r.prefijo}`; }
  return {
    modo: 'nvme', volGb: 2000, hddDir: '/mnt/hdd4t', ram: 12288, nucleos: 6, ip, gw: r.gw || '', ctid: '',
    almacen: 'local-lvm', checkpoint1: 'sigp', checkpoint2: 'beaconcha',
  };
}

// ---------- validación de lo que llega del formulario ----------
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
function ipPrivada(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
const entero = (v, min, max) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
function validar(p) {
  const o = {};
  if (!['nvme', 'mixto'].includes(p.modo)) return { error: 'Elige dónde va la cadena.' };
  o.modo = p.modo;
  o.volGb = entero(p.volGb, o.modo === 'mixto' ? 300 : 1000, 16000);
  if (o.volGb === null) return { error: o.modo === 'mixto' ? 'El volumen del NVMe tiene que ser de 300 GB o más.' : 'El volumen del NVMe tiene que ser de 1000 GB o más (la cadena ocupa más de 1 TB).' };
  o.hddDir = '';
  if (o.modo === 'mixto') {
    const d = String(p.hddDir || '').trim().replace(/\/+$/, '');
    if (!/^(\/[A-Za-z0-9._-]+)+$/.test(d) || d.split('/').some((x) => x === '.' || x === '..') || d.length > 200) return { error: 'Pon la carpeta del disco duro en el host (p. ej. /mnt/hdd4t).' };
    o.hddDir = d;
  }
  o.ram = entero(p.ram, 4096, 131072); if (o.ram === null) return { error: 'La RAM tiene que estar entre 4096 y 131072 MB.' };
  o.nucleos = entero(p.nucleos, 1, 64); if (o.nucleos === null) return { error: 'Los núcleos tienen que estar entre 1 y 64.' };
  const ip = String(p.ip || '').trim();
  const m = ip.match(/^([\d.]+)\/(\d{1,2})$/);
  if (!m || !IPV4.test(m[1]) || !ipPrivada(m[1]) || +m[2] < 8 || +m[2] > 30) return { error: 'Pon una IP privada fija con su máscara, p. ej. 192.168.1.12/24.' };
  if (m[1] === lanIp()) return { error: 'Esa es la IP de este nodo: elige otra.' };
  o.ip = ip;
  o.gw = String(p.gw || '').trim();
  if (!IPV4.test(o.gw)) return { error: 'Pon la puerta de enlace (la IP del router).' };
  o.ctid = String(p.ctid ?? '').trim();
  if (o.ctid !== '' && entero(o.ctid, 100, 999999999) === null) return { error: 'El número del contenedor tiene que ser 100 o más (o déjalo vacío).' };
  o.almacen = String(p.almacen || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(o.almacen)) return { error: 'Almacenamiento de Proxmox no válido (p. ej. local-lvm).' };
  if (!CHECKPOINTS[p.checkpoint1] || !CHECKPOINTS[p.checkpoint2] || p.checkpoint1 === p.checkpoint2) return { error: 'Elige dos servidores de checkpoint distintos.' };
  o.checkpoint1 = p.checkpoint1; o.checkpoint2 = p.checkpoint2;
  return { ok: o };
}

// ---------- el script para Proxmox ----------
async function clavePanel() {
  if (!fs.existsSync(KEY)) {
    fs.mkdirSync(path.dirname(KEY), { recursive: true, mode: 0o700 });
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'nodo-cripto-panel', '-f', KEY]);
  }
  const pub = fs.readFileSync(`${KEY}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+$/.test(pub)) throw new Error('La clave SSH del panel no es válida.');
  return pub;
}

function heredoc(nombre, archivo) {
  const txt = fs.readFileSync(path.join(DIR_ETH, archivo), 'utf8');
  const fin = `NODO_FIN_${nombre.toUpperCase()}`;
  if (txt.split('\n').includes(fin)) throw new Error(`${archivo} contiene ${fin}`);
  return `archivo_${nombre}() {\n  cat <<'${fin}'\n${txt.replace(/\n?$/, '\n')}${fin}\n}\n`;
}

// «usuario/repositorio» de GitHub a partir del remoto origin (https o ssh); vacío si no es de GitHub
function repoGithub() {
  try {
    const url = require('child_process').execFileSync('git', ['-C', REPO, 'remote', 'get-url', 'origin'], { timeout: 5000 }).toString().trim();
    const m = url.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
    return m ? `${m[1]}/${m[2]}` : '';
  } catch { return ''; }
}

function generarScript(o, token, pub) {
  const v = versionesRepo();
  for (const k of ['RETH_VERSION', 'RETH_SHA256', 'NIMBUS_VERSION', 'NIMBUS_ARCHIVO', 'NIMBUS_SHA256']) if (!v[k]) throw new Error(`Falta ${k} en ethereum/versiones.env`);
  const ip = lanIp();
  if (!ip) throw new Error('No sé la IP de este nodo (LAN_IP).');
  const datos = {
    PANEL_URL: `http://${ip}:${PANEL_PORT}`, PANEL_IP: ip, TOKEN: token, PUBKEY: pub, REPO_GH: repoGithub(),
    CTID: o.ctid, NOMBRE: 'nodo-eth', RAM: String(o.ram), SWAP: '2048', NUCLEOS: String(o.nucleos),
    ALMACEN: o.almacen, RAIZ: '16', VOL_GB: String(o.volGb), MODO: o.modo, HDD_DIR: o.hddDir,
    IP: o.ip, GW: o.gw, PUENTE: 'auto', VLAN: 'auto',
    CHECKPOINT1: CHECKPOINTS[o.checkpoint1], CHECKPOINT2: CHECKPOINTS[o.checkpoint2],
    RETH_VERSION: v.RETH_VERSION, RETH_SHA256: v.RETH_SHA256,
    NIMBUS_VERSION: v.NIMBUS_VERSION, NIMBUS_ARCHIVO: v.NIMBUS_ARCHIVO, NIMBUS_SHA256: v.NIMBUS_SHA256,
  };
  for (const [k, x] of Object.entries(datos)) if (/['\n\\]/.test(x)) throw new Error(`Valor no válido en ${k}`);
  const bloque = `# --- Datos de este nodo (los pone el panel) ---\n${Object.entries(datos).map(([k, x]) => `${k}='${x}'`).join('\n')}\n`;
  const archivos = [
    heredoc('programas', 'nodo-eth-programas'), heredoc('agente', 'nodo-eth-agente'),
    heredoc('reth', 'reth.service'), heredoc('nimbus', 'nimbus.service'),
  ].join('\n');
  const plantilla = fs.readFileSync(path.join(DIR_ETH, 'crear-lxc-eth.sh'), 'utf8');
  if (!plantilla.includes('#@@DATOS@@\n') || !plantilla.includes('#@@ARCHIVOS@@\n')) throw new Error('crear-lxc-eth.sh no tiene los huecos #@@DATOS@@ / #@@ARCHIVOS@@');
  return plantilla.replace('#@@DATOS@@\n', bloque).replace('#@@ARCHIVOS@@\n', archivos);
}

// ---------- SSH al LXC ----------
function ssh(orden, timeout = 20000) {
  if (!E.lxc || !E.lxc.ip) return Promise.reject(new Error('Ethereum no está instalado.'));
  const args = ['-i', KEY, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', `UserKnownHostsFile=${KNOWN}`,
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=6',
    '-o', 'ServerAliveInterval=15', '-o', 'LogLevel=ERROR', '-T', `eth@${E.lxc.ip}`, '--', ...orden];
  return run('ssh', args, timeout).then((out) => {
    let j; try { j = JSON.parse(out.trim().split('\n').pop()); } catch { throw new Error('Respuesta no válida del LXC de Ethereum.'); }
    if (j.error) throw new Error(j.error);
    return j;
  }, (e) => {
    let j = null;
    try { j = JSON.parse(String(e.stdout || '').trim().split('\n').pop()); } catch { /* no es JSON */ }
    if (j && j.error) throw new Error(j.error);
    throw new Error(/Host key verification failed|REMOTE HOST IDENTIFICATION/.test(e.message)
      ? 'La clave SSH del LXC de Ethereum ha cambiado: no me conecto (¿lo has reinstalado?).'
      : `No puedo entrar por SSH en el LXC de Ethereum: ${e.message}`);
  });
}

let ultimo = { estado: null, ts: null, error: null };
let pidiendo = false;
async function sondear() {
  if (E.fase !== 'instalado' || pidiendo) return;
  pidiendo = true;
  try {
    ultimo = { estado: await ssh(['estado']), ts: Date.now(), error: null };
    // Reinicio del LXC terminado: el contenedor lleva encendido menos tiempo del que hace que se pidió
    const up = ultimo.estado && ultimo.estado.uptimeSec;
    if (reinicio && !reinicio.hecho && up != null && up * 1000 < Date.now() - reinicio.pedido) reinicio = { ...reinicio, hecho: Date.now() };
  }
  catch (e) { ultimo = { ...ultimo, error: e.message, errorTs: Date.now() }; }
  finally { pidiendo = false; }
}
// IP con la que sale el LXC de Ethereum a internet (agente: «ip»), cada 10 min, para comprobar si sale por Nym
let ipSalida = null;   // { ip, pais, codigo, proveedor, asn, ts } o { error, ts }
async function pedirIp() {
  if (E.fase !== 'instalado') { ipSalida = null; return; }
  try { ipSalida = { ...(await ssh(['ip'], 40000)), ts: Date.now() }; }
  catch (e) { ipSalida = { error: /orden no permitida/.test(e.message) ? 'el agente del LXC es antiguo: cópialo de nuevo (pct pull/push)' : e.message, ts: Date.now() }; }
}

// ---------- agente del LXC al día con el repositorio ----------
// Si el agente (o nodo-eth-programas) del LXC no es igual que el del repositorio, se le pide que se actualice
// él mismo desde GitHub, en el commit actual del repositorio y con los SHA-256 de aquí (ver nodo-eth-programas agente).
// Con el agente al día, lo mismo con reth.service (p. ej. la API ots del explorador): si cambia, Reth se reinicia.
let agente = null;   // { aldia, actualizado, error, ts }
async function revisarAgente() {
  if (E.fase !== 'instalado') { agente = null; return; }
  try {
    let p = await ssh(['ping']);
    if (!p.agente) { agente = { error: 'el agente del LXC aún no sabe actualizarse: cópialo una vez a mano (pct pull/push)', ts: Date.now() }; return; }
    const sa = sha256(fs.readFileSync(path.join(DIR_ETH, 'nodo-eth-agente')));
    const sp = sha256(fs.readFileSync(path.join(DIR_ETH, 'nodo-eth-programas')));
    const sr = sha256(fs.readFileSync(path.join(DIR_ETH, 'reth.service')));
    if (p.agente === sa && p.programas === sp && p.reth_servicio === sr) { agente = { aldia: true, ts: Date.now() }; return; }
    if (!p.repo) { agente = { error: 'falta /etc/ethereum/repo en el LXC (usuario/repositorio de nodo-cripto en GitHub)', ts: Date.now() }; return; }
    const commit = (await run('git', ['-C', REPO, 'rev-parse', 'HEAD'])).trim();
    const remotas = (await run('git', ['-C', REPO, 'branch', '-r', '--contains', commit])).trim();
    if (!/^[0-9a-f]{40}$/.test(commit) || !remotas) { agente = { error: 'el commit actual del repositorio no está en GitHub: no se puede actualizar el agente desde ahí', ts: Date.now() }; return; }
    const out = [];
    if (p.agente !== sa || p.programas !== sp) {
      out.push((await ssh(['actualizar-agente', commit, sa, sp], 200000)).output);
      p = await ssh(['ping']);
    }
    if (p.reth_servicio !== sr) out.push((await ssh(['actualizar-reth-servicio', commit, sr], 150000)).output);
    agente = { aldia: true, actualizado: Date.now(), commit: commit.slice(0, 7), output: out.filter(Boolean).join('\n'), ts: Date.now() };
  } catch (e) { agente = { error: e.message, ts: Date.now() }; }
}

// Lo arranca server.js (admin.js --hash también carga este módulo y no debe conectarse a nada)
let sondeo = null;
function iniciar() {
  if (sondeo) return;
  sondeo = setInterval(sondear, POLL_MS); sondear();
  setTimeout(revisarAgente, 30000); setInterval(revisarAgente, 60 * 60 * 1000);
  // Tras una actualización de nodo-cripto (cambia el commit del repositorio), se revisa enseguida
  let visto = null;
  setInterval(async () => {
    let h = null; try { h = (await run('git', ['-C', REPO, 'rev-parse', 'HEAD'])).trim(); } catch { return; }
    if (visto && h !== visto) revisarAgente();
    visto = h;
  }, 2 * 60 * 1000);
  // Cada 10 min; si la última vez falló (p. ej. el agente aún no estaba actualizado), cada minuto
  setTimeout(pedirIp, 5000);
  setInterval(() => { if (!ipSalida || ipSalida.error || Date.now() - ipSalida.ts > 10 * 60 * 1000 - 5000) pedirIp(); }, 60 * 1000);
}

// ---------- reinicio seguro del LXC y tamaño de sus carpetas ----------
let reinicio = null;   // { pedido, hecho, output }
async function reiniciarLxc() {
  if (tarea && tarea.running) throw Object.assign(new Error('Hay una actualización en marcha: espera a que termine.'), { status: 409 });
  if (reinicio && !reinicio.hecho && Date.now() - reinicio.pedido < 30 * 60 * 1000) throw Object.assign(new Error('Ya hay un reinicio en marcha.'), { status: 409 });
  let j;
  try { j = await ssh(['reiniciar-lxc'], 30000); }
  catch (e) { throw new Error(/orden no permitida/.test(e.message) ? 'El agente del LXC aún no sabe reiniciarlo: espera unos minutos a que el panel lo actualice solo y vuelve a probar.' : e.message); }
  reinicio = { pedido: Date.now(), hecho: null, output: j.output };
  return reinicio;
}
let carpetasCache = null;   // { ts, datos }
async function carpetas() {
  if (carpetasCache && Date.now() - carpetasCache.ts < 10 * 60 * 1000) return carpetasCache.datos;
  let j;
  try { j = await ssh(['carpetas'], 5 * 60 * 1000); }
  catch (e) { throw new Error(/orden no permitida/.test(e.message) ? 'El agente del LXC aún no sabe medir sus carpetas: espera unos minutos a que el panel lo actualice solo.' : e.message); }
  carpetasCache = { ts: Date.now(), datos: j.carpetas || [] };
  return carpetasCache.datos;
}

// Lo que va en /api/status (sin contraseñas ni claves)
function snapshot() {
  if (E.fase === 'sin' || !E.fase) return null;
  return {
    fase: E.fase, ip: E.lxc ? E.lxc.ip : null, ctid: E.lxc ? E.lxc.ctid : (E.progreso && E.progreso.ctid) || null,
    estado: ultimo.estado, ts: ultimo.ts, error: ultimo.error,
  };
}

async function logs(svc, n) {
  if (!SERVICIOS[svc]) throw new Error('fuente desconocida');
  const j = await ssh(['logs', svc, String(n)], 30000);
  return (j.entries || []).map((x) => ({ ts: x.ts, prio: x.prio, msg: String(x.msg) }));
}

// ---------- rutas públicas (las llama el script desde el host de Proxmox) ----------
function tokenOk(req) {
  const t = new URL(req.url, 'http://x').searchParams.get('t') || '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(t) || !E.token || !E.token.hash) return false;
  const a = Buffer.from(sha256(t), 'hex'); const b = Buffer.from(E.token.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Date.now() < E.token.exp;
}
function leerCuerpo(req, max = 8192) {
  return new Promise((resolve, reject) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('demasiado grande')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch { reject(new Error('JSON no válido')); } });
    req.on('error', reject);
  });
}
function enviar(res, status, obj, tipo = 'application/json') {
  res.writeHead(status, { 'Content-Type': tipo, 'Cache-Control': 'no-store' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
const texto = (v, max) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max);

async function publico(req, res, url) {
  try {
    if (!tokenOk(req)) return enviar(res, 403, { error: 'Contraseña del script no válida o caducada: prepara la instalación otra vez en el panel.' });
    if (req.method === 'GET' && url === '/eth/instalar.sh') {
      if (!['preparado', 'instalando', 'error'].includes(E.fase)) return enviar(res, 409, { error: 'No hay ninguna instalación preparada.' });
      return enviar(res, 200, fs.readFileSync(SCRIPT_FILE, 'utf8'), 'text/x-shellscript; charset=utf-8');
    }
    if (req.method === 'POST' && url === '/eth/progreso') {
      const b = await leerCuerpo(req);
      const paso = entero(b.paso, 0, 50); const total = entero(b.total, 1, 50);
      if (paso === null || total === null || !['en-curso', 'error'].includes(b.estado)) return enviar(res, 400, { error: 'datos no válidos' });
      if (E.fase === 'instalado') return enviar(res, 409, { error: 'ya instalado' });
      const p = { paso, total, texto: texto(b.texto, 300), estado: b.estado, ts: Date.now() };
      const ctid = String(b.ctid || ''); if (/^\d{3,9}$/.test(ctid)) p.ctid = ctid;
      E.progreso = { ...(E.progreso || {}), ...p, historial: [...((E.progreso && E.progreso.historial) || []), p].slice(-40) };
      E.fase = b.estado === 'error' ? 'error' : 'instalando';
      E.token.exp = Date.now() + TOKEN_MS;
      guardar();
      return enviar(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url === '/eth/registro') {
      const b = await leerCuerpo(req);
      const ipPedida = String(E.params && E.params.ip || '').split('/')[0];
      const ctid = String(b.ctid || '');
      const hostkey = String(b.hostkey || '').trim();
      if (b.ip !== ipPedida) return enviar(res, 400, { error: `IP inesperada (${texto(b.ip, 40)}, el panel esperaba ${ipPedida})` });
      if (!/^\d{3,9}$/.test(ctid)) return enviar(res, 400, { error: 'número de contenedor no válido' });
      if (!/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostkey)) return enviar(res, 400, { error: 'clave SSH del LXC no válida' });
      escribir(KNOWN, `${ipPedida} ${hostkey}\n`);
      E.lxc = { ctid, ip: ipPedida, hostkey, modo: E.params.modo, versiones: texto(b.versiones, 200), registrado: Date.now() };
      E.fase = 'instalado';
      E.progreso = { ...(E.progreso || {}), estado: 'hecho', ts: Date.now() };
      delete E.token; delete E.scriptSha256; delete E.comando;
      try { fs.unlinkSync(SCRIPT_FILE); } catch { /* ya no está */ }
      guardar();
      setTimeout(sondear, 2000);
      return enviar(res, 200, { ok: true });
    }
    return enviar(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return enviar(res, 400, { error: e.message });
  }
}

// ---------- rutas de admin (con sesión; las llama admin.js) ----------
let tarea = null;   // actualización de Reth o Nimbus en curso o la última
function estadoAdmin() {
  const v = versionesRepo();
  const inst = (ultimo.estado && ultimo.estado.versions) || {};
  return {
    fase: E.fase || 'sin', params: E.params || porDefecto(), porDefecto: porDefecto(), progreso: E.progreso || null,
    lxc: E.lxc ? { ctid: E.lxc.ctid, ip: E.lxc.ip, modo: E.lxc.modo, registrado: E.lxc.registrado } : null,
    preparado: E.token ? { sha256: E.scriptSha256, expira: E.token.exp, comando: E.comando } : null,
    estado: ultimo.estado, estadoTs: ultimo.ts, error: ultimo.error,
    repo: { reth: v.RETH_VERSION || null, nimbus: v.NIMBUS_VERSION || null },
    actualizable: { reth: !!(inst.reth && v.RETH_VERSION && inst.reth !== v.RETH_VERSION), nimbus: !!(inst.nimbus && v.NIMBUS_VERSION && inst.nimbus !== v.NIMBUS_VERSION) },
    tarea, agente, reinicio, checkpoints: CHECKPOINTS, repoOk: !!REPO && fs.existsSync(path.join(DIR_ETH, 'crear-lxc-eth.sh')),
  };
}

async function admin(req, res, route, send, readBody) {
  if (req.method === 'GET' && route === 'eth') return send(res, 200, estadoAdmin());

  if (req.method === 'POST' && route === 'eth/preparar') {
    if (E.fase === 'instalado') return send(res, 409, { error: 'Ethereum ya está instalado.' });
    if (!REPO || !fs.existsSync(path.join(DIR_ETH, 'crear-lxc-eth.sh'))) return send(res, 409, { error: 'Falta la carpeta ethereum/ del repositorio: actualiza nodo-cripto.' });
    const v = validar(await readBody(req));
    if (v.error) return send(res, 400, { error: v.error });
    const pub = await clavePanel();
    const token = crypto.randomBytes(32).toString('base64url');
    const script = generarScript(v.ok, token, pub);
    escribir(SCRIPT_FILE, script);
    const sha = sha256(script);
    const url = `http://${lanIp()}:${PANEL_PORT}/eth/instalar.sh?t=${token}`;
    const cmd = `curl -fsS -o /root/nodo-eth.sh '${url}' && echo '${sha}  /root/nodo-eth.sh' | sha256sum -c && bash /root/nodo-eth.sh`;
    // El comando lleva la contraseña del script, igual que el script guardado: los dos en archivos 600
    E = { fase: 'preparado', params: v.ok, token: { hash: sha256(token), exp: Date.now() + TOKEN_MS }, scriptSha256: sha, comando: cmd, progreso: null };
    guardar();
    return send(res, 200, { ok: true, ...estadoAdmin() });
  }

  if (req.method === 'POST' && route === 'eth/cancelar') {
    if (E.fase === 'instalado') return send(res, 409, { error: 'Ya está instalado: usa «Olvidar» si quieres quitarlo del panel.' });
    try { fs.unlinkSync(SCRIPT_FILE); } catch { /* no estaba */ }
    E = { fase: 'sin', params: E.params };
    guardar();
    return send(res, 200, { ok: true, ...estadoAdmin() });
  }

  if (req.method === 'POST' && route === 'eth/olvidar') {
    if (E.fase !== 'instalado') return send(res, 409, { error: 'No hay ningún LXC de Ethereum registrado.' });
    const ctid = E.lxc.ctid;
    try { fs.unlinkSync(KNOWN); } catch { /* no estaba */ }
    E = { fase: 'sin', params: E.params };
    ultimo = { estado: null, ts: null, error: null };
    guardar();
    return send(res, 200, { ok: true, ctid, ...estadoAdmin() });
  }

  if (req.method === 'POST' && route === 'eth/servicio') {
    const { svc, accion } = await readBody(req);
    if (!SERVICIOS[svc] || !['start', 'stop', 'restart'].includes(accion)) return send(res, 400, { error: 'Acción no válida.' });
    // Parado desde el panel: sin avisos de caída y sin explorador en la web hasta que se arranque
    require('./parados').marcar([svc], accion === 'stop');
    await ssh(['servicio', svc, accion]);
    setTimeout(sondear, 1500);
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && route === 'eth/reiniciar-lxc') {
    if (E.fase !== 'instalado') return send(res, 409, { error: 'Ethereum no está instalado.' });
    await reiniciarLxc();
    return send(res, 200, { ok: true, ...estadoAdmin() });
  }

  if (req.method === 'POST' && route === 'eth/probar') {
    await sondear();
    return send(res, 200, estadoAdmin());
  }

  if (req.method === 'POST' && route === 'eth/actualizar') {
    const { prog } = await readBody(req);
    if (!SERVICIOS[prog]) return send(res, 400, { error: 'Programa no válido.' });
    if (tarea && tarea.running) return send(res, 409, { error: 'Ya hay una actualización en marcha.' });
    const v = versionesRepo();
    const args = prog === 'reth' ? ['actualizar', 'reth', v.RETH_VERSION, v.RETH_SHA256] : ['actualizar', 'nimbus', v.NIMBUS_VERSION, v.NIMBUS_ARCHIVO, v.NIMBUS_SHA256];
    if (args.some((a) => !a)) return send(res, 409, { error: 'Faltan versiones en ethereum/versiones.env.' });
    tarea = { prog, version: args[2], running: true, started: Date.now() };
    ssh(args, 15 * 60 * 1000).then((j) => { tarea = { ...tarea, running: false, ok: true, output: j.output, ended: Date.now() }; },
      (e) => { tarea = { ...tarea, running: false, ok: false, output: e.message, ended: Date.now() }; })
      .finally(() => setTimeout(sondear, 3000));
    return send(res, 200, { ok: true, tarea });
  }

  return send(res, 404, { error: 'no encontrado' });
}

// Parar / arrancar los dos (para «Parar todos los nodos» y el interruptor de Servicios)
async function todos(parar) {
  if (E.fase !== 'instalado') return;
  const orden = parar ? ['nimbus', 'reth'] : ['reth', 'nimbus'];
  for (const s of orden) await ssh(['servicio', s, parar ? 'stop' : 'start']).catch(() => {});
  setTimeout(sondear, 2000);
}

const instalado = () => E.fase === 'instalado';
// Test de red completo dentro del LXC (agente: «test»): IP pública, fugas de DNS y resolv.conf
async function testRed() {
  if (E.fase !== 'instalado') return null;
  try { return { ...(await ssh(['test'], 120000)), lxc: { ctid: E.lxc.ctid, ip: E.lxc.ip } }; }
  catch (e) { return { error: /orden no permitida/.test(e.message) ? 'el agente del LXC es antiguo: cópialo de nuevo (pct pull/push)' : e.message, lxc: { ctid: E.lxc.ctid, ip: E.lxc.ip } }; }
}

module.exports = { publico, admin, snapshot, logs, todos, instalado, iniciar, SERVICIOS, validar, generarScript, ipSalida: () => ipSalida, testRed, carpetas };
