# API de precios: `/api/prices.json`

Guía para usar los precios del panel de nodo-cripto desde otras apps de la red local (Atomic Market, lxc-wallet…).
El nodo ya pregunta a los exchanges. Las demás apps leen un solo JSON del nodo y no tienen que salir a internet.
Las direcciones y los nombres de los campos van en inglés.

## Lo básico

```
GET http://<IP del nodo>:8090/api/prices.json
GET http://<IP del nodo>:8090/api/prices/history?pair=xmr_btc&range=7d
GET http://<IP del nodo>:8090/api/prices/extremes?range=24h
```

- No pide clave, solo es de lectura y va solo por HTTP. El panel contesta únicamente a IPs de la red local. A las
  demás les da un `403` con texto, no JSON.
- Pídelo desde el servidor de tu app, no desde el navegador. Si tu web va por HTTPS, el navegador bloquea las
  peticiones a una dirección HTTP. La respuesta lleva `Access-Control-Allow-Origin: *`, pero eso no evita ese bloqueo.
- Leerlo no hace que el nodo pida nada a los exchanges: devuelve lo último que ha recogido. Leerlo más a menudo
  que `interval_seconds` (300 por defecto) no da precios más nuevos. Con leerlo cada 60 a 300 s es suficiente.
- Ocupa unos 13 KB. Pon un límite de tamaño de 64 KB o más y un tiempo máximo de unos 10 s.
- Si algo falla al preparar la respuesta, el nodo contesta `500` con `{ "error": "…" }`.

Direcciones con nombres parecidos:

| Dirección | Qué es |
|---|---|
| `/api/prices.json`, `/api/prices/history`, `/api/prices/extremes` | Esta API, en inglés. Son las que hay que usar |
| `/api/precios.json`, `/api/precios/historial`, `/api/precios/extremos` | Los mismos datos con los nombres en español. Son las que usa el propio panel. No las uses en código nuevo |
| `/api/prices` (sin `.json`) | Otra cosa: los datos internos de la página Precios del panel, en otro formato. Hoy lo lee lxc-wallet |

## Ejemplo

Recortado y con valores inventados:

```json
{
  "generated": "2026-12-27T05:43:01.618Z",
  "schema": 1,
  "api": { "history": "/api/prices/history?…", "extremes": "/api/prices/extremes?…" },
  "connection": "tor",
  "interval_seconds": 300,
  "next_update": "2026-12-27T05:47:52.671Z",
  "prices": {
    "xmr_btc": {
      "price": 0.005,
      "source": "kraken",
      "updated": "2026-12-27T05:42:52.677Z",
      "age_seconds": 9,
      "base": "XMR",
      "quote": "BTC",
      "across_exchanges": {
        "sources": 2,
        "max": { "price": 0.00505, "source": "nonkyc" },
        "min": { "price": 0.005, "source": "kraken" },
        "spread_pct": 1
      }
    }
  },
  "swaps": [
    {
      "id": "wagyu",
      "name": "Wagyu",
      "sell_xmr": { "btc_per_xmr": 0.00495, "vs_market_pct": -1 },
      "buy_xmr": { "xmr_per_btc": 196, "btc_cost_per_xmr": 0.00510204081632653, "vs_market_pct": -2 },
      "buy_sell_spread_pct": 3.07,
      "updated": "2026-12-27T05:42:52.680Z"
    }
  ],
  "pairs": [{ "id": "xmr_btc", "name": "XMR/BTC", "base": "XMR", "quote": "BTC", "active": true }],
  "sources": [
    {
      "id": "kraken", "name": "Kraken", "website": "https://www.kraken.com",
      "pairs": ["btc_eur", "btc_usd", "xmr_eur", "xmr_usd", "xmr_btc"],
      "note": "Monero no está en todos los países",
      "active": true, "priority": 2, "interval_minutes": 5, "custom_interval": false,
      "prices": { "xmr_btc": 0.005 }, "updated": "2026-12-27T05:42:52.677Z"
    }
  ],
  "history": { "saved": { "kraken": ["btc_eur", "xmr_btc"] }, "pending_downloads": [] }
}
```

## Campos

Las horas son texto ISO 8601 en UTC. Los precios son números.

### Generales

| Campo | Qué es |
|---|---|
| `generated` | Cuándo se ha preparado esta respuesta. **No** es la hora de los precios |
| `schema` | Versión del formato (ahora `1`). Sube solo si se quita, se renombra o cambia de significado un campo. Los campos nuevos se añaden sin subirla, así que ignora los que no conozcas |
| `api` | Direcciones del historial y de los extremos |
| `connection` | Por dónde pide el nodo los precios: `tor`, `internet` u `off`. Con `off` están desactivados y `prices` sale vacío |
| `interval_seconds` | Intervalo general del nodo. Cada fuente puede tener el suyo |
| `next_update` | Próxima vuelta del nodo, o `null` |

### `prices`: el precio de cada par

Es lo que necesita casi cualquier app. La clave es `<base>_<quote>` en minúsculas: `xmr_btc` es cuántos BTC vale
1 XMR.

Los pares posibles son estos:

- `btc_eur`, `btc_usd`
- `xmr_eur`, `xmr_usd`, `xmr_btc`
- `eth_eur`, `eth_usd`, `eth_btc`
- `xbt_eur`, `xbt_usd`, `xbt_btc`

> **XBT no es BTC.** Aquí XBT es la moneda de la cadena de Bitcoin Knots. Kraken llama XBT a Bitcoin, pero esta API no.

| Campo | Qué es |
|---|---|
| `price` | El precio de la primera fuente activa que lo tenga reciente, por el orden de prioridad de Admin → Precios |
| `source` | El id de esa fuente. Si el precio es calculado, son dos ids unidos con `+` (por ejemplo, `kraken+mempool`) |
| `updated` | Cuándo se recogió ese precio |
| `age_seconds` | La edad del precio cuando se preparó la respuesta |
| `computed` | Solo aparece, con valor `true`, en `xmr_btc` y `eth_btc` cuando salen de dividir los precios en euros |
| `base`, `quote` | Las dos monedas del par, en mayúsculas |
| `across_exchanges` | Comparación entre exchanges, sin contar los swaps: cuántas fuentes dan el par (`sources`), el precio más alto (`max`), el más bajo (`min`) y la diferencia entre los dos en % (`spread_pct`). Puede ser `null` |

**Esta API no da errores.** Si una fuente falla (por ejemplo, un `429` de CoinGecko), se sigue dando el último precio
bueno, con la hora en que se obtuvo en `updated`. Los fallos solo se ven en el panel, en Admin → Precios.

Cómo se elige el precio de cada par:

- Se usa el de la primera fuente activa que lo tenga reciente, por el orden de prioridad. Un precio es reciente si
  tiene menos de 30 min, o menos de tres veces el intervalo de su fuente si eso da más tiempo.
- Si ninguna lo tiene reciente, va el último que dio cualquier exchange activo (el más nuevo), con su `updated` y su
  `age_seconds`, y `across_exchanges` a `null`.
- Un par solo falta si está desactivado o si ningún exchange lo ha dado nunca desde que arrancó el panel.

### `swaps`: Wagyu y ChangeNOW

Son cotizaciones de cambio que ya incluyen la comisión, y son distintas en cada sentido. No cuentan para `prices`.
Solo aparecen los swaps activos.

| Campo | Qué es |
|---|---|
| `sell_xmr.btc_per_xmr` | BTC que recibes por 1 XMR |
| `buy_xmr.xmr_per_btc` | XMR que recibes por 1 BTC |
| `buy_xmr.btc_cost_per_xmr` | Lo que te cuesta cada XMR, en BTC (1 ÷ el valor anterior) |
| `vs_market_pct` | Diferencia con `prices.xmr_btc`, en %. Si es negativa, el swap es peor que el mercado. Es `null` si no hay precio de mercado |
| `buy_sell_spread_pct` | Cuánto más cuesta comprar que vender, en % |
| `updated` | Hora de la última cotización buena |

`sell_xmr` y `buy_xmr` pueden ser `null`. **Aquí no se quitan las cotizaciones viejas**, así que mira `updated`.

### `pairs`, `sources` e `history`

- `pairs`: todos los pares que conoce el panel. `active` dice si se piden.
- `sources`: todas las fuentes, también las desactivadas, con lo último que ha dado cada una.
  - `priority` empieza en 1, y es `null` si la fuente está desactivada.
  - `interval_minutes` dice cada cuántos minutos se pide a esa fuente. `custom_interval` es `true` si tiene un
    intervalo propio.
  - `prices` es lo último bueno que dio la fuente, con su hora en `updated`.
  - CoinGecko se pide como poco cada 10 min si no se le ponen minutos propios, porque su API gratuita da `429` si
    se le pide a menudo.
  - En las fuentes con `swap: true`, `xmr_btc` son los BTC por 1 XMR y `btc_xmr` los XMR por 1 BTC.
- `history`: qué fuentes y pares tienen precios guardados (`saved`), y las descargas del historial previo que
  faltan (`pending_downloads`).

## Historial y extremos

```
GET /api/prices/history?pair=xmr_btc&range=7d
GET /api/prices/history?source=kraken&pair=xmr_btc&range=30d
GET /api/prices/extremes?range=24h
```

**Historial**

- Hace falta `source`, `pair` o los dos. Si no hay ninguno, contesta `400`.
- `range` puede ser `24h`, `7d`, `30d`, `1y` o `all`. Si falta o no es válido, se usa `7d`.
- Cada serie trae como mucho unos 500 puntos, cada uno `[hora en milisegundos, precio]`.
- Formato: `{ "range", "from", "to", "series": [{ "source", "name", "pair", "points": [[1798350172677, 0.005]] }] }`

**Extremos**

- Da el precio máximo y el mínimo guardados de cada par y fuente.
- `range` puede ser `24h`, `7d`, `30d` o `1y`.
- Se recalcula como mucho una vez por minuto.
- Formato: `{ "range", "from", "to", "extremes": { "xmr_btc": [{ "source", "name", "max": [hora, precio], "min": [hora, precio] }] } }`

Los dos incluyen los swaps, también con el par `btc_xmr`.

## Reglas para implementarlo bien

1. Comprueba que el par existe y que `price` es un número mayor que 0. Nunca tomes un par que falta como precio 0.
2. Guarda como hora del precio `updated`. No uses `generated` ni la hora a la que lo has leído.
3. Decide tu propia caducidad a partir de esa hora (o de `age_seconds`), porque el nodo da el último precio aunque
   sea viejo. Para eso, el reloj de las dos máquinas tiene que ir bien.
4. Si el nodo no contesta, sigue con el último precio mientras no caduque, y después pasa a otra fuente.
5. Usa `prices` para el valor de mercado, y `swaps` solo para enseñar o comparar cotizaciones.
6. Deja configurable la dirección del nodo; no la escribas en el código.
7. Si `schema` es mayor que el que conoce tu app, avisa en el log.

## lxc-wallet

Hoy `lib/precios.js` pide `/api/prices` y lee `<par>.price` y `updatedAt`. Eso sigue funcionando. Con
`prices.json` gana los precios en dólares y los de ETH que tenga el nodo, y la hora real de cada uno.

En `leer()`, la dirección sale de la de `nodos.json`, como ahora:

```js
if (k === 'nodo') return leerNodo(await consultar(new URL('prices.json', urlNodo()).href));
```

Y el lector:

```js
function leerNodo(j) {
  const p = vacio(), horas = [];
  for (const m of MONEDAS) for (const d of DIVISAS) {
    const x = j && j.prices && j.prices[`${m}_${d}`], v = numero(x && x.price), t = Date.parse(x && x.updated);
    if (v && t) { p[m][d] = v; horas.push(t); }
  }
  return { p, en: horas.length ? Math.min(...horas) : null };   // la más antigua: ninguno se da por más nuevo de lo que es
}
```

También hay que cambiar:

- `pruebas/precios.js`: la dirección esperada y los datos simulados del nodo, que ahora también pueden traer
  dólares y ETH.
- La nota de la fuente `nodo` en `FUENTES`, que dice que solo da BTC y XMR en euros.
- Un nodo sin actualizar contesta `404` a `prices.json`. En ese caso, lxc-wallet pasará a su siguiente fuente.

## Atomic Market

**No sirve poner esta dirección en «URL propia»** (Estado → Precios). Esa opción espera
`{ "sats_per_xmr": N, "observed_at": unix }` en 4 KB como mucho, y `prices.json` tiene otro formato y ocupa más.
Hace falta una fuente nueva en `panel/precios.py`.

El lector, con las funciones que ya hay en ese archivo (`_sats`, `_ts`):

```python
def parse_nodo(d):
    """prices.json de nodo-cripto → {"sats": satoshis por XMR, "at": segundos unix, "eur": {"btc": €, "xmr": €}}."""
    pr = d.get("prices") if isinstance(d, dict) else None
    x = pr.get("xmr_btc") if isinstance(pr, dict) else None
    at = _ts(x.get("updated")) if isinstance(x, dict) else None
    if not at:
        raise FetchError("nodo-cripto: no trae XMR/BTC")
    eur = {}
    for c in ("btc", "xmr"):
        e = pr.get(f"{c}_eur")
        v = _num(e.get("price")) if isinstance(e, dict) else None
        if v and v > 0:
            eur[c] = v
    return {"sats": _sats(x.get("price"), "nodo-cripto"), "at": at, "eur": eur}
```

A tener en cuenta:

- `https_json` solo habla HTTPS y el nodo va por HTTP. Sirve de modelo `get_price_url`, con el límite de tamaño
  subido a 64 KB.
- La petición va **directa, sin Tor**, porque Tor no llega a la red local (`local_host` ya distingue esas
  direcciones).
- `sources_round` guarda como hora de la muestra la hora de la petición. Para esta fuente hay que guardar `at`; si
  no, un precio viejo del nodo parecería recién tomado.
- La fuente nueva hay que añadirla a `ALL_SOURCES`, `LABELS` e `INTERVALS`, y también a los textos y las pruebas.
- Si se ha configurado Cripto-nodo, el panel ya sabe la dirección del nodo (`criptonodo.py`,
  `http://<IP>:8090/api/nodos.json`). Es la misma, cambiando el final por `prices.json`.
- Kraken, CoinGecko, Wagyu y ChangeNOW ya son fuentes propias de Atomic Market. Si el nodo da el precio de Kraken,
  no son dos opiniones distintas: `prices.xmr_btc.source` dice de quién viene.
- Los dos sentidos de `swaps` sirven de referencia para una oferta. Por ejemplo, si alguien vende XMR por menos BTC
  que `buy_xmr.btc_cost_per_xmr`, su oferta es mejor que la del swap.

## Probarlo

```bash
curl -s http://<IP del nodo>:8090/api/prices.json | jq '.prices.xmr_btc'
```

```bash
curl -s http://<IP del nodo>:8090/api/prices.json | jq '.swaps'
```
