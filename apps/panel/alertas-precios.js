// Herramientas → Alertas de precios: avisa por SimpleX (y lo apunta en la página) cuando un precio pasa por encima o
// por debajo de un valor. Dos tipos:
// - par: el precio principal de un par (el mismo de la página Precios, según la prioridad de Admin → Precios).
// - swap: lo que da Wagyu o ChangeNOW (o el mejor de los dos) en un sentido: BTC por 1 XMR, o XMR por 1 BTC.
// No pide nada a internet: usa los precios que ya recoge el panel, y se mira cada 30 s.
// Una alerta avisa al cumplirse; se vuelve a armar cuando el precio se aleja un 0,5 % al otro lado del valor (para no
// avisar sin parar si el precio baila justo en el límite). Con «solo una vez» se pausa después de avisar.
// Se guardan solo en este nodo (~/.config/nodo-cripto/alertas-precios.json).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(os.homedir(), '.config', 'nodo-cripto', 'alertas-precios.json');
const MAX = 100;
const HOLGURA = 0.005;   // 0,5 %: cuánto tiene que alejarse el precio para volver a armar la alerta
const SWAPS = { wagyu: 'Wagyu', changenow: 'ChangeNOW', mejor: 'el mejor swap' };
const SENTIDOS = { xmr_btc: { de: 'XMR', a: 'BTC' }, btc_xmr: { de: 'BTC', a: 'XMR' } };

function leer() {
  try { return { alertas: [], actividad: [], ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch { return { alertas: [], actividad: [] }; }
}
let A = leer();
function guardar() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
    const tmp = `${FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(A), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error('alertas de precios: no se pudo guardar', e.message); }
}

// ---------- formato ----------
const SIMBOLO = { EUR: '€', USD: '$' };
function num(v, moneda) {
  const fiat = moneda === 'EUR' || moneda === 'USD';
  const dec = fiat ? (v >= 100 ? 2 : v >= 1 ? 4 : 6) : v >= 100 ? 2 : v >= 1 ? 4 : 8;
  const t = Number(v).toLocaleString('es-ES', { minimumFractionDigits: fiat && v >= 100 ? 2 : 0, maximumFractionDigits: dec });
  return moneda === 'USD' ? `${t} $` : `${t} ${SIMBOLO[moneda] || moneda}`;
}
const monedas = (par) => { const [b, c] = par.split('_'); return { base: b.toUpperCase(), cotiza: c.toUpperCase() }; };
function titulo(a) {
  if (a.tipo === 'par') { const m = monedas(a.par); return `${m.base}/${m.cotiza}`; }
  const s = SENTIDOS[a.sentido];
  return `${SWAPS[a.swap]}: 1 ${s.de} → ${s.a}`;
}
const monedaValor = (a) => (a.tipo === 'par' ? monedas(a.par).cotiza : SENTIDOS[a.sentido].a);
const condTxt = (a) => `${a.cond === 'encima' ? 'por encima de' : 'por debajo de'} ${num(a.valor, monedaValor(a))}`;

// ---------- precios actuales ----------
let avisar = () => {};
let fuentePrecios = () => ({ pares: {}, swaps: {}, nombres: {} });
// Valor ahora de una alerta: { v, de } (de = quién lo da) o null si no hay precio reciente
function ahora(a, P) {
  if (a.tipo === 'par') {
    const x = P.pares[a.par];
    return x ? { v: x.precio, de: String(x.fuente).split('+').map((f) => P.nombres[f] || f).join(' + ') } : null;
  }
  const ids = a.swap === 'mejor' ? Object.keys(P.swaps) : [a.swap];
  let mejor = null;
  for (const id of ids) {
    const v = P.swaps[id] && P.swaps[id][a.sentido];
    if (v && (!mejor || v > mejor.v)) mejor = { v, de: P.nombres[id] || id };   // en los dos sentidos, más es mejor
  }
  return mejor;
}

function apuntar(a, texto) {
  A.actividad.unshift({ ts: Date.now(), id: a.id, tipo: a.cond, texto });
  A.actividad = A.actividad.slice(0, 200);
  avisar(texto);
}

function revisar() {
  let P;
  try { P = fuentePrecios(); } catch { return; }
  let cambios = false;
  for (const a of A.alertas) {
    const x = ahora(a, P);
    a.ahora = x ? x.v : null;
    if (!a.activa || !x) continue;
    const cumple = a.cond === 'encima' ? x.v > a.valor : x.v < a.valor;
    if (cumple && a.armada !== false) {
      a.armada = false; a.avisada = Date.now(); a.precioAviso = x.v; cambios = true;
      const icono = a.cond === 'encima' ? '📈' : '📉';
      const que = a.tipo === 'par'
        ? `${icono} *Alerta de precio*: ${titulo(a)} está en ${num(x.v, monedaValor(a))} (${condTxt(a)})\nFuente: ${x.de}`
        : `${icono} *Alerta de swap*: ${x.de} da ${num(x.v, monedaValor(a))} por 1 ${SENTIDOS[a.sentido].de} (${condTxt(a)})`;
      apuntar(a, `${que}${a.nota ? `\n${a.nota}` : ''}${a.unaVez ? '\n(Solo una vez: la alerta queda en pausa.)' : ''}`);
      if (a.unaVez) a.activa = false;
    } else if (!cumple && a.armada === false) {
      // Se vuelve a armar cuando se aleja del valor un poco al otro lado
      const lejos = a.cond === 'encima' ? x.v < a.valor * (1 - HOLGURA) : x.v > a.valor * (1 + HOLGURA);
      if (lejos) { a.armada = true; cambios = true; }
    }
  }
  if (cambios) guardar();
}

// ---------- página ----------
function opciones() {
  let P = { pares: {}, swaps: {}, nombres: {} };
  try { P = fuentePrecios(); } catch { /* sin precios */ }
  return {
    pares: Object.entries(P.pares).map(([par, x]) => ({ id: par, nombre: `${monedas(par).base}/${monedas(par).cotiza}`, moneda: monedas(par).cotiza, ahora: x.precio })),
    swaps: Object.keys(P.swaps).map((id) => ({ id, nombre: P.nombres[id] || id, ahora: P.swaps[id] })),
  };
}
function publica(a) {
  return { id: a.id, tipo: a.tipo, par: a.par || null, swap: a.swap || null, sentido: a.sentido || null, cond: a.cond, valor: a.valor,
    nota: a.nota || '', unaVez: !!a.unaVez, activa: !!a.activa, armada: a.armada !== false, avisada: a.avisada || null,
    precioAviso: a.precioAviso ?? null, ahora: a.ahora ?? null, titulo: titulo(a), moneda: monedaValor(a),
    ahoraTxt: a.ahora != null ? num(a.ahora, monedaValor(a)) : null, valorTxt: num(a.valor, monedaValor(a)) };
}
function datos() {
  return { alertas: A.alertas.map(publica), actividad: A.actividad.slice(0, 100), max: MAX, ...opciones() };
}

async function admin(req, res, route, send, readBody) {
  try {
    if (req.method === 'GET' && route === 'alertas') { revisarSinAviso(); return send(res, 200, datos()); }
    if (req.method !== 'POST') return send(res, 404, { error: 'no encontrado' });
    const b = await readBody(req);
    if (route === 'alertas/nueva') {
      if (A.alertas.length >= MAX) return send(res, 400, { error: `Como mucho ${MAX} alertas.` });
      const tipo = b.tipo === 'swap' ? 'swap' : 'par';
      const cond = b.cond === 'debajo' ? 'debajo' : b.cond === 'encima' ? 'encima' : null;
      const valor = Number(String(b.valor ?? '').replace(',', '.'));
      if (!cond) return send(res, 400, { error: 'Elige «por encima de» o «por debajo de».' });
      if (!Number.isFinite(valor) || valor <= 0) return send(res, 400, { error: 'Pon un precio mayor que 0.' });
      const a = { id: crypto.randomBytes(6).toString('hex'), tipo, cond, valor, creada: Date.now(), activa: true, armada: true,
        unaVez: !!b.unaVez, nota: String(b.nota || '').replace(/[\x00-\x1f\x7f*_~`]/g, '').trim().slice(0, 60) };
      if (tipo === 'par') {
        if (!/^[a-z]{3,4}_[a-z]{3,4}$/.test(String(b.par || ''))) return send(res, 400, { error: 'Elige el par.' });
        a.par = b.par;
      } else {
        if (!SWAPS[b.swap]) return send(res, 400, { error: 'Elige el swap.' });
        if (!SENTIDOS[b.sentido]) return send(res, 400, { error: 'Elige el sentido del cambio.' });
        a.swap = b.swap; a.sentido = b.sentido;
      }
      A.alertas.push(a); guardar();
      revisar();
      return send(res, 200, datos());
    }
    const a = A.alertas.find((x) => x.id === String(b.id || ''));
    if (route === 'alertas/quitar') {
      if (!a) return send(res, 404, { error: 'No encuentro esa alerta.' });
      A.alertas = A.alertas.filter((x) => x !== a); guardar();
      return send(res, 200, datos());
    }
    if (route === 'alertas/activar') {
      if (!a) return send(res, 404, { error: 'No encuentro esa alerta.' });
      a.activa = !!b.activa; if (a.activa) a.armada = true;
      guardar(); revisar();
      return send(res, 200, datos());
    }
    if (route === 'alertas/borrar-actividad') { A.actividad = []; guardar(); return send(res, 200, datos()); }
    return send(res, 404, { error: 'no encontrado' });
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
}
// Al abrir la página: solo pone al día el precio de ahora (los avisos los da la vuelta de cada 30 s)
function revisarSinAviso() {
  let P; try { P = fuentePrecios(); } catch { return; }
  for (const a of A.alertas) { const x = ahora(a, P); a.ahora = x ? x.v : null; }
}

// precios: () => { pares: { par: { precio, fuente } }, swaps: { id: { xmr_btc, btc_xmr } }, nombres: { id: nombre } },
// solo con precios recientes
function iniciar({ aviso, precios }) {
  avisar = aviso; fuentePrecios = precios;
  setTimeout(() => { revisar(); setInterval(revisar, 30 * 1000); }, 15 * 1000);
}

module.exports = { iniciar, admin, _prueba: { revisar, num, A: () => A } };
