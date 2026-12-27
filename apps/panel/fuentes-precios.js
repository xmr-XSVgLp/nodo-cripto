'use strict';
// Fuentes de precios del panel (Admin → Precios). Todas son APIs públicas sin clave.
// CoinGecko es la única que da gráficas, variaciones y capitalización (eso lo pide server.js aparte);
// aquí solo se piden los precios al contado de cada una. Cada fuente devuelve los pares que tenga:
//   btc_eur, btc_usd, xmr_eur, xmr_usd, xmr_btc (números; el par que no tenga, no aparece).
//   xbt_eur, xbt_usd, xbt_btc: XBT, la moneda de la cadena BLAKE2b de Bitcoin Knots (NO es BTC; la dan xbt.live y NonKYC).
// En PRECIOS_FUENTES (nodo.conf) va la lista de las activas, en orden de prioridad: el precio que
// se muestra en el panel de cada par es el de la primera fuente activa que lo tenga.

const PARES = ['btc_eur', 'btc_usd', 'xmr_eur', 'xmr_usd', 'xmr_btc', 'xbt_eur', 'xbt_usd', 'xbt_btc'];

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
function limpiar(o) {
  const out = {};
  for (const p of PARES) { const n = num(o[p]); if (n != null) out[p] = n; }
  if (!Object.keys(out).length) throw new Error('la respuesta no trae precios');
  return out;
}

// Kraken nombra los pares a su manera (XXBTZEUR, XXMRXXBT…): se busca cada uno por sus dos monedas
async function kraken(get) {
  const KR = 'https://api.kraken.com/0/public/Ticker?pair=';
  const leer = (j, base, quote) => {
    if (!j || !j.result) return null;
    const re = new RegExp(`^X?${base}[XZ]?${quote}$`);
    const k = Object.keys(j.result).find((x) => re.test(x));
    return k ? j.result[k].c && j.result[k].c[0] : null;
  };
  const btc = await get(`${KR}XBTEUR,XBTUSD`);
  if (btc.error && btc.error.length && !btc.result) throw new Error(String(btc.error[0]));
  const out = { btc_eur: leer(btc, 'XBT', 'EUR'), btc_usd: leer(btc, 'XBT', 'USD') };
  // Monero: Kraken lo quitó en algunos países, así que si falla no se pierde el precio de Bitcoin
  try {
    const xmr = await get(`${KR}XMREUR,XMRUSD,XMRXBT`);
    Object.assign(out, { xmr_eur: leer(xmr, 'XMR', 'EUR'), xmr_usd: leer(xmr, 'XMR', 'USD'), xmr_btc: leer(xmr, 'XMR', 'XBT') });
  } catch { /* sin XMR */ }
  return limpiar(out);
}

async function bitstamp(get) {
  const BS = 'https://www.bitstamp.net/api/v2/ticker/';
  const eur = await get(`${BS}btceur/`);
  const usd = await get(`${BS}btcusd/`);
  return limpiar({ btc_eur: eur.last, btc_usd: usd.last });
}

async function coinbase(get) {
  const j = await get('https://api.coinbase.com/v2/exchange-rates?currency=BTC');
  const r = (j && j.data && j.data.rates) || {};
  return limpiar({ btc_eur: r.EUR, btc_usd: r.USD });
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

// NonKYC (nonkyc.io): un mercado por petición. Sus pares en USDT se toman como USD.
// La respuesta trae lastPriceNumber (último precio) y bestBidNumber/bestAskNumber (se usa el medio si no hay último).
async function nonkyc(get) {
  const NK = 'https://api.nonkyc.io/api/v2/market/getbysymbol/';
  const MERCADOS = { xbt_btc: 'XBT_BTC', xbt_usd: 'XBT_USDT', xmr_btc: 'XMR_BTC', xmr_usd: 'XMR_USDT', btc_usd: 'BTC_USDT' };
  const out = {}; let error = null;
  for (const [par, m] of Object.entries(MERCADOS)) {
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

// Wagyu y ChangeNOW (como en Atomic Market): cotización de cambio de 1 XMR a BTC, con su comisión ya
// descontada; no es precio de mercado, así que van al final por defecto.
const WAGYU_1XMR = '1000000000000';   // 1 XMR en piconeros
async function wagyu(get) {
  const j = await get('https://api.wagyu.xyz/v2/swaps/quote', {
    fromChainId: 0, toChainId: 20000000000001, fromToken: 'XMR', toToken: 'bitcoin', fromAmount: WAGYU_1XMR,
  });
  if (!j || j.error || j.code) throw new Error(String((j && (j.message || j.error || j.code)) || 'sin respuesta'));
  if ((j.fromSymbol && j.fromSymbol !== 'XMR') || (j.toSymbol && j.toSymbol !== 'BTC') || String(j.fromAmount) !== WAGYU_1XMR) {
    throw new Error('la cotización no es de 1 XMR a BTC');
  }
  if (!/^\d+$/.test(String(j.toAmount))) throw new Error('la cotización no trae toAmount');
  return limpiar({ xmr_btc: Number(j.toAmount) / 1e8 });   // satoshis → BTC
}
async function changenow(get) {
  const j = await get('https://api.changenow.io/v1/exchange-amount/1/xmr_btc');
  if (!j || j.error) throw new Error(String((j && (j.message || j.error)) || 'sin respuesta'));
  return limpiar({ xmr_btc: j.estimatedAmount });
}

// coingecko: sin función propia, la rellena server.js con lo que ya pide (gráficas y variaciones)
const FUENTES = [
  { id: 'coingecko', nombre: 'CoinGecko', web: 'https://www.coingecko.com', pares: ['btc_eur', 'xmr_eur', 'xmr_btc'], nota: 'Gráficas, variaciones y capitalización' },
  { id: 'kraken', nombre: 'Kraken', web: 'https://www.kraken.com', pares: ['btc_eur', 'btc_usd', 'xmr_eur', 'xmr_usd', 'xmr_btc'], pedir: kraken, nota: 'Monero no está en todos los países' },
  { id: 'bitstamp', nombre: 'Bitstamp', web: 'https://www.bitstamp.net', pares: ['btc_eur', 'btc_usd'], pedir: bitstamp, nota: 'Bloquea las peticiones por Tor' },
  { id: 'coinbase', nombre: 'Coinbase', web: 'https://www.coinbase.com', pares: ['btc_eur', 'btc_usd'], pedir: coinbase },
  { id: 'mempool', nombre: 'mempool.space', web: 'https://mempool.space', pares: ['btc_eur', 'btc_usd'], pedir: mempool },
  { id: 'nonkyc', nombre: 'NonKYC', web: 'https://nonkyc.io', pares: ['xbt_btc', 'xbt_usd', 'xmr_btc', 'xmr_usd', 'btc_usd'], pedir: nonkyc, nota: 'XBT y XMR contra BTC y USDT (como USD)' },
  { id: 'wagyu', nombre: 'Wagyu', web: 'https://wagyu.xyz', pares: ['xmr_btc'], pedir: wagyu, nota: 'Cotización de cambio de 1 XMR (con comisión)' },
  { id: 'changenow', nombre: 'ChangeNOW', web: 'https://changenow.io', pares: ['xmr_btc'], pedir: changenow, nota: 'Cotización de cambio de 1 XMR (con comisión)' },
  { id: 'xbtlive', nombre: 'xbt.live', web: 'https://xbt.live', pares: ['xbt_eur', 'xbt_usd'], pedir: xbtlive, nota: 'XBT, la moneda de la cadena de Bitcoin Knots (no es BTC)' },
];
const IDS = FUENTES.map((f) => f.id);
const POR_ID = Object.fromEntries(FUENTES.map((f) => [f.id, f]));

// Valor de PRECIOS_FUENTES → lista de ids (vacío o sin poner: todas, en el orden de arriba)
function leerLista(v) {
  if (v == null || String(v).trim() === '') return IDS.slice();
  return String(v).split(',').map((x) => x.trim()).filter((x, i, a) => IDS.includes(x) && a.indexOf(x) === i);
}
const listaValida = (v) => v === '' || (/^[a-z,]+$/.test(v) && v.split(',').every((x, i, a) => IDS.includes(x) && a.indexOf(x) === i));

module.exports = { PARES, FUENTES, IDS, POR_ID, leerLista, listaValida };
