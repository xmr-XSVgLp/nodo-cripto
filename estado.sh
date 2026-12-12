#!/usr/bin/env bash
# Estado rápido del nodo: servicios, sincronización y conexiones.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR=/mnt/Blockchain
# shellcheck source=nodo.conf.example
[[ -f "$REPO/nodo.conf" ]] && source "$REPO/nodo.conf"
BTC_DATADIR="${DATA_DIR%/}/Bitcoin"

echo "== Servicios"
for u in tor-nodo i2pd-nodo bitcoind electrs electrs-ssl mempool-backend mempool-frontend monerod monero-rpc-auth xmr-explorer xmr-explorer-ssl panel; do
  [[ -f "$HOME/.config/systemd/user/$u.service" ]] || continue
  printf '  %-18s %s\n' "$u" "$(systemctl --user is-active "$u")"
done

if [[ -x "$HOME/.local/bin/bitcoin-cli" ]]; then
  echo "== Bitcoin"
  "$HOME/.local/bin/bitcoin-cli" -datadir="$BTC_DATADIR" getblockchaininfo 2>/dev/null \
    | python3 -I -c 'import json,sys; d=json.load(sys.stdin); b=d["blocks"]; h=d["headers"]; p=d["verificationprogress"]*100; print(f"  bloque {b} de {h} · progreso {p:.2f} %" + (" · sincronizando" if d["initialblockdownload"] else " · al día"))' 2>/dev/null \
    || echo "  bitcoind no responde todavía"
  printf '  conexiones: %s\n' "$("$HOME/.local/bin/bitcoin-cli" -datadir="$BTC_DATADIR" getconnectioncount 2>/dev/null || echo '-')"
fi

if [[ -x "$HOME/.local/bin/monerod" ]]; then
  echo "== Monero"
  curl -s -m 5 http://127.0.0.1:18081/get_info \
    | python3 -I -c 'import json,sys; d=json.load(sys.stdin); h=d["height"]; t=max(d["target_height"],h); o=d["outgoing_connections_count"]; i=d["incoming_connections_count"]; print(f"  bloque {h} de {t} · {h*100/t:.2f} %" + (" · al día" if d["synchronized"] else " · sincronizando") + f" · conexiones {o} salientes, {i} entrantes")' 2>/dev/null \
    || echo "  monerod no responde todavía"
fi

echo "== Disco"
df -h --output=target,size,used,avail,pcent "${DATA_DIR%/}" / | sed 's/^/  /'
