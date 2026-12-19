#!/usr/bin/env bash
# Estado rápido del nodo: servicios, sincronización y conexiones.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR=/mnt/Blockchain
# shellcheck source=nodo.conf.example
[[ -f "$REPO/nodo.conf" ]] && source "$REPO/nodo.conf"
BTC_DATADIR="${BITCOIN_DIR:-${DATA_DIR%/}/Bitcoin}"
ELECTRS_DIR="${ELECTRS_DIR:-${DATA_DIR%/}/electrs-db}"
MONERO_DIR="${MONERO_DIR:-${DATA_DIR%/}/Monero}"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"   # también desde su - / pct enter

echo "== Servicios"
for u in tor-nodo i2pd-nodo bitcoind bitcoind-knots electrs electrs-ssl electrs-knots electrs-knots-ssl mempool-backend mempool-knots-backend mempool-frontend monerod monero-rpc-auth xmr-explorer xmr-explorer-ssl panel; do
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

if [[ -x "$HOME/.local/knots/bin/bitcoin-cli" ]]; then
  KNOTS_DATADIR="${KNOTS_DIR:-/mnt/knots/Bitcoin}"
  echo "== Bitcoin Knots"
  "$HOME/.local/knots/bin/bitcoin-cli" -datadir="$KNOTS_DATADIR" getblockchaininfo 2>/dev/null \
    | python3 -I -c 'import json,sys; d=json.load(sys.stdin); b=d["blocks"]; h=d["headers"]; p=d["verificationprogress"]*100; print(f"  bloque {b} de {h} · progreso {p:.2f} %" + (" · sincronizando" if d["initialblockdownload"] else " · al día"))' 2>/dev/null \
    || echo "  Knots no responde todavía"
  printf '  conexiones: %s · sincroniza desde: %s\n' "$("$HOME/.local/knots/bin/bitcoin-cli" -datadir="$KNOTS_DATADIR" getconnectioncount 2>/dev/null || echo '-')" "$([[ "${KNOTS_SYNC:-local}" == local ]] && echo 'tu Bitcoin Core' || echo 'la red')"
fi

if [[ -x "$HOME/.local/bin/monerod" ]]; then
  echo "== Monero"
  curl -s -m 5 http://127.0.0.1:18081/get_info \
    | python3 -I -c 'import json,sys; d=json.load(sys.stdin); h=d["height"]; t=max(d["target_height"],h); o=d["outgoing_connections_count"]; i=d["incoming_connections_count"]; print(f"  bloque {h} de {t} · {h*100/t:.2f} %" + (" · al día" if d["synchronized"] else " · sincronizando") + f" · conexiones {o} salientes, {i} entrantes")' 2>/dev/null \
    || echo "  monerod no responde todavía"
fi

echo "== Discos"
dirs=(/)
for d in "$BTC_DATADIR" "${BITCOIN_BLOCKSDIR:-}" "$ELECTRS_DIR" "$MONERO_DIR" "${KNOTS_DATADIR:-}" "${KNOTS_ELECTRS_DIR:-}"; do [[ -n "$d" && -d "$d" ]] && dirs+=("$d"); done
df -h --output=target,size,used,avail,pcent "${dirs[@]}" | awk 'NR == 1 || !seen[$1]++' | sed 's/^/  /'
