# Funciones comunes de install.sh. No se ejecuta solo: lo carga install.sh.
# shellcheck shell=bash

# Colores en una terminal, o si se piden (NODO_COLOR=1: las tareas del panel, que los pinta en su «terminal»)
if [[ -t 1 || -n "${NODO_COLOR:-}" ]]; then C_AZ=$'\e[1;34m'; C_OK=$'\e[1;32m'; C_AV=$'\e[1;33m'; C_ER=$'\e[1;31m'; C_0=$'\e[0m'; else C_AZ=; C_OK=; C_AV=; C_ER=; C_0=; fi
titulo() { printf '\n%s==> %s%s\n' "$C_AZ" "$*" "$C_0"; }
info()   { printf '    %s\n' "$*"; }
ok()     { printf '    %s✔ %s%s\n' "$C_OK" "$*" "$C_0"; }
aviso()  { printf '    %s⚠ %s%s\n' "$C_AV" "$*" "$C_0" >&2; }
fallo()  { printf '\n%s✖ %s%s\n' "$C_ER" "$*" "$C_0" >&2; exit 1; }
si()     { [[ "${1:-0}" == 1 ]]; }

# Sin sesión de systemd-logind (su - nodo, pct enter, cron) no hay XDG_RUNTIME_DIR y «systemctl --user»
# no encuentra el gestor de servicios del usuario (lo mantiene en marcha linger, que activa paso_sistema).
bus_usuario() { # [esperar]
  local i u; u="$(id -u)"
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$u}"
  [[ -S "$XDG_RUNTIME_DIR/systemd/private" || "${1:-}" != esperar ]] && return 0
  sudo systemctl start "user@$u.service" || true
  for i in {1..40}; do [[ -S "$XDG_RUNTIME_DIR/systemd/private" ]] && return 0; sleep 0.5; done
  fallo "No arranca el gestor de servicios del usuario. Mira: sudo systemctl status user@$u"
}
bus_usuario

UNIT_DIR="$HOME/.config/systemd/user"
SECRETOS="$HOME/.nodo-secretos"
TMP_BASE="${TMPDIR:-/tmp}/nodo-cripto-$$"
trap 'rm -rf "$TMP_BASE"' EXIT

# Carpeta temporal nueva y vacía para cada descarga
tmpdir() { mkdir -p "$TMP_BASE"; mktemp -d "$TMP_BASE/XXXXXX"; }

# ¿El DNS bloquea el servidor? (AdGuard / Pi-hole responden 0.0.0.0 o ::)
dns_bloqueado() { # host
  local a; a="$(getent ahosts "$1" | awk 'NR == 1 {print $1}')"
  [[ -z "$a" || "$a" == 0.0.0.0 || "$a" == :: ]]
}

intentar_descarga() { # url destino
  local host="${1#https://}"; host="${host%%/*}"
  if dns_bloqueado "$host"; then aviso "el DNS bloquea $host (¿AdGuard / Pi-hole?)"; return 1; fi
  curl -fL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 5 --connect-timeout 30 -sS -o "$2" "$1"
}

descargar() { # url destino [url alternativa ...]
  local dst="$2" u
  for u in "$1" "${@:3}"; do intentar_descarga "$u" "$dst" && return 0; done
  fallo "No se pudo descargar $1. Si tu DNS bloquea el dominio, permítelo y vuelve a ejecutar."
}

nucleos() { if [[ -n "${JOBS:-}" ]]; then echo "$JOBS"; else nproc; fi; }

# Contraseñas que genera la instalación (solo en esta máquina, nunca en git)
secreto() { # NOMBRE -> imprime el valor, generándolo la primera vez
  local n="$1" v
  touch "$SECRETOS"; chmod 600 "$SECRETOS"
  v="$(grep -E "^$n=" "$SECRETOS" | head -n1 | cut -d= -f2- || true)"
  if [[ -z "$v" ]]; then
    v="$(openssl rand -hex 24)"
    printf '%s=%s\n' "$n" "$v" >> "$SECRETOS"
  fi
  printf '%s' "$v"
}

# Variables que se sustituyen en las plantillas (el resto de "$" se deja tal cual)
PLANTILLA_VARS='${HOME_DIR} ${DATA_DIR} ${BTC_DATADIR} ${ELECTRS_DIR} ${MONERO_DIR} ${BITCOIN_BLOCKSDIR} ${LAN_IP} ${ALLOW_IPS} ${CARTERA_IPS} ${NODE_NAME} ${BTC_RPC_USER} ${BTC_RPC_PASS} ${DB_PASS} ${BITCOIN_DBCACHE} ${BITCOIN_TXINDEX} ${BITCOIN_EXTRA} ${XMR_ONION} ${XMR_I2P} ${MONERO_PRUNE_LINES} ${XMR_P2P_LINES} ${XMR_TX_LINES} ${BTC_ESPERA_LINES} ${XMR_EXPLORER_PORT} ${REPO_DIR} ${XMR_IN_LINES} ${BTC_UNIDADES_RED} ${XMR_UNIDADES_RED} ${BACKUP_CALENDARIO} ${PANEL_PORT} ${XMR_WEB} ${KNOTS_DATADIR} ${KNOTS_ELECTRS_DIR} ${KNOTS_DBCACHE} ${KNOTS_RPC_PASS} ${KNOTS_EXTRA} ${KNOTS_DEPENDE} ${KNOTS_WEB} ${BTC_WEB} ${KNOTS_SYNC} ${SIMPLEX_OPC} ${SIMPLEX_DEPENDE}'

# Genera un archivo desde una plantilla. Si ya existía y cambia, guarda copia .bak-FECHA.
# Devuelve 0 si el archivo ha cambiado y 1 si estaba igual.
generar() { # plantilla destino [permisos]
  local tpl="$REPO/plantillas/$1" dst="$2" modo="${3:-644}" tmp
  [[ -f "$tpl" ]] || fallo "Falta la plantilla $tpl"
  mkdir -p "$(dirname "$dst")"
  tmp="$(mktemp "$dst.XXXXXX")"
  chmod "$modo" "$tmp"
  envsubst "$PLANTILLA_VARS" < "$tpl" > "$tmp"
  if [[ -f "$dst" ]] && cmp -s "$tmp" "$dst"; then rm -f "$tmp"; return 1; fi
  [[ -f "$dst" ]] && cp -p "$dst" "$dst.bak-$(date +%Y%m%d-%H%M%S)"
  mv "$tmp" "$dst"
  info "escrito $dst"
  return 0
}

# Instala un servicio de usuario desde plantillas/systemd. Devuelve 0 si ha cambiado.
servicio() { generar "systemd/$1.service" "$UNIT_DIR/$1.service"; }

# Para, desactiva y borra unidades de usuario (al desactivar algo en nodo.conf, p. ej. desde el panel).
# Las cadenas y la configuración se quedan donde están.
quitar() { # unidad.service|unidad.timer…
  local u q=()
  for u in "$@"; do [[ -f "$UNIT_DIR/$u" ]] && q+=("$u"); done
  (( ${#q[@]} )) || return 0
  systemctl --user disable --now "${q[@]}" >/dev/null 2>&1 || true
  for u in "${q[@]}"; do rm -f "$UNIT_DIR/$u"; done
  systemctl --user daemon-reload
  ok "parado y quitado: ${q[*]}"
}

# Activa un servicio y lo arranca; si su configuración ha cambiado (2º argumento = 1), lo reinicia.
arrancar() { # unidad cambiado
  systemctl --user daemon-reload
  systemctl --user enable "$1.service" >/dev/null 2>&1
  if [[ "${2:-0}" == 1 ]] && systemctl --user is-active --quiet "$1.service"; then
    info "reiniciando $1"; systemctl --user restart "$1.service"
  else
    systemctl --user start "$1.service"
  fi
  sleep 2
  systemctl --user is-active --quiet "$1.service" && ok "$1 en marcha" \
    || aviso "$1 no ha arrancado: mira 'journalctl --user -u $1 -n 50'"
}

esperar_archivo() { # ruta segundos
  local i
  for ((i = 0; i < $2; i++)); do [[ -s "$1" ]] && return 0; sleep 1; done
  return 1
}

# Dirección .b32.i2p a partir del archivo de claves de i2pd (SHA-256 del destino en base32)
i2p_b32() {
  python3 -I -c '
import base64, hashlib, sys
d = open(sys.argv[1], "rb").read()
n = 387 + int.from_bytes(d[385:387], "big")
print(base64.b32encode(hashlib.sha256(d[:n]).digest()).decode().lower().rstrip("=") + ".b32.i2p")' "$1"
}

detectar_ip() {
  ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}'
}
