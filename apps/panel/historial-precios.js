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
// Guarda los precios de una vuelta de una fuente: { btc_eur: 81234, … }
async function guardar(dir, fuente, precios, t = Date.now()) {
  if (!dir || !ID.test(fuente)) return;
  for (const [par, v] of Object.entries(precios || {})) {
    if (!PAR.test(par) || typeof v !== 'number' || !isFinite(v) || v <= 0) continue;
    const d = path.join(dir, fuente, par);
    try {
      await fs.promises.mkdir(d, { recursive: true });
      await fs.promises.appendFile(path.join(d, `${mes(t)}.csv`), `${t},${v}\n`);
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

module.exports = { guardar, guardados, leer, ultimoError: () => error };
