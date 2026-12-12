#!/bin/sh
# Vigilante del explorador de Monero (lo lanza xmr-explorer-vigilante.timer).
# xmrblocks se queda colgado a veces cuando monerod agranda su base de datos ("LMDB map resize"):
# el proceso sigue vivo pero no contesta. Si no responde, se reinicia.
u=xmr-explorer
systemctl --user is-active --quiet "$u" || exit 0
# Margen tras arrancar: no se comprueba hasta que lleve 3 minutos en marcha
desde=$(systemctl --user show -p ActiveEnterTimestampMonotonic --value "$u")
ahora=$(cut -d' ' -f1 /proc/uptime | cut -d. -f1)
[ $((ahora - desde / 1000000)) -lt 180 ] && exit 0
if ! curl -s -o /dev/null --max-time 30 http://127.0.0.1:8082/; then
  echo "el explorador no contesta: reiniciando $u"
  systemctl --user restart "$u"
fi
