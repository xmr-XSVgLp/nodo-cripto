// Código QR en SVG, sin dependencias (para la invitación de SimpleX en Admin → Avisos).
// Modo byte (UTF-8), versiones 1–10, corrección M (o L si no cabe): hasta 271 bytes, de sobra para un enlace
// corto de SimpleX. Sigue la norma ISO/IEC 18004 (el mismo método que la librería de Project Nayuki).
//   qrSvg(texto) -> '<svg …>' o null si no cabe
'use strict';

// Por versión (índice 1–10): códigos de corrección por bloque y número de bloques
const ECC = { L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18], M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26] };
const BLOQUES = { L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4], M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5] };
const FORMATO = { L: 1, M: 0 };

function modulosDatos(v) {
  let r = (16 * v + 128) * v + 64;
  if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; }
  return r;
}
const palabras = (v) => Math.floor(modulosDatos(v) / 8);
const palabrasDatos = (v, n) => palabras(v) - ECC[n][v] * BLOQUES[n][v];

// Aritmética en GF(256) con el polinomio 0x11D y Reed-Solomon
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; }
  return z & 255;
}
function rsDivisor(grado) {
  const r = new Array(grado).fill(0); r[grado - 1] = 1;
  let raiz = 1;
  for (let i = 0; i < grado; i++) {
    for (let j = 0; j < grado; j++) { r[j] = gfMul(r[j], raiz); if (j + 1 < grado) r[j] ^= r[j + 1]; }
    raiz = gfMul(raiz, 2);
  }
  return r;
}
function rsResto(datos, div) {
  const r = new Array(div.length).fill(0);
  for (const b of datos) {
    const f = b ^ r.shift(); r.push(0);
    for (let i = 0; i < div.length; i++) r[i] ^= gfMul(div[i], f);
  }
  return r;
}

function posAlineacion(v) {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2, tam = v * 4 + 17;
  const paso = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
  const r = [6];
  for (let p = tam - 7; r.length < n; p -= paso) r.splice(1, 0, p);
  return r;
}

// Datos + corrección, repartidos en bloques e intercalados
function codigos(datos, v, n) {
  const nb = BLOQUES[n][v], ecc = ECC[n][v], raw = palabras(v);
  const cortos = nb - (raw % nb), largoCorto = Math.floor(raw / nb);
  const div = rsDivisor(ecc), bloques = [];
  for (let i = 0, k = 0; i < nb; i++) {
    const d = datos.slice(k, k + largoCorto - ecc + (i < cortos ? 0 : 1)); k += d.length;
    const b = d.concat(rsResto(d, div));
    if (i < cortos) b.splice(d.length, 0, null);   // hueco para alinear con los bloques largos
    bloques.push(b);
  }
  const r = [];
  for (let i = 0; i < bloques[0].length; i++) for (const b of bloques) if (b[i] !== null) r.push(b[i]);
  return r;
}

function matriz(texto) {
  const bytes = [...Buffer.from(String(texto), 'utf8')];
  let v = 0, nivel = null;
  for (const n of ['M', 'L']) {
    for (let x = 1; x <= 10 && !v; x++) if (4 + (x < 10 ? 8 : 16) + bytes.length * 8 <= palabrasDatos(x, n) * 8) { v = x; nivel = n; }
    if (v) break;
  }
  if (!v) return null;
  // Flujo de bits: modo byte, longitud, datos, terminador y relleno
  const bits = [];
  const poner = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  poner(4, 4); poner(bytes.length, v < 10 ? 8 : 16); for (const b of bytes) poner(b, 8);
  const cap = palabrasDatos(v, nivel) * 8;
  poner(0, Math.min(4, cap - bits.length));
  poner(0, (8 - (bits.length % 8)) % 8);
  for (let p = 0xEC; bits.length < cap; p ^= 0xEC ^ 0x11) poner(p, 8);
  const datos = [];
  for (let i = 0; i < bits.length; i += 8) datos.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  const cw = codigos(datos, v, nivel);

  const tam = v * 4 + 17;
  const m = Array.from({ length: tam }, () => new Array(tam).fill(false));
  const fn = Array.from({ length: tam }, () => new Array(tam).fill(false));
  const set = (x, y, on) => { m[y][x] = on; fn[y][x] = true; };
  // Patrones fijos: temporización, buscadores, alineación, formato (provisional) y versión
  for (let i = 0; i < tam; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [tam - 4, 3], [3, tam - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < tam && y >= 0 && y < tam) set(x, y, d !== 2 && d !== 4);
    }
  }
  const al = posAlineacion(v);
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  function formato(mask) {
    const d = (FORMATO[nivel] << 3) | mask;
    let r = d; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
    const b = ((d << 10) | r) ^ 0x5412, bit = (i) => ((b >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(tam - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, tam - 15 + i, bit(i));
    set(8, tam - 8, true);
  }
  formato(0);
  if (v >= 7) {
    let r = v; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1F25);
    const b = (v << 12) | r;
    for (let i = 0; i < 18; i++) { const on = ((b >>> i) & 1) === 1, a = tam - 11 + (i % 3), c = Math.floor(i / 3); set(a, c, on); set(c, a, on); }
  }
  // Datos en zigzag, de dos en dos columnas desde la derecha
  let i = 0;
  for (let der = tam - 1; der >= 1; der -= 2) {
    if (der === 6) der = 5;
    for (let vert = 0; vert < tam; vert++) for (let j = 0; j < 2; j++) {
      const x = der - j, y = ((der + 1) & 2) === 0 ? tam - 1 - vert : vert;
      if (!fn[y][x] && i < cw.length * 8) { m[y][x] = ((cw[i >>> 3] >>> (7 - (i & 7))) & 1) === 1; i++; }
    }
  }
  // Máscara: la de menos penalización
  const MASK = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0];
  const aplicar = (k) => { for (let y = 0; y < tam; y++) for (let x = 0; x < tam; x++) if (!fn[y][x] && MASK[k](x, y)) m[y][x] = !m[y][x]; };
  let mejor = 0, menor = Infinity;
  for (let k = 0; k < 8; k++) {
    aplicar(k); formato(k);
    const p = penalizacion(m, tam);
    if (p < menor) { menor = p; mejor = k; }
    aplicar(k);
  }
  aplicar(mejor); formato(mejor);
  return { m, tam, version: v, nivel, mascara: mejor };
}

function penalizacion(m, tam) {
  let p = 0, oscuros = 0;
  const linea = (get) => {
    for (let a = 0; a < tam; a++) {
      let run = 1;
      for (let b = 1; b <= tam; b++) {
        if (b < tam && get(a, b) === get(a, b - 1)) run++;
        else { if (run >= 5) p += run - 2; run = 1; }
      }
      for (let b = 0; b + 10 < tam + 1; b++) {
        const s = [];
        for (let k = 0; k < 11; k++) s.push(b + k < tam && get(a, b + k) ? 1 : 0);
        const t = s.join('');
        if (t === '10111010000' || t === '00001011101') p += 40;
      }
    }
  };
  linea((a, b) => m[a][b]); linea((a, b) => m[b][a]);
  for (let y = 0; y < tam - 1; y++) for (let x = 0; x < tam - 1; x++) {
    const c = m[y][x];
    if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3;
  }
  for (const f of m) for (const c of f) if (c) oscuros++;
  const total = tam * tam;
  p += Math.ceil(Math.abs(oscuros * 20 - total * 10) / total - 1) * 10;
  return p;
}

function qrSvg(texto) {
  const q = matriz(texto);
  if (!q) return null;
  const borde = 4, n = q.tam + borde * 2;
  let d = '';
  for (let y = 0; y < q.tam; y++) for (let x = 0; x < q.tam; x++) if (q.m[y][x]) d += `M${x + borde},${y + borde}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

module.exports = { qrSvg, matriz, _prueba: { rsDivisor, rsResto, posAlineacion, palabrasDatos, codigos } };
