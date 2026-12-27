# API de precios: `/api/prices.json`

Guía para usar los precios del panel de nodo-cripto desde otras apps de la red local (Atomic Market, lxc-wallet…).
El nodo ya pregunta a los exchanges; las demás apps leen un solo JSON del nodo y no tienen que salir a internet.

## Lo básico

```
GET http://<IP del nodo>:8090/api/prices.json
```

- **Sin clave**, solo lectura y solo **HTTP**. El panel contesta únicamente a IPs de la red local; a las demás, `403`
  con texto (no JSON).
- **Pídelo desde el servidor de tu app, no desde el navegador.** Si tu web va por HTTPS, el navegador bloquea las
  peticiones a una dirección HTTP. (Lleva `Access-Control-Allow-Origin: *`, pero eso no evita ese bloqueo.)
- Leerlo **no provoca peticiones a los exchanges**: devuelve lo último que ha recogido el nodo. Leerlo más a menudo que
  `cada_segundos` (300 por defecto) no da precios más nuevos; cada 60–300 s es suficiente.
- Ocupa unos 13 KB. Pon un límite de tamaño de 64 KB o más y un tiempo máximo de unos 10 s.
- `500` con `{ "error": "…" }` si algo falla al prepararlo.
- Los nombres de los campos están en español.

Nombres parecidos:

| Dirección | Qué es |
|---|---|
| `/api/prices.json` | **Esta API.** La que hay que usar |
| `/api/precios.json`, `/api/precios` | Nombres anteriores de lo mismo. Siguen funcionando; no los uses en código nuevo |
| `/api/prices` | Otra cosa: los datos de la página Precios del panel, con otro formato. Hoy lo lee lxc-wallet |

## Ejemplo

Recortado y con valores inventados:

```json
{
  "generado": "2026-12-27T05:43:01.618Z",
  "esquema": 2,
  "conexion": "tor",
  "cada_segundos": 300,
  "proxima": "2026-12-27T05:47:52.671Z",
  "precios": {
    "xmr_btc": {
      "precio": 0.005,
      "fuente": "kraken",
      "actualizado": "2026-12-27T05:42:52.677Z",
      "base": "XMR",
      "cotiza": "BTC",
      "edad_segundos": 9,
      "entre_exchanges": {
        "fuentes": 2,
        "max": { "precio": 0.00505, "fuente": "nonkyc" },
        "min": { "precio": 0.005, "fuente": "kraken" },
        "diferencia_pct": 1
      }
    }
  },
  "swaps": [
    {
      "id": "wagyu",
      "nombre": "Wagyu",
      "vender_xmr": { "btc_por_1_xmr": 0.00495, "vs_mercado_pct": -1 },
      "comprar_xmr": { "xmr_por_1_btc": 196, "btc_por_xmr": 0.00510204081632653, "vs_mercado_pct": -2 },
      "diferencia_compra_venta_pct": 3.07,
      "actualizado": "2026-12-27T05:42:52.680Z",
      "error": null
    }
  ],
  "pares": [{ "id": "xmr_btc", "nombre": "XMR/BTC", "base": "XMR", "cotiza": "BTC", "activo": true }],
  "fuentes": [
    {
      "id": "bitstamp", "nombre": "Bitstamp", "web": "https://www.bitstamp.net",
      "pares": ["btc_eur", "btc_usd", "eth_eur", "eth_usd", "eth_btc"],
      "nota": "Bloquea las peticiones por Tor",
      "activa": true, "prioridad": 2, "cada_minutos": 5, "minutos_propios": false,
      "precios": {}, "actualizado": null,
      "error": "HTTP 403", "error_hora": "2026-12-27T05:42:52.679Z"
    }
  ]
}
```

## Campos

Las horas son texto ISO 8601 en UTC. Los precios son números.

### Generales

| Campo | Qué es |
|---|---|
| `generado` | Cuándo se ha preparado esta respuesta. **No** es la hora de los precios |
| `esquema` | Versión del formato (ahora `2`). Sube solo si cambia o desaparece un campo; los nuevos se añaden sin subirlo, así que ignora los que no conozcas |
| `api` | Direcciones del historial y de los extremos |
| `conexion` | Por dónde pide el nodo los precios: `tor`, `internet` o `no` (desactivados: `precios` sale vacío) |
| `cada_segundos` | Intervalo general del nodo. Cada fuente puede tener el suyo |
| `proxima` | Próxima vuelta, o `null` |

### `precios`: el precio de cada par

Es lo que necesita casi cualquier app. La clave es `<base>_<cotiza>` en minúsculas: `xmr_btc` = cuántos BTC vale 1 XMR.

Pares posibles: `btc_eur`, `btc_usd`, `xmr_eur`, `xmr_usd`, `xmr_btc`, `eth_eur`, `eth_usd`, `eth_btc`, `xbt_eur`,
`xbt_usd`, `xbt_btc`.

> **XBT no es BTC.** Aquí XBT es la moneda de la cadena de Bitcoin Knots. Kraken llama XBT a Bitcoin; esta API no.

| Campo | Qué es |
|---|---|
| `precio` | El de la primera fuente activa, por la prioridad de Admin → Precios, que lo tenga reciente |
| `fuente` | Id de esa fuente. Si es calculado, dos unidas con `+` (`kraken+mempool`) |
| `actualizado` | Cuándo se recogió ese precio |
| `edad_segundos` | Su edad al preparar la respuesta |
| `calculado` | Solo aparece (`true`) en `xmr_btc` y `eth_btc` cuando salen de dividir los precios en euros |
| `base`, `cotiza` | Las dos monedas, en mayúsculas |
| `entre_exchanges` | Cuántas fuentes dan el par (`fuentes`), el más alto (`max`), el más bajo (`min`) y la diferencia en %. Sin los swaps. Puede ser `null` |

**Un par puede faltar**: si está desactivado o ninguna fuente lo tiene reciente, la clave no aparece. «Reciente» es
menos de 30 min, o tres veces el intervalo de la fuente si eso es más.

### `swaps`: Wagyu y ChangeNOW

Son cotizaciones de cambio con su comisión ya incluida, distintas en cada sentido. No cuentan para `precios`. Solo salen
los swaps activos.

| Campo | Qué es |
|---|---|
| `vender_xmr.btc_por_1_xmr` | BTC que recibes por 1 XMR |
| `comprar_xmr.xmr_por_1_btc` | XMR que recibes por 1 BTC |
| `comprar_xmr.btc_por_xmr` | Lo que te sale cada XMR, en BTC (1 ÷ el anterior) |
| `vs_mercado_pct` | Diferencia con `precios.xmr_btc`, en %. Negativo: peor que el mercado. `null` si no hay precio de mercado |
| `diferencia_compra_venta_pct` | Cuánto más cuesta comprar que vender, en % |
| `actualizado`, `error` | Hora de la última cotización buena y último error, o `null` |

`vender_xmr` y `comprar_xmr` pueden ser `null`. **Aquí no se quitan las cotizaciones viejas**: mira `actualizado`.

### `pares`, `fuentes` e `historial`

- `pares`: todos los que conoce el panel, y `activo` si se piden.
- `fuentes`: todas, también las desactivadas, con lo último que ha dado cada una. `prioridad` empieza en 1 (`null` si
  está desactivada). Como en los swaps, `precios` puede ser viejo si la fuente está fallando: mira `actualizado` y `error`.
  En las que llevan `swap: true`, `xmr_btc` es BTC por 1 XMR y `btc_xmr`, XMR por 1 BTC.
- `historial`: qué fuentes y pares tienen precios guardados (`guardados`) y las descargas pendientes o con error.

## Historial y extremos

```
GET /api/precios/historial?par=xmr_btc&rango=7d
GET /api/precios/historial?fuente=kraken&par=xmr_btc&rango=30d
GET /api/precios/extremos?rango=24h
```

- **Historial**: hace falta `fuente`, `par` o los dos (si no, `400`). `rango`: `24h`, `7d`, `30d`, `1a` o `todo`; si no vale o
  falta, `7d`. Cada serie trae unos 500 puntos como mucho, `[hora en milisegundos, precio]`:
  `{ "rango", "desde", "hasta", "series": [{ "fuente", "nombre", "par", "puntos": [[1798350172677, 0.005]] }] }`
- **Extremos**: máximo y mínimo guardados por par y fuente. `rango`: `24h`, `7d`, `30d` o `1a`. Se recalcula como mucho una vez
  por minuto: `{ "rango", "desde", "hasta", "extremos": { "xmr_btc": [{ "fuente", "nombre", "max": [hora, precio], "min": [hora, precio] }] } }`

Los dos incluyen los swaps, también con el par `btc_xmr`.

## Reglas para implementarlo bien

1. Comprueba que el par existe y que `precio` es un número mayor que 0. Nunca tomes un par que falta como precio 0.
2. Guarda como hora del precio `actualizado`, no `generado` ni la hora a la que lo has leído.
3. Decide tu propia caducidad con esa hora. El reloj de las dos máquinas tiene que ir bien.
4. Si el nodo no contesta, sigue con el último precio mientras no caduque y después pasa a otra fuente.
5. Usa `precios` para el valor de mercado y `swaps` solo para enseñar o comparar cotizaciones.
6. Deja configurable la dirección del nodo; no la escribas en el código.

## lxc-wallet

Hoy `lib/precios.js` pide `/api/prices` y lee `<par>.price` y `updatedAt`. Eso sigue funcionando. Con `prices.json` gana los
precios en dólares y los de ETH que tenga el nodo, y la hora real de cada uno.

En `leer()`, la dirección sale de la de `nodos.json`, como ahora:

```js
if (k === 'nodo') return leerNodo(await consultar(new URL('prices.json', urlNodo()).href));
```

Y el lector:

```js
function leerNodo(j) {
  const p = vacio(), horas = [];
  for (const m of MONEDAS) for (const d of DIVISAS) {
    const x = j && j.precios && j.precios[`${m}_${d}`], v = numero(x && x.precio), t = Date.parse(x && x.actualizado);
    if (v && t) { p[m][d] = v; horas.push(t); }
  }
  return { p, en: horas.length ? Math.min(...horas) : null };   // la más antigua: ninguno se da por más nuevo de lo que es
}
```

También hay que cambiar:

- `pruebas/precios.js`: la dirección esperada y los datos simulados del nodo, que ahora también puede dar dólares y ETH.
- La nota de la fuente `nodo` en `FUENTES`, que dice que solo da BTC y XMR en euros.
- Un nodo sin actualizar contesta `404` a `prices.json`: en ese caso, lxc-wallet pasará a su siguiente fuente.

## Atomic Market

**No sirve poner esta dirección en «URL propia»** (Estado → Precios). Esa opción espera
`{ "sats_per_xmr": N, "observed_at": unix }` en 4 KB como mucho, y `prices.json` tiene otro formato y ocupa más. Hace falta
una fuente nueva en `panel/precios.py`.

El lector, con las funciones que ya hay en ese archivo (`_sats`, `_ts`):

```python
def parse_nodo(d):
    """prices.json de nodo-cripto → {"sats": satoshis por XMR, "at": segundos unix, "eur": {"btc": €, "xmr": €}}."""
    pr = d.get("precios") if isinstance(d, dict) else None
    x = pr.get("xmr_btc") if isinstance(pr, dict) else None
    at = _ts(x.get("actualizado")) if isinstance(x, dict) else None
    if not at:
        raise FetchError("nodo-cripto: no trae XMR/BTC")
    eur = {}
    for c in ("btc", "xmr"):
        e = pr.get(f"{c}_eur")
        v = _num(e.get("precio")) if isinstance(e, dict) else None
        if v and v > 0:
            eur[c] = v
    return {"sats": _sats(x.get("precio"), "nodo-cripto"), "at": at, "eur": eur}
```

A tener en cuenta:

- `https_json` solo habla HTTPS y el nodo va por HTTP. Sirve de modelo `get_price_url`, con el límite de tamaño subido a 64 KB.
- La petición va **directa, sin Tor**: Tor no llega a la red local (`local_host` ya distingue esas direcciones).
- `sources_round` guarda como hora de la muestra la de la petición. Para esta fuente hay que guardar `at`; si no, un precio
  viejo del nodo parecería recién tomado.
- La fuente nueva hay que añadirla a `ALL_SOURCES`, `LABELS` e `INTERVALS`, y a los textos y las pruebas.
- El panel ya sabe la dirección del nodo si se ha configurado Cripto-nodo (`criptonodo.py`, `http://<IP>:8090/api/nodos.json`):
  es la misma, cambiando el final por `prices.json`.
- Kraken, CoinGecko, Wagyu y ChangeNOW ya son fuentes propias de Atomic Market. Si el nodo da el precio de Kraken, no son dos
  opiniones distintas; `precios.xmr_btc.fuente` dice de quién viene.

## Probarlo

```bash
curl -s http://<IP del nodo>:8090/api/prices.json | jq '.precios.xmr_btc'
```

```bash
curl -s http://<IP del nodo>:8090/api/prices.json | jq '.swaps'
```
