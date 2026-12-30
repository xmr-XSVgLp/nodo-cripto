// nodo-cripto: precios de BTC en EUR y USD sacados del panel del nodo (/api/prices.json y /api/prices/history).
// El panel ya los pide por Tor o por internet según Admin → Precios (o no los pide), así que mempool no conecta
// con ningún exchange. install.sh copia este archivo a backend/src/tasks/price-feeds/ y aplica
// price-updater.patch, que deja este como el único origen de precios.
import * as http from 'http';
import logger from '../../logger';
import priceUpdater, { PriceFeed, PriceHistory } from '../price-updater';

const PANEL = (process.env.NODO_PANEL_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const PARES: { [currency: string]: string } = { USD: 'btc_usd', EUR: 'btc_eur' };
const MAX_BYTES = 8 * 1024 * 1024;

function getJson(ruta: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.get(PANEL + ruta, { timeout: 15000 }, (res) => {
      const trozos: Buffer[] = [];
      let n = 0;
      res.on('data', (d: Buffer) => {
        n += d.length;
        if (n > MAX_BYTES) {
          req.destroy(new Error('respuesta demasiado grande'));
        } else {
          trozos.push(d);
        }
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`el panel contesta HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(Buffer.concat(trozos).toString()));
        } catch (e) {
          reject(e);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('el panel no contesta')));
    req.on('error', reject);
  });
}

function mediana(l: number[]): number {
  const s = l.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

class PanelApi implements PriceFeed {
  public name: string = 'nodo-cripto';
  public currencies: string[] = Object.keys(PARES);
  public url: string = PANEL + '/api/prices.json';
  public urlHist: string = PANEL + '/api/prices/history';

  /** @asyncUnsafe */
  public async $fetchPrice(currency): Promise<number> {
    const j = await getJson('/api/prices.json');
    const p = j && j.prices && j.prices[PARES[currency]];
    return p && typeof p.price === 'number' && p.price > 0 ? Math.round(p.price) : -1;
  }

  // 'day': todo lo que guarda el panel, un precio por día; 'hour': el último mes, uno por hora.
  // El panel da como mucho ~500 puntos por serie, así que se piden varios rangos y se juntan.
  /** @asyncUnsafe */
  public async $fetchRecentPrice(currencies: string[], type: 'hour' | 'day'): Promise<PriceHistory> {
    const paso = type === 'day' ? 86400 : 3600;
    const rangos = type === 'day' ? ['all', '1y'] : ['30d', '7d', '24h'];
    const grupos: { [time: number]: { [currency: string]: number[] } } = {};
    for (const currency of currencies) {
      const par = PARES[currency];
      if (!par) {
        continue;
      }
      for (const rango of rangos) {
        let j: any;
        try {
          j = await getJson(`/api/prices/history?pair=${par}&range=${rango}`);
        } catch (e) {
          logger.debug(`nodo-cripto: no se puede leer el historial ${par} (${rango}) del panel: ${e instanceof Error ? e.message : e}`, logger.tags.mining);
          continue;
        }
        for (const serie of (j && Array.isArray(j.series) ? j.series : [])) {
          for (const pt of (Array.isArray(serie.points) ? serie.points : [])) {
            if (!Array.isArray(pt) || typeof pt[0] !== 'number' || typeof pt[1] !== 'number' || !(pt[1] > 0)) {
              continue;
            }
            const t = Math.floor(pt[0] / 1000 / paso) * paso;
            const g = grupos[t] = grupos[t] || {};
            (g[currency] = g[currency] || []).push(pt[1]);
          }
        }
      }
    }
    const historial: PriceHistory = {};
    for (const t of Object.keys(grupos)) {
      const precios = priceUpdater.getEmptyPricesObj();
      for (const c of Object.keys(grupos[t])) {
        precios[c] = Math.round(mediana(grupos[t][c]));
      }
      historial[t] = precios;
    }
    return historial;
  }
}

export default PanelApi;
