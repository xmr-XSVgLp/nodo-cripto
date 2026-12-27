'use strict';
// Fuentes de precios del panel (Admin → Precios). Todas son APIs públicas sin clave.
// CoinGecko es la única que da gráficas, variaciones y capitalización (eso lo pide server.js aparte);
// aquí solo se piden los precios al contado de cada una. Cada fuente recibe (get, q), con q = pares activos,
// pide solo lo necesario para ellos y devuelve los pares que tenga:
//   btc_eur, btc_usd, xmr_eur, xmr_usd, xmr_btc (números; el par que no tenga, no aparece).
//   eth_eur, eth_usd, eth_btc: Ethereum.
//   xbt_eur, xbt_usd, xbt_btc: XBT, la moneda de la cadena BLAKE2b de Bitcoin Knots (NO es BTC; la dan xbt.live y NonKYC).
// En PRECIOS_FUENTES (nodo.conf) va la lista de las activas, en orden de prioridad: el precio que
// se muestra en el panel de cada par es el de la primera fuente activa que lo tenga.

// Pares que conoce el panel, en el orden en que se muestran. En PRECIOS_PARES (nodo.conf) van los activos
// (vacío: todos); solo se piden los activos, para gastar menos datos.
const PARES_INFO = [
  ['btc_eur', 'BTC/EUR'], ['btc_usd', 'BTC/USD'],
  ['xmr_eur', 'XMR/EUR'], ['xmr_usd', 'XMR/USD'], ['xmr_btc', 'XMR/BTC'],
  ['eth_eur', 'ETH/EUR'], ['eth_usd', 'ETH/USD'], ['eth_btc', 'ETH/BTC'],
  ['xbt_eur', 'XBT/EUR'], ['xbt_usd', 'XBT/USD'], ['xbt_btc', 'XBT/BTC'],
];
const PARES = PARES_INFO.map(([p]) => p);
const NOMBRE_PAR = Object.fromEntries(PARES_INFO);

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
function limpiar(o) {
  const out = {};
  for (const p of PARES) { const n = num(o[p]); if (n != null) out[p] = n; }
  if (!Object.keys(out).length) throw new Error('la respuesta no trae precios');
  return out;
}
// ¿Hace falta alguno de estos pares? (q: Set de pares activos)
const alguno = (q, ...pares) => pares.some((p) => q.has(p));

// Kraken nombra los pares a su manera (XXBTZEUR, XXMRXXBT, XETHZEUR…): se busca cada uno por sus dos monedas.
// Una petición por moneda, y solo si hace falta alguno de sus pares.
async function kraken(get, q) {
  const KR = 'https://api.kraken.com/0/public/Ticker?pair=';
  const leer = (j, base, quote) => {
    if (!j || !j.result) return null;
    const re = new RegExp(`^X?${base}[XZ]?${quote}$`);
    const k = Object.keys(j.result).find((x) => re.test(x));
    return k ? j.result[k].c && j.result[k].c[0] : null;
  };
  const out = {}; let error = null;
  for (const [base, pares] of [['XBT', ['btc_eur', 'btc_usd']], ['XMR', ['xmr_eur', 'xmr_usd', 'xmr_btc']], ['ETH', ['eth_eur', 'eth_usd', 'eth_btc']]]) {
    if (!alguno(q, ...pares)) continue;
    // Monero: Kraken lo quitó en algunos países, así que si una moneda falla no se pierden las demás
    try {
      const j = await get(`${KR}${pares.map((p) => base + p.split('_')[1].toUpperCase().replace('BTC', 'XBT')).join(',')}`);
      if (j.error && j.error.length && !j.result) throw new Error(String(j.error[0]));
      for (const p of pares) out[p] = leer(j, base, p.split('_')[1].toUpperCase().replace('BTC', 'XBT'));
    } catch (e) { error = error || e; }
  }
  if (!Object.values(out).some((v) => num(v) != null) && error) throw error;
  return limpiar(out);
}

async function bitstamp(get, q) {
  const BS = 'https://www.bitstamp.net/api/v2/ticker/';
  const out = {};
  for (const p of ['btc_eur', 'btc_usd', 'eth_eur', 'eth_usd', 'eth_btc']) {
    if (q.has(p)) out[p] = (await get(`${BS}${p.replace('_', '')}/`)).last;
  }
  return limpiar(out);
}

async function coinbase(get, q) {
  const out = {};
  for (const [moneda, base] of [['BTC', 'btc'], ['ETH', 'eth']]) {
    if (!alguno(q, `${base}_eur`, `${base}_usd`, `${base}_btc`)) continue;
    const j = await get(`https://api.coinbase.com/v2/exchange-rates?currency=${moneda}`);
    const r = (j && j.data && j.data.rates) || {};
    Object.assign(out, { [`${base}_eur`]: r.EUR, [`${base}_usd`]: r.USD, ...(base === 'eth' ? { eth_btc: r.BTC } : {}) });
  }
  return limpiar(out);
}

async function mempool(get) {
  const j = await get('https://mempool.space/api/v1/prices');
  return limpiar({ btc_eur: j.EUR, btc_usd: j.USD });
}

async function xbtlive(get) {
  // Precio de XBT (la cadena BLAKE2b de Knots), no de BTC
  const j = await get('https://xbt.live/api/v1/prices');
  return limpiar({ xbt_eur: j.EUR, xbt_usd: j.USD });
}

// NonKYC (nonkyc.io): un mercado por petición (solo los de pares activos). Sus pares en USDT se toman como USD.
// La respuesta trae lastPriceNumber (último precio) y bestBidNumber/bestAskNumber (se usa el medio si no hay último).
const NK_MERCADOS = { xbt_btc: 'XBT_BTC', xbt_usd: 'XBT_USDT', xmr_btc: 'XMR_BTC', xmr_usd: 'XMR_USDT', eth_btc: 'ETH_BTC', eth_usd: 'ETH_USDT', btc_usd: 'BTC_USDT' };
async function nonkyc(get, q) {
  const NK = 'https://api.nonkyc.io/api/v2/market/getbysymbol/';
  const out = {}; let error = null;
  for (const [par, m] of Object.entries(NK_MERCADOS)) {
    if (!q.has(par)) continue;
    try {
      const j = await get(NK + m);
      if (!j || j.isActive === false || j.isPaused === true) continue;   // mercado parado: no se usa
      const ult = num(j.lastPriceNumber ?? j.lastPrice);
      const bid = num(j.bestBidNumber ?? j.bestBid), ask = num(j.bestAskNumber ?? j.bestAsk);
      out[par] = ult ?? (bid && ask ? (bid + ask) / 2 : null);
    } catch (e) { error = error || e; }
  }
  if (!Object.values(out).some((v) => v != null) && error) throw error;
  return limpiar(out);
}

// Wagyu y ChangeNOW (como en Atomic Market) no son exchanges sino swaps: dan una cotización de cambio, con su
// comisión ya descontada, y no es la misma en los dos sentidos. De cada uno se piden los dos:
//   xmr_btc: los BTC que da por 1 XMR (vender XMR)
//   btc_xmr: los XMR que da por 1 BTC (comprar XMR)
// No cuentan para el precio principal de ningún par; se ven aparte, en la pestaña Swaps de la página Precios.
const SWAP_PARES = ['xmr_btc', 'btc_xmr'];
function limpiarSwap(o, errores) {
  const out = {};
  for (const p of SWAP_PARES) { const n = num(o[p]); if (n != null) out[p] = n; }
  if (!Object.keys(out).length) throw errores.find(Boolean) || new Error('la respuesta no trae precios');
  return out;
}
const WAGYU = { xmr: { chain: 0, token: 'XMR', simbolo: 'XMR', uno: '1000000000000', dec: 12 },        // piconeros
  btc: { chain: 20000000000001, token: 'bitcoin', simbolo: 'BTC', uno: '100000000', dec: 8 } };        // satoshis
async function wagyuCambio(get, de, a) {
  const D = WAGYU[de], A = WAGYU[a];
  const j = await get('https://api.wagyu.xyz/v2/swaps/quote', {
    fromChainId: D.chain, toChainId: A.chain, fromToken: D.token, toToken: A.token, fromAmount: D.uno,
  });
  if (!j || j.error || j.code) throw new Error(String((j && (j.message || j.error || j.code)) || 'sin respuesta'));
  if ((j.fromSymbol && j.fromSymbol !== D.simbolo) || (j.toSymbol && j.toSymbol !== A.simbolo) || String(j.fromAmount) !== D.uno) {
    throw new Error(`la cotización no es de 1 ${D.simbolo} a ${A.simbolo}`);
  }
  const t = String(j.toAmount);
  if (/^\d+$/.test(t)) return Number(t) / 10 ** A.dec;   // en la unidad mínima (satoshis, piconeros)
  if (/^\d*\.\d+$/.test(t)) return Number(t);              // por si la da ya en monedas
  throw new Error('la cotización no trae toAmount');
}
async function wagyu(get) {
  const out = {}, errores = [];
  try { out.xmr_btc = await wagyuCambio(get, 'xmr', 'btc'); } catch (e) { errores.push(e); }
  try { out.btc_xmr = await wagyuCambio(get, 'btc', 'xmr'); } catch (e) { errores.push(e); }
  return limpiarSwap(out, errores);
}
async function changenow(get) {
  const out = {}, errores = [];
  for (const [par, ruta] of [['xmr_btc', 'xmr_btc'], ['btc_xmr', 'btc_xmr']]) {
    try {
      const j = await get(`https://api.changenow.io/v1/exchange-amount/1/${ruta}`);
      if (!j || j.error) throw new Error(String((j && (j.message || j.error)) || 'sin respuesta'));
      out[par] = j.estimatedAmount;
    } catch (e) { errores.push(e); }
  }
  return limpiarSwap(out, errores);
}

// ---------- historial (se descarga una vez por fuente y par, para rellenar el historial guardado) ----------
// Cada función recibe (get, par) y devuelve [[milisegundos, precio], …], o null si esa fuente no tiene
// historial de ese par. Se piden velas diarias (lo más antiguo que dé cada una) y horarias (lo reciente);
// de cada vela se usa el cierre.
const velas = (lista, t, v) => (lista || []).map((x) => [Number(t(x)), num(v(x))]).filter((p) => p[1] != null && p[0] > 0);
const BASE = { btc: 'XBT', xmr: 'XMR', eth: 'ETH' };
async function krakenHist(get, par) {   // 720 velas: diarias (≈2 años) y horarias (30 días)
  const [b, c] = par.split('_');
  if (!BASE[b] || !['eur', 'usd', 'btc'].includes(c) || b === 'btc' && c === 'btc') return null;
  const out = [];
  for (const iv of [1440, 60]) {
    const j = await get(`https://api.kraken.com/0/public/OHLC?pair=${BASE[b]}${c === 'btc' ? 'XBT' : c.toUpperCase()}&interval=${iv}`);
    if (j.error && j.error.length && !j.result) throw new Error(String(j.error[0]));
    const k = Object.keys(j.result || {}).find((x) => x !== 'last');
    out.push(...velas(k && j.result[k], (x) => x[0] * 1000, (x) => x[4]));
  }
  return out;
}
// NonKYC: las velas de su gráfica (/market/candles, símbolo con barra: XMR/BTC; resolución en minutos).
// Responde { bars: [{ time, open, high, low, close, volume }] }; por si acaso también se lee el formato
// { t: [...], c: [...] } y una lista suelta. Diarias (hasta 1000) y horarias (30 días).
async function nonkycHist(get, par) {
  const m = NK_MERCADOS[par];
  if (!m) return null;
  const out = [], ahora = Math.floor(Date.now() / 1000);
  for (const [res, n] of [[1440, 1000], [60, 720]]) {
    const j = await get(`https://api.nonkyc.io/api/v2/market/candles?symbol=${encodeURIComponent(m.replace('_', '/'))}`
      + `&resolution=${res}&from=${ahora - n * res * 60}&to=${ahora}&countBack=${n}&firstDataRequest=1`);
    const ms = (t) => (Number(t) < 1e12 ? Number(t) * 1000 : Number(t));
    if (j && Array.isArray(j.t) && Array.isArray(j.c)) out.push(...velas(j.t.map((t, i) => [t, j.c[i]]), (x) => ms(x[0]), (x) => x[1]));
    else {
      const bars = Array.isArray(j) ? j : (j && (j.bars || j.data || j.candles)) || [];
      out.push(...velas(bars, (x) => ms(x.time ?? x.t ?? x.timestamp), (x) => x.close ?? x.c));
    }
  }
  // sin ninguna vela no se marca como descargado: se reintenta más tarde (puede que el mercado sea nuevo)
  if (!out.length) throw new Error('NonKYC no ha dado velas de este mercado');
  return out;
}
async function bitstampHist(get, par) {   // 1000 velas: diarias (≈3 años) y horarias (≈6 semanas)
  if (!['btc_eur', 'btc_usd', 'eth_eur', 'eth_usd', 'eth_btc'].includes(par)) return null;
  const out = [];
  for (const step of [86400, 3600]) {
    const j = await get(`https://www.bitstamp.net/api/v2/ohlc/${par.replace('_', '')}/?step=${step}&limit=1000`);
    out.push(...velas(j && j.data && j.data.ohlc, (x) => x.timestamp * 1000, (x) => x.close));
  }
  return out;
}
async function coinbaseHist(get, par) {   // 300 velas: diarias (≈10 meses) y horarias (≈12 días)
  if (!['btc_eur', 'btc_usd', 'eth_eur', 'eth_usd', 'eth_btc'].includes(par)) return null;
  const out = [];
  for (const g of [86400, 3600]) {
    const j = await get(`https://api.exchange.coinbase.com/products/${par.replace('_', '-').toUpperCase()}/candles?granularity=${g}`);
    if (!Array.isArray(j)) throw new Error(String((j && j.message) || 'respuesta inesperada'));
    out.push(...velas(j, (x) => x[0] * 1000, (x) => x[4]));   // [hora, mín, máx, apertura, cierre, volumen]
  }
  return out;
}
async function mempoolHist(get, par) {   // todo el historial de BTC de mempool.space
  if (!['btc_eur', 'btc_usd'].includes(par)) return null;
  const m = par.slice(4).toUpperCase();
  const j = await get(`https://mempool.space/api/v1/historical-price?currency=${m}`);
  return velas(j && j.prices, (x) => x.time * 1000, (x) => x[m]);
}
const CG_ID = { btc: 'bitcoin', xmr: 'monero', eth: 'ethereum' };
async function coingeckoHist(get, par) {   // la API gratuita da como mucho 365 días: diario y, de 90 días, por horas
  const [b, c] = par.split('_');
  if (!CG_ID[b] || !['eur', 'btc'].includes(c) || b === 'btc' && c === 'btc') return null;
  const out = [];
  for (const dias of [365, 90]) {
    // la API gratuita corta (429) si se le piden varias cosas seguidas: 20 s entre petición y petición
    await new Promise((r) => setTimeout(r, 20000));
    const j = await get(`https://api.coingecko.com/api/v3/coins/${CG_ID[b]}/market_chart?vs_currency=${c}&days=${dias}`);
    out.push(...velas(j && j.prices, (x) => x[0], (x) => x[1]));
  }
  return out;
}

// coingecko: sin función propia, la rellena server.js con lo que ya pide (gráficas y variaciones)
const FUENTES = [
  { id: 'coingecko', nombre: 'CoinGecko', web: 'https://www.coingecko.com', pares: ['btc_eur', 'xmr_eur', 'xmr_btc', 'eth_eur', 'eth_btc'], historial: coingeckoHist, nota: 'Gráficas, variaciones y capitalización',
    minutosMinimo: 10 },   // su API gratuita da 429 si se le pide a menudo (más aún por Tor): si no se le ponen minutos propios, como poco 10
  { id: 'kraken', nombre: 'Kraken', web: 'https://www.kraken.com', pares: ['btc_eur', 'btc_usd', 'xmr_eur', 'xmr_usd', 'xmr_btc', 'eth_eur', 'eth_usd', 'eth_btc'], pedir: kraken, historial: krakenHist, nota: 'Monero no está en todos los países' },
  { id: 'bitstamp', nombre: 'Bitstamp', web: 'https://www.bitstamp.net', pares: ['btc_eur', 'btc_usd', 'eth_eur', 'eth_usd', 'eth_btc'], pedir: bitstamp, historial: bitstampHist, nota: 'Bloquea las peticiones por Tor' },
  { id: 'coinbase', nombre: 'Coinbase', web: 'https://www.coinbase.com', pares: ['btc_eur', 'btc_usd', 'eth_eur', 'eth_usd', 'eth_btc'], pedir: coinbase, historial: coinbaseHist },
  { id: 'mempool', nombre: 'mempool.space', web: 'https://mempool.space', pares: ['btc_eur', 'btc_usd'], pedir: mempool, historial: mempoolHist },
  { id: 'nonkyc', nombre: 'NonKYC', web: 'https://nonkyc.io', pares: ['xbt_btc', 'xbt_usd', 'xmr_btc', 'xmr_usd', 'eth_btc', 'eth_usd', 'btc_usd'], pedir: nonkyc, historial: nonkycHist, nota: 'XBT, XMR y ETH contra BTC y USDT (como USD)' },
  { id: 'wagyu', nombre: 'Wagyu', web: 'https://wagyu.xyz', pares: ['xmr_btc'], swap: true, pedir: wagyu, nota: 'Swap: cambio de 1 XMR a BTC y de 1 BTC a XMR (con comisión)' },
  { id: 'changenow', nombre: 'ChangeNOW', web: 'https://changenow.io', pares: ['xmr_btc'], swap: true, pedir: changenow, nota: 'Swap: cambio de 1 XMR a BTC y de 1 BTC a XMR (con comisión)' },
  { id: 'xbtlive', nombre: 'xbt.live', web: 'https://xbt.live', pares: ['xbt_eur', 'xbt_usd'], pedir: xbtlive, nota: 'XBT, la moneda de la cadena de Bitcoin Knots (no es BTC)' },
];
const IDS = FUENTES.map((f) => f.id);
const POR_ID = Object.fromEntries(FUENTES.map((f) => [f.id, f]));

// Valor de PRECIOS_FUENTES → lista de ids (vacío o sin poner: todas, en el orden de arriba)
function leerLista(v) {
  if (v == null || String(v).trim() === '') return IDS.slice();
  return String(v).split(',').map((x) => x.trim()).filter((x, i, a) => IDS.includes(x) && a.indexOf(x) === i);
}
// Valor de PRECIOS_PARES → Set de pares activos (vacío o sin poner: todos)
function leerPares(v) {
  if (v == null || String(v).trim() === '') return new Set(PARES);
  return new Set(String(v).split(',').map((x) => x.trim()).filter((x) => PARES.includes(x)));
}
// Valor de PRECIOS_MINUTOS_FUENTE («kraken:1,coingecko:10») → { kraken: 1, coingecko: 10 }: cada cuántos minutos
// se pide a cada fuente. La que no está usa PRECIOS_MINUTOS.
function leerMinutos(v) {
  const out = {};
  for (const x of String(v || '').split(',')) {
    const m = /^\s*([a-z0-9]+)\s*:\s*(\d{1,4})\s*$/.exec(x);
    if (m && IDS.includes(m[1]) && +m[2] >= 1 && +m[2] <= 1440) out[m[1]] = +m[2];
  }
  return out;
}
const minutosValidos = (v) => v === '' || v.split(',').every((x, i, a) => {
  const m = /^([a-z0-9]+):(\d{1,4})$/.exec(x);
  return m && IDS.includes(m[1]) && +m[2] >= 1 && +m[2] <= 1440 && a.findIndex((y) => y.startsWith(`${m[1]}:`)) === i;
});
const paresValidos = (v) => v === '' || (/^[a-z_,]+$/.test(v) && v.split(',').every((x, i, a) => PARES.includes(x) && a.indexOf(x) === i));
const listaValida = (v) => v === '' || (/^[a-z,]+$/.test(v) && v.split(',').every((x, i, a) => IDS.includes(x) && a.indexOf(x) === i));

module.exports = { PARES, NOMBRE_PAR, SWAP_PARES, FUENTES, IDS, POR_ID, leerLista, listaValida, leerPares, paresValidos, leerMinutos, minutosValidos };
