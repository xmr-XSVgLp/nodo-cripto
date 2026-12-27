// Historial de precios: cada precio que da cada fuente se guarda en la carpeta de precios (PRECIOS_DIR en
// nodo.conf; por defecto DATA_DIR/precios). Se puede mover a otro disco en Admin → Cadenas → Carpetas.
// Un archivo por fuente, par y mes (hora UTC): <carpeta>/<fuente>/<par>/<AAAA-MM>.csv, con una línea por precio:
//   <milisegundos desde 1970>,<precio>
// Unos 25 bytes por precio: con 10 fuentes, 5 pares cada una y una vuelta cada 5 min, unos 140 MB al año.
const fs = require('fs');
const path = require('path');

const ID = /^[a-z0-9]+$/;          // id de fuente (coingecko, kraken…)
const PAR = /^[a-z0-9]+_[a-z0-9]+$/;
const mes = (t) => { const d = new Date(t); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };

let error = null;   // último fallo al escribir: { mensaje, at }
// Lo que escribe en un mismo archivo va en cola (añadir precios y mezclar un historial descargado)
const colas = new Map();
function enCola(file, fn) {
  const p = (colas.get(file) || Promise.resolve()).then(fn, fn);
  colas.set(file, p.catch(() => {}));
  return p;
}
// Guarda los precios de una vuelta de una fuente: { btc_eur: 81234, … }
async function guardar(dir, fuente, precios, t = Date.now()) {
  if (!dir || !ID.test(fuente)) return;
  for (const [par, v] of Object.entries(precios || {})) {
    if (!PAR.test(par) || typeof v !== 'number' || !isFinite(v) || v <= 0) continue;
    const d = path.join(dir, fuente, par);
    try {
      await fs.promises.mkdir(d, { recursive: true });
      const file = path.join(d, `${mes(t)}.csv`);
      await enCola(file, () => fs.promises.appendFile(file, `${t},${v}\n`));
      error = null;
    } catch (e) {
      if (!error) console.error(`Historial de precios (${dir}): ${e.message}`);
      error = { mensaje: e.message, at: Date.now() };
    }
  }
  indiceAt = 0;   // hay datos nuevos: el índice se vuelve a leer
}

// Qué hay guardado: { fuente: [par, …] } (se lee de la carpeta como mucho cada minuto)
let indice = {}, indiceAt = 0, indiceDir = null;
async function guardados(dir) {
  if (dir === indiceDir && Date.now() - indiceAt < 60 * 1000) return indice;
  const out = {};
  try {
    for (const f of await fs.promises.readdir(dir)) {
      if (!ID.test(f)) continue;
      let pares = [];
      try { pares = (await fs.promises.readdir(path.join(dir, f))).filter((p) => PAR.test(p)); } catch { continue; }
      if (pares.length) out[f] = pares.sort();
    }
  } catch { /* la carpeta aún no existe */ }
  indice = out; indiceAt = Date.now(); indiceDir = dir;
  return out;
}

// Precios guardados de una fuente y un par entre dos fechas, como mucho «max» puntos: si hay más, se parte
// el tiempo en tramos iguales y de cada uno se queda el último precio (el «cierre»)
async function leer(dir, fuente, par, desde = 0, hasta = Date.now(), max = 500) {
  if (!ID.test(fuente) || !PAR.test(par)) return [];
  const d = path.join(dir, fuente, par);
  let files = [];
  try { files = (await fs.promises.readdir(d)).filter((f) => /^\d{4}-\d{2}\.csv$/.test(f)).sort(); } catch { return []; }
  const m0 = mes(desde), m1 = mes(hasta);
  const pts = [];
  for (const f of files) {
    const m = f.slice(0, 7);
    if (m < m0 || m > m1) continue;
    let txt = '';
    try { txt = await fs.promises.readFile(path.join(d, f), 'utf8'); } catch { continue; }
    for (const l of txt.split('\n')) {
      const i = l.indexOf(',');
      if (i < 1) continue;
      const t = +l.slice(0, i), v = +l.slice(i + 1);
      if (t >= desde && t <= hasta && isFinite(v) && v > 0) pts.push([t, v]);
    }
  }
  pts.sort((a, b) => a[0] - b[0]);
  if (pts.length <= max) return pts;
  const t0 = pts[0][0], paso = (pts[pts.length - 1][0] - t0) / max || 1;
  const out = [];
  for (const p of pts) {
    const k = Math.min(max - 1, Math.floor((p[0] - t0) / paso));
    if (out.length && out[out.length - 1].k === k) out[out.length - 1].p = p; else out.push({ k, p });
  }
  return out.map((x) => x.p);
}

// Historial descargado de una fuente (una vez por fuente y par): se mezcla con lo guardado, mes a mes.
// Un precio guardado no se pisa; los descargados que caen a menos de un minuto de uno guardado se descartan.
// Al terminar se deja <carpeta>/<fuente>/<par>/.descargado para no volver a pedirlo.
const MARCA = '.descargado';
async function descargado(dir, fuente, par) {
  try { await fs.promises.access(path.join(dir, fuente, par, MARCA)); return true; } catch { return false; }
}
async function mezclar(dir, fuente, par, puntos) {
  if (!ID.test(fuente) || !PAR.test(par)) throw new Error('fuente o par no válidos');
  const d = path.join(dir, fuente, par);
  await fs.promises.mkdir(d, { recursive: true });
  const porMes = new Map();
  for (const [t, v] of puntos) {
    if (!(t > 0) || !(v > 0) || t > Date.now()) continue;
    const m = mes(t);
    if (!porMes.has(m)) porMes.set(m, []);
    porMes.get(m).push([Math.round(t), v]);
  }
  let n = 0;
  for (const [m, nuevos] of porMes) {
    const file = path.join(d, `${m}.csv`);
    await enCola(file, async () => {
      let txt = '';
      try { txt = await fs.promises.readFile(file, 'utf8'); } catch { /* mes nuevo */ }
      const hay = [];
      for (const l of txt.split('\n')) { const i = l.indexOf(','); if (i > 0) { const t = +l.slice(0, i), v = +l.slice(i + 1); if (t > 0 && v > 0) hay.push([t, v]); } }
      hay.sort((a, b) => a[0] - b[0]);
      const cerca = (t) => {   // ¿hay uno guardado a menos de 1 minuto? (búsqueda binaria)
        let lo = 0, hi = hay.length - 1;
        while (lo <= hi) { const mi = (lo + hi) >> 1; if (Math.abs(hay[mi][0] - t) < 60e3) return true; if (hay[mi][0] < t) lo = mi + 1; else hi = mi - 1; }
        return false;
      };
      const vistos = new Set();
      const add = nuevos.filter(([t]) => !cerca(t) && !vistos.has(t) && vistos.add(t));
      if (!add.length) return;
      const todo = hay.concat(add).sort((a, b) => a[0] - b[0]);
      const tmp = `${file}.tmp`;
      await fs.promises.writeFile(tmp, todo.map(([t, v]) => `${t},${v}\n`).join(''));
      await fs.promises.rename(tmp, file);
      n += add.length;
    });
  }
  await fs.promises.writeFile(path.join(d, MARCA), `${new Date().toISOString()} ${n}\n`);
  indiceAt = 0;
  return n;
}

// Precio más alto y más bajo de una fuente y un par entre dos fechas, con su hora: { max: [t, v], min: [t, v] }
// (null si no hay ninguno). Los meses enteros dentro del rango se leen una vez y se recuerdan mientras el
// archivo no cambie; los de los bordes se recorren línea a línea.
const statsMes = new Map();   // archivo → { size, mtimeMs, max, min }
function recorrer(txt, desde, hasta, r) {
  for (const l of txt.split('\n')) {
    const i = l.indexOf(',');
    if (i < 1) continue;
    const t = +l.slice(0, i), v = +l.slice(i + 1);
    if (!(t >= desde && t <= hasta && isFinite(v) && v > 0)) continue;
    if (!r.max || v > r.max[1]) r.max = [t, v];
    if (!r.min || v < r.min[1]) r.min = [t, v];
  }
  return r;
}
async function extremos(dir, fuente, par, desde = 0, hasta = Date.now()) {
  if (!ID.test(fuente) || !PAR.test(par)) return null;
  const d = path.join(dir, fuente, par);
  let files = [];
  try { files = (await fs.promises.readdir(d)).filter((f) => /^\d{4}-\d{2}\.csv$/.test(f)).sort(); } catch { return null; }
  const m0 = mes(desde), m1 = mes(hasta);
  const r = { max: null, min: null };
  for (const f of files) {
    const m = f.slice(0, 7);
    if (m < m0 || m > m1) continue;
    const file = path.join(d, f);
    const y = +m.slice(0, 4), mm = +m.slice(5, 7);
    const ini = Date.UTC(y, mm - 1, 1), fin = Date.UTC(y, mm, 1) - 1;
    let parcial;
    if (ini >= desde && fin <= hasta) {
      let st; try { st = await fs.promises.stat(file); } catch { continue; }
      let c = statsMes.get(file);
      if (!c || c.size !== st.size || c.mtimeMs !== st.mtimeMs) {
        let txt = ''; try { txt = await fs.promises.readFile(file, 'utf8'); } catch { continue; }
        c = { size: st.size, mtimeMs: st.mtimeMs, ...recorrer(txt, -Infinity, Infinity, { max: null, min: null }) };
        statsMes.set(file, c);
      }
      parcial = c;
    } else {
      let txt = ''; try { txt = await fs.promises.readFile(file, 'utf8'); } catch { continue; }
      parcial = recorrer(txt, desde, hasta, { max: null, min: null });
    }
    if (parcial.max && (!r.max || parcial.max[1] > r.max[1])) r.max = parcial.max;
    if (parcial.min && (!r.min || parcial.min[1] < r.min[1])) r.min = parcial.min;
  }
  return r.max ? r : null;
}

module.exports = { guardar, guardados, leer, extremos, descargado, mezclar, ultimoError: () => error };
