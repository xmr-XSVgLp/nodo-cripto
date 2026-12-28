'use strict';
// Servicios parados a propósito desde el panel (Admin → Servicios) y grupos de servicios.
// - Lo que paras tú no avisa por SimpleX de que se ha caído (avisos.js mira es()).
// - La marca se quita al arrancarlo desde el panel, o sola si el servicio vuelve a estar en marcha después de
//   haberse parado (p. ej. tras reiniciar el nodo, si está activado).
// - La web de los exploradores (apps/mempool/serve-frontend.js) lee web-apagado.json para apagar las tarjetas
//   de las cadenas paradas (Bitcoin, Knots, Monero, Ethereum) y no abrir sus exploradores.
// Archivos: ~/.config/nodo-cripto/parados.json y ~/.config/nodo-cripto/web-apagado.json
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.homedir(), '.config', 'nodo-cripto');
const FILE = path.join(DIR, 'parados.json');
const WEB_FILE = path.join(DIR, 'web-apagado.json');

// Grupos de Admin → Servicios. principal: si lo paras, se para el grupo entero. alParar: otros servicios que
// dependen de este grupo y se paran con él. alArrancar: los que systemd arranca con él (Wants=).
const GRUPOS = [
  { id: 'bitcoin', nombre: 'Bitcoin Core', unidades: ['bitcoind', 'mempool-backend'], principal: 'bitcoind', alParar: ['electrs-ssl', 'electrs'], alArrancar: ['electrs', 'electrs-ssl'] },
  { id: 'electrum', nombre: 'Electrum (electrs)', unidades: ['electrs', 'electrs-ssl'], principal: 'electrs', alParar: ['mempool-backend'], alArrancar: ['bitcoind'] },
  { id: 'knots', nombre: 'Bitcoin Knots', unidades: ['bitcoind-knots', 'electrs-knots', 'electrs-knots-ssl', 'mempool-knots-backend'], principal: 'bitcoind-knots', alParar: [], alArrancar: [] },
  { id: 'monero', nombre: 'Monero', unidades: ['monerod', 'monero-vigilancia', 'monero-rpc-auth', 'xmr-explorer', 'xmr-explorer-ssl'], principal: 'monerod', alParar: [], alArrancar: [] },
  { id: 'ethereum', nombre: 'Ethereum', unidades: ['reth', 'nimbus'], eth: true, alParar: [], alArrancar: [] },
  { id: 'otros', nombre: 'Web, red y avisos', unidades: ['mempool-frontend', 'tor-nodo', 'i2pd-nodo', 'simplex-nodo', 'panel'], sinGrupo: true },
];
// Orden de parada (lo que depende de otro, antes); para arrancar, al revés
const ORDEN = ['mempool-frontend', 'mempool-backend', 'mempool-knots-backend', 'xmr-explorer-ssl', 'xmr-explorer', 'monero-vigilancia', 'electrs-ssl', 'electrs',
  'electrs-knots-ssl', 'electrs-knots', 'monero-rpc-auth', 'bitcoind', 'bitcoind-knots', 'monerod', 'simplex-nodo', 'i2pd-nodo', 'tor-nodo'];
const ordenar = (l) => [...new Set(l)].sort((a, b) => (ORDEN.indexOf(a) + 1 || 99) - (ORDEN.indexOf(b) + 1 || 99));

let P = null;   // { unidad: { desde, visto } } (visto: ya se ha visto parado después de marcarlo)
function cargar() {
  if (P) return P;
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); P = j && typeof j.unidades === 'object' && j.unidades ? j.unidades : {}; }
  catch { P = {}; }
  return P;
}
function guardar() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify({ unidades: P }, null, 1));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch { /* sin disco: queda en memoria */ }
}

// visto: ya se sabe que está parado (p. ej. el LXC de Ethereum apagado: si vuelve en marcha, se quita la marca)
function marcar(unidades, parado, visto = false) {
  cargar();
  let cambio = false;
  for (const u of unidades) {
    if (parado && !P[u]) { P[u] = { desde: Date.now(), visto }; cambio = true; }
    else if (parado && P[u]) { P[u].desde = Date.now(); if (visto) P[u].visto = true; cambio = true; }
    else if (!parado && P[u]) { delete P[u]; cambio = true; }
  }
  if (cambio) guardar();
}
const es = (u) => !!cargar()[u];
const lista = () => Object.keys(cargar());
const grupoDe = (u) => GRUPOS.find((g) => !g.sinGrupo && g.unidades.includes(u)) || null;

// Qué parar / arrancar para un grupo (solo los servicios que existen en este nodo: existe(u))
function plan(grupo, parar, existe) {
  const g = GRUPOS.find((x) => x.id === grupo && !x.sinGrupo);
  if (!g) return null;
  if (g.eth) return { g, unidades: [...g.unidades] };
  const l = ordenar([...g.unidades, ...(parar ? g.alParar : g.alArrancar)]).filter(existe);
  return { g, unidades: parar ? l : l.reverse() };
}

const ON = new Set(['active', 'activating', 'reloading']);
// estados: { unidad: 'active' | 'inactive' | … } con lo que se sabe ahora (servicios del nodo y del LXC de Ethereum)
function revisar(estados) {
  cargar();
  let cambio = false;
  for (const [u, m] of Object.entries(P)) {
    const a = estados[u];
    if (!a || a === 'unknown') continue;
    if (!m.visto && (a === 'inactive' || a === 'failed')) { m.visto = true; cambio = true; }
    // Ya estaba parado y ha vuelto a arrancar (no desde el panel): deja de contar como parado a propósito
    else if (m.visto && a === 'active') { delete P[u]; cambio = true; }
  }
  if (cambio) guardar();
}

// Cadenas apagadas para la web de los exploradores: paradas a propósito o con su servicio parado
let webPrevio = null;
function web(estados) {
  const off = (u) => es(u) || (estados[u] !== undefined && estados[u] !== 'unknown' && !ON.has(estados[u]));
  const w = {
    btc: off('bitcoind') || off('mempool-backend'),
    knots: off('bitcoind-knots'),
    xmr: off('monerod') || off('xmr-explorer'),
    eth: es('reth') || es('nimbus') || off('reth'),
  };
  const txt = JSON.stringify(w);
  if (txt !== webPrevio) {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(`${WEB_FILE}.tmp`, txt);
      fs.renameSync(`${WEB_FILE}.tmp`, WEB_FILE);
      webPrevio = txt;
    } catch { /* se reintenta en la siguiente vuelta */ }
  }
  return w;
}

module.exports = { GRUPOS, marcar, es, lista, grupoDe, plan, revisar, web, ordenar };
