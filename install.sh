#!/usr/bin/env bash
# nodo-cripto: instala un nodo Bitcoin (Bitcoin Core + electrs + mempool) y Monero
# (monerod + explorador de bloques) que salen a internet solo por Tor / I2P, con panel de estado.
#
# Uso:
#   ./install.sh                 instala (o actualiza) todo lo activado en nodo.conf
#   ./install.sh bitcoin panel   solo esos pasos
#   ./install.sh --lista         muestra los pasos
#
# Se ejecuta con tu usuario normal (no root); pide la contraseña de sudo para instalar paquetes.
# Se puede repetir sin miedo: lo que ya está hecho se salta y las configuraciones que cambian
# se guardan antes con copia .bak-FECHA.
set -Eeuo pipefail
trap 'fallo "Error en la línea $LINENO: $BASH_COMMAND"' ERR

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/comun.sh
source "$REPO/lib/comun.sh"

PASOS=(sistema ssl tor i2p bitcoin knots electrs mempool monero rpcproxy explorador panel avisos backups resumen)

# ---------------------------------------------------------------------------------------------
cargar_config() {
  [[ -f "$REPO/nodo.conf" ]] || fallo "Falta nodo.conf. Créalo con:  cp nodo.conf.example nodo.conf  (y revísalo)"
  # shellcheck source=nodo.conf.example
  source "$REPO/nodo.conf"
  [[ $EUID -ne 0 ]] || fallo "Ejecútalo con tu usuario normal, no como root (pedirá sudo cuando haga falta)."

  export HOME_DIR="$HOME"
  export DATA_DIR="${DATA_DIR%/}"
  # Cada cadena puede ir en su propio disco; vacío = dentro de DATA_DIR
  : "${BITCOIN_DIR:=}" "${ELECTRS_DIR:=}" "${MONERO_DIR:=}" "${DISCOS:=}" "${FORMATEAR:=}"
  BITCOIN_DIR="${BITCOIN_DIR%/}" ELECTRS_DIR="${ELECTRS_DIR%/}" MONERO_DIR="${MONERO_DIR%/}"
  export BTC_DATADIR="${BITCOIN_DIR:-$DATA_DIR/Bitcoin}"
  export ELECTRS_DIR="${ELECTRS_DIR:-$DATA_DIR/electrs-db}"
  export MONERO_DIR="${MONERO_DIR:-$DATA_DIR/Monero}"
  export NODE_NAME ALLOW_IPS XMR_EXPLORER_PORT BITCOIN_DBCACHE BITCOIN_TXINDEX
  LAN_IP="${LAN_IP:-$(detectar_ip)}"
  [[ -n "$LAN_IP" ]] || fallo "No se pudo detectar la IP de red. Ponla en LAN_IP en nodo.conf."
  export LAN_IP
  # Multicartera (otro LXC): IPs o redes CIDR IPv4 que pueden leer http://LAN_IP:PANEL_PORT/api/nodos.json
  : "${CARTERA_IPS=192.168.0.0/16}"
  CARTERA_IPS="${CARTERA_IPS// /}"
  [[ -z "$CARTERA_IPS" || "$CARTERA_IPS" =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}(/[0-9]{1,2})?)(,[0-9]{1,3}(\.[0-9]{1,3}){3}(/[0-9]{1,2})?)*$ ]] \
    || fallo "CARTERA_IPS no es válido: IPs o redes CIDR IPv4 separadas por comas (la IP del LXC de la cartera)."
  export CARTERA_IPS
  export BTC_RPC_USER=mempool
  export REPO_DIR="$REPO"
  : "${BITCOIN_BLOCKSDIR:=}" "${EXTRA_SANS:=}" "${JOBS:=}" "${DATA_DISCO_UUID:=}"
  : "${NAS_TIPO:=}" "${NAS_SERVIDOR:=}" "${NAS_RECURSO:=}" "${NAS_PUNTO:=}" "${NAS_USUARIO:=}" "${NAS_DOMINIO:=}"
  BITCOIN_BLOCKSDIR="${BITCOIN_BLOCKSDIR%/}"
  [[ -z "$NAS_TIPO" || "$NAS_TIPO" == nfs || "$NAS_TIPO" == smb ]] || fallo "NAS_TIPO debe ser nfs, smb o vacío (en nodo.conf pone «$NAS_TIPO»)."
  if [[ -n "$NAS_TIPO" ]]; then
    [[ -n "$NAS_SERVIDOR" && -n "$NAS_RECURSO" && -n "$NAS_PUNTO" ]] || fallo "Con NAS_TIPO hacen falta NAS_SERVIDOR, NAS_RECURSO y NAS_PUNTO en nodo.conf."
    [[ "$BITCOIN_BLOCKSDIR" == "$NAS_PUNTO"/* ]] || fallo "Con NAS, BITCOIN_BLOCKSDIR tiene que ser una carpeta dentro de NAS_PUNTO ($NAS_PUNTO)."
  fi
  local a b
  for a in "$BTC_DATADIR" "$ELECTRS_DIR" "$MONERO_DIR" ${BITCOIN_BLOCKSDIR:+"$BITCOIN_BLOCKSDIR"}; do
    [[ "$a" == /* ]] || fallo "Las carpetas de las cadenas tienen que ser rutas absolutas («$a» no lo es)."
    for b in "$BTC_DATADIR" "$ELECTRS_DIR" "$MONERO_DIR" ${BITCOIN_BLOCKSDIR:+"$BITCOIN_BLOCKSDIR"}; do
      [[ "$a" == "$b" ]] && continue
      [[ "$a" != "$b"/* ]] || fallo "La carpeta $a está dentro de $b: cada cadena necesita su propia carpeta."
    done
  done
  : "${XMR_EXPLORER_COMMIT:=29593b709edeb23daba035009ccd134a5862543a}" "${XMR_EXPLORER_MONERO_SRC:=0.18.4.0}"
  : "${XMR_SYNC:=tor}" "${XMR_TX:=tor+i2p}"
  [[ "$XMR_SYNC" == tor || "$XMR_SYNC" == internet ]] || fallo "XMR_SYNC debe ser tor o internet (en nodo.conf pone «$XMR_SYNC»)."
  [[ "$XMR_TX" == tor || "$XMR_TX" == i2p || "$XMR_TX" == tor+i2p ]] || fallo "XMR_TX debe ser tor, i2p o tor+i2p (en nodo.conf pone «$XMR_TX»)."

  # Control de la red (también desde la página de admin del panel)
  : "${TOR_ACTIVO:=1}" "${I2P_ACTIVO:=1}" "${BITCOIN_LISTEN:=1}" "${BITCOIN_MAXCONN:=}" "${BITCOIN_MAXUPLOAD:=}"
  : "${XMR_OUT_PEERS:=}" "${XMR_IN_PEERS:=}" "${XMR_LIMIT_UP:=}" "${XMR_LIMIT_DOWN:=}"
  local n
  for n in BITCOIN_MAXCONN BITCOIN_MAXUPLOAD XMR_OUT_PEERS XMR_IN_PEERS XMR_LIMIT_UP XMR_LIMIT_DOWN; do
    [[ -z "${!n}" || "${!n}" =~ ^[0-9]{1,7}$ ]] || fallo "$n tiene que ser un número (o vacío); en nodo.conf pone «${!n}»."
  done
  # Tor e I2P en marcha de verdad (I2P: instalado y activo)
  TOR_ON=0; I2P_ON=0
  if si "$TOR_ACTIVO"; then TOR_ON=1; fi
  if si "$INSTALL_I2P" && si "$I2P_ACTIVO" && si "$INSTALL_MONERO"; then I2P_ON=1; fi
  if ! si "$TOR_ON"; then
    ! si "$BITCOIN_TOR_ONLY" || fallo "Con TOR_ACTIVO=0, Bitcoin no puede ir solo por Tor: pon BITCOIN_TOR_ONLY=0."
    [[ "$XMR_SYNC" != tor ]] || fallo "Con TOR_ACTIVO=0, Monero no puede sincronizar por Tor: pon XMR_SYNC=internet."
  fi
  BTC_UNIDADES_RED=""; XMR_UNIDADES_RED=""
  if si "$TOR_ON"; then BTC_UNIDADES_RED="tor-nodo.service"; XMR_UNIDADES_RED="tor-nodo.service"; fi
  if si "$I2P_ON"; then XMR_UNIDADES_RED="${XMR_UNIDADES_RED:+$XMR_UNIDADES_RED }i2pd-nodo.service"; fi
  export BTC_UNIDADES_RED XMR_UNIDADES_RED

  # Bitcoin Knots (segunda cadena de Bitcoin, opcional)
  : "${INSTALL_KNOTS:=0}" "${KNOTS_VERSION:=29.5.1.knots20260508}" "${KNOTS_MIN_SIGS:=3}" "${KNOTS_DBCACHE:=2048}" "${KNOTS_SYNC:=tor}" "${KNOTS_EXPLORADOR:=0}"
  : "${KNOTS_DIR:=/mnt/knots/Bitcoin}" "${KNOTS_ELECTRS_DIR:=/mnt/knots/electrs-db}"
  KNOTS_DATADIR="${KNOTS_DIR%/}"; KNOTS_ELECTRS_DIR="${KNOTS_ELECTRS_DIR%/}"
  [[ "$KNOTS_SYNC" =~ ^(local|tor|internet)$ ]] || fallo "KNOTS_SYNC debe ser tor, internet o local (en nodo.conf pone «$KNOTS_SYNC»)."
  if si "$INSTALL_KNOTS" && [[ "$KNOTS_SYNC" == tor ]] && ! si "$TOR_ON"; then
    fallo "Con Tor desactivado, Knots no puede ir por Tor. Elige «Por internet» en Admin → Cadenas → Nodos, o en nodo.conf: KNOTS_SYNC=internet"
  fi
  [[ "$KNOTS_DBCACHE" =~ ^[0-9]{3,5}$ ]] || fallo "KNOTS_DBCACHE tiene que ser un número de MB."
  [[ "$KNOTS_VERSION" =~ ^[0-9]+\.[0-9.]+knots[0-9]+$ ]] || fallo "KNOTS_VERSION no parece una versión de Knots (p. ej. 29.5.1.knots20260508)."
  if si "$INSTALL_KNOTS"; then
    [[ "$KNOTS_SYNC" != local ]] || si "$INSTALL_BITCOIN" || fallo "Con KNOTS_SYNC=local, Knots sincroniza desde tu Bitcoin Core: actívalo (INSTALL_BITCOIN=1) o usa KNOTS_SYNC=internet o tor."
    for a in "$KNOTS_DATADIR" "$KNOTS_ELECTRS_DIR"; do
      [[ "$a" == /* ]] || fallo "Las carpetas de Knots tienen que ser rutas absolutas («$a» no lo es)."
      for b in "$BTC_DATADIR" "$ELECTRS_DIR" "$MONERO_DIR" ${BITCOIN_BLOCKSDIR:+"$BITCOIN_BLOCKSDIR"}; do
        [[ "$a" != "$b" && "$a" != "$b"/* && "$b" != "$a"/* ]] || fallo "La carpeta de Knots $a se solapa con $b: Knots necesita su propia cadena."
      done
    done
    [[ "$KNOTS_DATADIR" != "$KNOTS_ELECTRS_DIR" && "$KNOTS_ELECTRS_DIR" != "$KNOTS_DATADIR"/* && "$KNOTS_DATADIR" != "$KNOTS_ELECTRS_DIR"/* ]] \
      || fallo "KNOTS_DIR y KNOTS_ELECTRS_DIR tienen que ser carpetas distintas."
  fi
  # Mientras sincroniza desde Core, Knots arranca después de él
  KNOTS_DEPENDE=""; [[ "$KNOTS_SYNC" == local ]] && KNOTS_DEPENDE="bitcoind.service"
  # electrs y mempool de Knots: solo con KNOTS_EXPLORADOR=1. Las versiones de Knots desde la 29.4 siguen la
  # cadena BLAKE2b (BIP110), con cabeceras de 164 bytes que el electrs y el mempool de Bitcoin Core no entienden:
  # para Knots se compilan los que sí las leen (el electrs de mempool con BLAKE2b, de github.com/retropex/electrs,
  # y el fork de mempool de github.com/Horizon-btc/mempool), fijados por commit.
  : "${KNOTS_ELECTRS_COMMIT:=4453cac61979322c0260f4b90e899379ae606206}" "${KNOTS_MEMPOOL_COMMIT:=be665b6c2bc4fa7fe04fa0788195262497a88847}"
  [[ "$KNOTS_ELECTRS_COMMIT" =~ ^[0-9a-f]{40}$ && "$KNOTS_MEMPOOL_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
    || fallo "KNOTS_ELECTRS_COMMIT y KNOTS_MEMPOOL_COMMIT tienen que ser commits completos (40 caracteres)."
  KNOTS_WEB=0; if si "$INSTALL_KNOTS" && si "$KNOTS_EXPLORADOR" && si "$INSTALL_MEMPOOL" && si "$INSTALL_ELECTRS"; then KNOTS_WEB=1; fi
  # Política del mempool de Knots (vacío = lo que trae Knots por defecto)
  local pk pv
  for pk in KNOTS_DATACARRIER KNOTS_REJECTPARASITES KNOTS_BAREMULTISIG; do
    pv="${!pk:-}"; [[ -z "$pv" || "$pv" =~ ^[01]$ ]] || fallo "$pk tiene que ser 0, 1 o vacío (en nodo.conf pone «$pv»)."
  done
  [[ -z "${KNOTS_DATACARRIERSIZE:-}" || "$KNOTS_DATACARRIERSIZE" =~ ^[0-9]{1,6}$ ]] || fallo "KNOTS_DATACARRIERSIZE tiene que ser un número de bytes."
  [[ -z "${KNOTS_MAXMEMPOOL:-}" || ( "$KNOTS_MAXMEMPOOL" =~ ^[0-9]{1,5}$ && "$KNOTS_MAXMEMPOOL" -ge 5 ) ]] || fallo "KNOTS_MAXMEMPOOL tiene que ser un número de MB (5 o más)."
  export INSTALL_KNOTS KNOTS_DATADIR KNOTS_ELECTRS_DIR KNOTS_DBCACHE KNOTS_SYNC KNOTS_DEPENDE KNOTS_WEB

  # Panel en su propio puerto (HTTP, solo red local)
  : "${PANEL_PORT:=8090}"
  [[ "$PANEL_PORT" =~ ^[0-9]{4,5}$ ]] && (( PANEL_PORT >= 1024 && PANEL_PORT <= 65535 )) || fallo "PANEL_PORT debe ser un puerto entre 1024 y 65535."
  case "$PANEL_PORT" in 5100|8080|8081|8082|8333|8334|8443|8444|8999|9050|9051|18080|18081|18082|18084|18085|18089|50001|50002)
    fallo "PANEL_PORT=$PANEL_PORT lo usa otro servicio del nodo: elige otro (p. ej. 8090)." ;; esac
  [[ "$PANEL_PORT" != "$XMR_EXPLORER_PORT" ]] || fallo "PANEL_PORT no puede ser el puerto del explorador de Monero."
  XMR_WEB=0; if si "$INSTALL_XMR_EXPLORER" && si "$INSTALL_MONERO"; then XMR_WEB=1; fi
  # Explorador de Bitcoin (/btc/): Core + electrs + mempool. Sin Core, la web del puerto 80 sigue para Monero
  BTC_WEB=0; if si "$INSTALL_BITCOIN" && si "$INSTALL_ELECTRS" && si "$INSTALL_MEMPOOL"; then BTC_WEB=1; fi
  export PANEL_PORT XMR_WEB BTC_WEB

  # Explorador de Ethereum (Otterscan): se compila con el paso de mempool y lo sirve la web de los exploradores
  # en el puerto 5100 cuando el LXC de Ethereum está instalado. Versión fijada por etiqueta y por commit.
  : "${INSTALL_OTTERSCAN:=1}" "${OTTERSCAN_VERSION:=v2.11.0}" "${OTTERSCAN_COMMIT:=ea21871253a688612c561a73b07491f571633f88}"
  [[ "$OTTERSCAN_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fallo "OTTERSCAN_VERSION no parece una versión (p. ej. v2.11.0)."
  [[ "$OTTERSCAN_COMMIT" =~ ^[0-9a-f]{40}$ ]] || fallo "OTTERSCAN_COMMIT tiene que ser el commit completo (40 caracteres)."

  # Avisos por SimpleX (Admin → Avisos): simplex-chat como bot local, el panel le habla por WebSocket (127.0.0.1:5225)
  : "${INSTALL_AVISOS:=0}" "${SIMPLEX_VERSION:=v7.1.10}" "${SIMPLEX_RED:=}"
  : "${SIMPLEX_SHA256:=bbfb8b691ecc2ccbe08fa262a70490634635816f1183aaa19ad44a8450e7b9ee}"
  [[ "$SIMPLEX_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fallo "SIMPLEX_VERSION no parece una versión (p. ej. v7.1.10)."
  [[ "$SIMPLEX_SHA256" =~ ^[0-9a-f]{64}$ ]] || fallo "SIMPLEX_SHA256 tiene que ser un SHA-256."
  [[ -z "$SIMPLEX_RED" || "$SIMPLEX_RED" =~ ^(tor|internet)$ ]] || fallo "SIMPLEX_RED debe ser tor, internet o vacío."
  # Por defecto, por Tor si está activado (los servidores de SimpleX no ven la IP del nodo)
  [[ -n "$SIMPLEX_RED" ]] || { if si "$TOR_ON"; then SIMPLEX_RED=tor; else SIMPLEX_RED=internet; fi; }
  if [[ "$SIMPLEX_RED" == tor ]] && ! si "$TOR_ON"; then SIMPLEX_RED=internet; fi
  SIMPLEX_OPC=""; SIMPLEX_DEPENDE=""
  if [[ "$SIMPLEX_RED" == tor ]]; then SIMPLEX_OPC="-x"; SIMPLEX_DEPENDE="tor-nodo.service"; fi
  export SIMPLEX_OPC SIMPLEX_DEPENDE

  # Copias de seguridad
  : "${BACKUP_DESTINO:=}" "${BACKUP_FRECUENCIA:=diaria}" "${BACKUP_HORA:=03:30}" "${BACKUP_CIFRAR:=1}"
  [[ -z "$BACKUP_DESTINO" || "$BACKUP_DESTINO" =~ ^(carpeta|nfs|smb)$ ]] || fallo "BACKUP_DESTINO debe ser carpeta, nfs, smb o vacío."
  [[ "$BACKUP_FRECUENCIA" =~ ^(diaria|semanal|manual)$ ]] || fallo "BACKUP_FRECUENCIA debe ser diaria, semanal o manual."
  [[ "$BACKUP_HORA" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || fallo "BACKUP_HORA debe ser HH:MM."
  return 0
}

# ---------------------------------------------------------------------------------------------
paso_sistema() {
  titulo "Sistema: paquetes, puertos web, arranque sin sesión y carpetas"
  sudo -v || fallo "Hace falta sudo para instalar paquetes."

  # Servidores de los que se descarga algo. Si el DNS (AdGuard, Pi-hole…) bloquea alguno, mejor saberlo ya.
  local h bloqueados=()
  for h in deb.debian.org github.com raw.githubusercontent.com api.github.com release-assets.githubusercontent.com \
           bitcoincore.org www.getmonero.org dlsrc.getmonero.org registry.npmjs.org index.crates.io static.crates.io; do
    dns_bloqueado "$h" && bloqueados+=("$h")
  done
  (( ${#bloqueados[@]} == 0 )) || fallo "Tu DNS bloquea: ${bloqueados[*]}. Permítelos (o usa otro DNS) y vuelve a ejecutar."

  local p=(curl ca-certificates gnupg git openssl socat tor tor-geoipdb gettext-base python3 bzip2 xz-utils
           iproute2 build-essential pkg-config cmake)
  si "$INSTALL_ELECTRS" && p+=(cargo rustc clang libclang-dev)
  si "$INSTALL_MEMPOOL" && p+=(nodejs npm mariadb-server rsync cargo rustc)
  if si "$INSTALL_PANEL" || si "$INSTALL_MONERO_RPC_PROXY"; then p+=(nodejs); fi
  si "$INSTALL_PANEL" && p+=(openssh-client)   # el panel administra el LXC de Ethereum por SSH
  si "$INSTALL_AVISOS" && p+=(libgmp10 zlib1g)  # simplex-chat
  [[ "$NAS_TIPO" == nfs ]] && p+=(nfs-common)
  [[ "$NAS_TIPO" == smb ]] && p+=(cifs-utils)
  si "$INSTALL_XMR_EXPLORER" && p+=(libboost-all-dev libasio-dev libunbound-dev libunwind-dev libssl-dev libcurl4-openssl-dev
           libgtest-dev libreadline-dev libzmq3-dev libsodium-dev libhidapi-dev libhidapi-libusb0 miniupnpc
           libminiupnpc-dev libexpat1-dev doxygen graphviz)
  info "apt: instalando ${#p[@]} paquetes…"
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${p[@]}" >/dev/null
  ok "paquetes instalados"

  # Usamos un Tor propio del usuario (tor-nodo); el del sistema ocuparía el puerto 9050
  if systemctl list-unit-files tor.service >/dev/null 2>&1; then
    sudo systemctl disable --now tor.service tor@default.service >/dev/null 2>&1 || true
    ok "Tor del sistema desactivado (se usa tor-nodo)"
  fi

  # Que un usuario normal pueda abrir los puertos 80 y 443 (web de mempool)
  if si "$INSTALL_MEMPOOL"; then
    echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/90-puertos-web.conf >/dev/null
    sudo sysctl -q -p /etc/sysctl.d/90-puertos-web.conf
    ok "puertos 80 y 443 permitidos para el usuario"
  fi

  # Servicios de usuario que arrancan al encender aunque nadie inicie sesión
  sudo loginctl enable-linger "$USER"
  ok "linger activado para $USER"
  bus_usuario esperar

  ayudante_root
  montar_discos
  montar_nas
  carpetas_cadenas
  cadenas_existentes
  mkdir -p "$HOME/.local/bin" "$UNIT_DIR"
}

# El panel (con la sesión de admin) necesita root para unas pocas cosas: montar el NAS de las copias y
# crear carpetas nuevas para las cadenas. Solo puede hacerlas con este ayudante, copiado como root
# (el usuario no lo puede cambiar) y permitido sin contraseña en sudoers, nada más.
ayudante_root() {
  sudo install -m 755 -o root -g root "$REPO/herramientas/nodo-root" /usr/local/sbin/nodo-root
  local t; t="$(mktemp)"
  printf '# nodo-cripto: el panel usa este ayudante (ver %s/herramientas/nodo-root)\n%s ALL=(root) NOPASSWD: /usr/local/sbin/nodo-root\n' "$REPO" "$USER" > "$t"
  if sudo visudo -cqf "$t"; then
    sudo install -m 440 -o root -g root "$t" /etc/sudoers.d/nodo-cripto
    ok "ayudante de root del panel instalado (/usr/local/sbin/nodo-root)"
  else
    aviso "no se pudo validar la regla de sudoers: el panel no podrá montar el NAS de las copias"
  fi
  rm -f "$t"
}

# Discos elegidos en el asistente (DISCOS="UUID:/punto,UUID:/punto"): se montan y se añaden a
# /etc/fstab. No se formatean. DATA_DISCO_UUID (versión anterior) es un disco montado en DATA_DIR.
montar_discos() {
  formatear_discos
  local lista=() e uuid punto dev fs
  [[ -n "$DISCOS" ]] && IFS=, read -ra lista <<< "$DISCOS"
  [[ -n "${DATA_DISCO_UUID:-}" ]] && lista+=("$DATA_DISCO_UUID:$DATA_DIR")
  for e in "${lista[@]}"; do
    uuid="${e%%:*}" punto="${e#*:}"
    [[ "$uuid" =~ ^[A-Fa-f0-9-]{8,36}$ && "$punto" == /* ]] || fallo "Entrada de DISCOS no válida: «$e» (tiene que ser UUID:/ruta)."
    mountpoint -q "$punto" && continue
    dev="/dev/disk/by-uuid/$uuid"
    [[ -e "$dev" ]] || fallo "No encuentro el disco con UUID $uuid (DISCOS en nodo.conf). ¿Está conectado?"
    fs="$(lsblk -no FSTYPE "$dev" | head -n1)"
    [[ "$fs" == ext4 || "$fs" == xfs || "$fs" == btrfs ]] || fallo "El disco $uuid tiene formato «$fs»: solo se montan ext4, xfs o btrfs."
    sudo mkdir -p "$punto"
    if ! grep -qE "^UUID=$uuid[[:space:]]" /etc/fstab; then
      sudo cp -p /etc/fstab "/etc/fstab.bak-$(date +%Y%m%d-%H%M%S)"
      echo "UUID=$uuid $punto $fs defaults,noatime,nofail 0 2" | sudo tee -a /etc/fstab >/dev/null
    fi
    sudo systemctl daemon-reload
    sudo mount "$punto" || fallo "No se pudo montar el disco $uuid en $punto (mira su línea en /etc/fstab)."
    [[ -w "$punto" ]] || sudo chown "$USER:$(id -gn)" "$punto"
    ok "disco $uuid ($fs) montado en $punto y añadido a /etc/fstab"
  done
}

# Discos VACÍOS que el asistente pidió formatear (FORMATEAR="/dev/disk/by-id/X:/punto,…"), p. ej. un
# disco nuevo añadido en Proxmox para las cadenas. Solo si no tienen NADA (ni particiones ni formato):
# si tienen algo, se para sin tocarlos. Se formatean en ext4, se montan y van a /etc/fstab por UUID.
formatear_discos() {
  [[ -n "$FORMATEAR" ]] || return 0
  local lista=() e dev punto real uuid n=0
  IFS=, read -ra lista <<< "$FORMATEAR"
  for e in "${lista[@]}"; do
    dev="${e%%:*}" punto="${e#*:}"
    [[ "$dev" == /dev/disk/by-id/* && "$punto" == /* ]] || fallo "Entrada de FORMATEAR no válida: «$e» (tiene que ser /dev/disk/by-id/…:/ruta)."
    if mountpoint -q "$punto"; then continue; fi
    # Ya formateado en una instalación anterior (está en fstab): solo se monta
    if awk -v p="$punto" '$2 == p' /etc/fstab | grep -q .; then
      sudo mount "$punto" || fallo "No se pudo montar $punto (está en /etc/fstab): ¿está conectado el disco?"
      continue
    fi
    [[ -e "$dev" ]] || fallo "No encuentro el disco $dev (FORMATEAR en nodo.conf)."
    real="$(readlink -f "$dev")"
    if [[ -n "$(lsblk -no FSTYPE,PARTTYPE "$real" | tr -d '[:space:]')" ]] || (( $(lsblk -no NAME "$real" | wc -l) > 1 )) \
       || [[ -n "$(sudo wipefs -n "$real" 2>/dev/null | tail -n +2)" ]]; then
      fallo "El disco $dev ($real) ya no está vacío (tiene particiones o formato): no se formatea. Quítalo de FORMATEAR en nodo.conf."
    fi
    n=$((n + 1))
    info "formateando $real ($(lsblk -dno SIZE "$real" | tr -d ' ')) en ext4…"
    sudo mkfs.ext4 -q -L "nodo-cadenas$n" -m 1 "$real"
    uuid="$(sudo blkid -s UUID -o value "$real")"
    [[ -n "$uuid" ]] || fallo "No se pudo leer el UUID de $real tras formatearlo."
    sudo mkdir -p "$punto"
    sudo cp -p /etc/fstab "/etc/fstab.bak-$(date +%Y%m%d-%H%M%S)"
    echo "UUID=$uuid $punto ext4 defaults,noatime,nofail 0 2" | sudo tee -a /etc/fstab >/dev/null
    sudo systemctl daemon-reload
    sudo mount "$punto" || fallo "No se pudo montar $real en $punto."
    sudo chown "$USER:$(id -gn)" "$punto"
    ok "disco $real formateado (ext4), montado en $punto y añadido a /etc/fstab"
  done
}

# Carpetas de cada cadena: se crean si faltan; avisa si caen en el disco del sistema y del espacio libre
carpetas_cadenas() {
  local d dirs=() necesita=() i fsys libre
  declare -A gb=() quien=()
  si "$INSTALL_BITCOIN" && { dirs+=("$BTC_DATADIR"); necesita+=($([[ -n "$BITCOIN_BLOCKSDIR" ]] && echo 60 || echo 920)); }
  si "$INSTALL_BITCOIN" && [[ -n "$BITCOIN_BLOCKSDIR" ]] && { dirs+=("$BITCOIN_BLOCKSDIR"); necesita+=(860); }
  si "$INSTALL_ELECTRS" && si "$INSTALL_BITCOIN" && { dirs+=("$ELECTRS_DIR"); necesita+=(80); }
  si "$INSTALL_MONERO" && { dirs+=("$MONERO_DIR"); necesita+=($(si "$MONERO_PRUNE" && echo 130 || echo 280)); }
  for i in "${!dirs[@]}"; do
    d="${dirs[$i]}"
    [[ -d "$d" ]] || mkdir -p "$d" 2>/dev/null || sudo install -d -o "$USER" -g "$(id -gn)" "$d"
    [[ -w "$d" ]] || sudo chown "$USER:$(id -gn)" "$d"
    fsys="$(findmnt -no TARGET -T "$d")"
    [[ "$fsys" == / ]] && info "$d está en el disco del sistema (vale si le has dado espacio de sobra)"
    # Lo que ya está sincronizado no hace falta que quepa
    [[ -d "$d/chainstate" || -s "$d/lmdb/data.mdb" || -d "$d/blocks" || -n "$(ls -A "$d" 2>/dev/null)" ]] && continue
    gb[$fsys]=$(( ${gb[$fsys]:-0} + ${necesita[$i]} )); quien[$fsys]+="${d##*/} "
  done
  for fsys in "${!gb[@]}"; do
    libre=$(df -BG --output=avail "$fsys" | tail -1 | tr -dc 0-9)
    if (( libre < gb[$fsys] )); then aviso "en $fsys hay ${libre} GB libres y ${quien[$fsys]}necesita(n) unos ${gb[$fsys]} GB (y crecen)"
    else info "$fsys: ${libre} GB libres para ${quien[$fsys]}(~${gb[$fsys]} GB)"; fi
  done
  ok "carpetas de las cadenas: Bitcoin $BTC_DATADIR${BITCOIN_BLOCKSDIR:+ (bloques en $BITCOIN_BLOCKSDIR)}, electrs $ELECTRS_DIR, Monero $MONERO_DIR"
}

# NAS para los bloques de Bitcoin (NFS o SMB), en /etc/fstab. Las bases de datos no van nunca al NAS.
montar_nas() {
  [[ -n "$NAS_TIPO" ]] || return 0
  local src tipo opts linea cred=/etc/nodo-cripto/nas-smb.cred
  if [[ "$NAS_TIPO" == nfs ]]; then
    src="$NAS_SERVIDOR:$NAS_RECURSO" tipo=nfs opts="_netdev,nofail,noatime"
  else
    src="//$NAS_SERVIDOR/$NAS_RECURSO" tipo=cifs
    opts="credentials=$cred,uid=$(id -u),gid=$(id -g),file_mode=0640,dir_mode=0750,_netdev,nofail,noatime"
    local clave; clave="$(grep -E '^NAS_SMB_PASS=' "$SECRETOS" 2>/dev/null | head -n1 | cut -d= -f2- || true)"
    [[ -n "$clave" ]] || fallo "Falta la contraseña del NAS (NAS_SMB_PASS en ~/.nodo-secretos). Vuelve a ejecutar ./install.sh configurar."
    sudo install -d -m 700 /etc/nodo-cripto
    { printf 'username=%s\npassword=%s\n' "$NAS_USUARIO" "$clave"; if [[ -n "$NAS_DOMINIO" ]]; then printf 'domain=%s\n' "$NAS_DOMINIO"; fi; } \
      | sudo install -m 600 -o root -g root /dev/stdin "$cred"
    unset clave
  fi
  linea="$src $NAS_PUNTO $tipo $opts 0 0"
  sudo mkdir -p "$NAS_PUNTO"
  if ! grep -qxF "$linea" /etc/fstab; then
    sudo cp -p /etc/fstab "/etc/fstab.bak-$(date +%Y%m%d-%H%M%S)"
    if awk -v p="$NAS_PUNTO" '$2 == p' /etc/fstab | grep -q .; then
      mountpoint -q "$NAS_PUNTO" && sudo umount "$NAS_PUNTO"
      sudo awk -v p="$NAS_PUNTO" '$2 != p' /etc/fstab | sudo tee /etc/fstab.nuevo >/dev/null && sudo mv /etc/fstab.nuevo /etc/fstab
    fi
    echo "$linea" | sudo tee -a /etc/fstab >/dev/null
    sudo systemctl daemon-reload
  fi
  mountpoint -q "$NAS_PUNTO" || sudo mount "$NAS_PUNTO" \
    || fallo "No se pudo montar el NAS ($src en $NAS_PUNTO). Comprueba el servidor, la carpeta y los permisos (o el usuario y la contraseña) en el NAS."
  local prueba="$NAS_PUNTO/.nodo-prueba-$$"
  mkdir -p "$BITCOIN_BLOCKSDIR" 2>/dev/null && touch "$prueba" 2>/dev/null && rm -f "$prueba" \
    || fallo "El NAS está montado pero tu usuario ($(id -un), uid $(id -u)) no puede escribir en $BITCOIN_BLOCKSDIR. Dale permiso en el NAS."
  ok "NAS ($NAS_TIPO) montado en $NAS_PUNTO; bloques de Bitcoin en $BITCOIN_BLOCKSDIR"
  aviso "en el NAS solo van los bloques: las bases de datos (chainstate, electrs, Monero) siguen en discos locales"
}

# Cadenas que ya hay en el disco (de otro nodo): se reutilizan. Tienen que ser de este usuario.
cadenas_existentes() {
  local d hay=() ajenas=()
  for d in "$BTC_DATADIR" "$ELECTRS_DIR" "$MONERO_DIR" ${BITCOIN_BLOCKSDIR:+"$BITCOIN_BLOCKSDIR/blocks"}; do
    [[ -e "$d" ]] || continue
    # La carpeta o algo de dentro (p. ej. cadenas copiadas como root) de otro usuario
    if [[ "$(stat -c %u "$d")" != "$(id -u)" ]] || [[ -n "$(find "$d" -maxdepth 2 ! -user "$(id -u)" -print -quit 2>/dev/null)" ]]; then ajenas+=("$d"); fi
  done
  [[ -d "$BTC_DATADIR/chainstate" ]] && hay+=("Bitcoin ($BTC_DATADIR)")
  [[ -n "$(ls -A "$ELECTRS_DIR" 2>/dev/null)" ]] && hay+=("electrs ($ELECTRS_DIR)")
  [[ -s "$MONERO_DIR/lmdb/data.mdb" ]] && hay+=("Monero ($MONERO_DIR)")
  if (( ${#ajenas[@]} )); then
    if systemd-detect-virt -cq; then
      fallo "Estas carpetas son de otro usuario: ${ajenas[*]}. En un contenedor LXC hay que cambiarlo desde el host de Proxmox (crear-lxc.sh --chown)."
    fi
    for d in "${ajenas[@]}"; do
      info "cambiando el dueño de $d a $USER (con muchos archivos tarda unos minutos)…"
      sudo chown -R "$USER:$(id -gn)" "$d"
    done
    ok "cadenas con dueño $USER"
  fi
  if (( ${#hay[@]} )); then ok "cadenas ya sincronizadas, se aprovechan: ${hay[*]}"; fi

  # Direcciones nuevas (lo pide el asistente): fuera la clave .onion de Bitcoin y la lista de pares de Monero del nodo anterior
  local marca="$HOME/.cache/nodo-cripto/direcciones-nuevas"
  if [[ -f "$marca" ]]; then
    if systemctl --user is-active --quiet bitcoind monerod 2>/dev/null; then
      aviso "bitcoind o monerod están en marcha: no se renuevan las direcciones (para ambos y vuelve a ejecutar ./install.sh sistema)"
    else
      rm -f "$BTC_DATADIR/onion_v3_private_key" "$BTC_DATADIR/i2p_private_key" "$MONERO_DIR/p2pstate.bin"
      rm -f "$marca"
      ok "direcciones del nodo anterior borradas: este nodo tendrá direcciones .onion nuevas"
    fi
  fi
}

# ---------------------------------------------------------------------------------------------
paso_ssl() {
  titulo "Certificado TLS autofirmado (electrs 50002, web de mempool, explorador de Monero)"
  local d="$HOME/.electrs-ssl" sans="DNS:localhost,IP:127.0.0.1,IP:$LAN_IP,DNS:$(hostname)" x
  mkdir -p "$d"; chmod 700 "$d"
  if [[ "$NODE_NAME" =~ ^[0-9.]+$ ]]; then sans+=",IP:$NODE_NAME"; else sans+=",DNS:$NODE_NAME"; fi
  IFS=, read -ra extra <<< "$EXTRA_SANS"
  for x in "${extra[@]}"; do
    x="${x// /}"; [[ -z "$x" ]] && continue
    if [[ "$x" =~ ^[0-9.]+$ ]]; then sans+=",IP:$x"; else sans+=",DNS:$x"; fi
  done

  [[ -f "$d/key.pem" ]] || { openssl genrsa -out "$d/key.pem" 3072 2>/dev/null; chmod 600 "$d/key.pem"; info "clave nueva"; }
  # Se (re)emite si no existe o si le falta algún nombre / IP (p. ej. tras cambiar de IP). La clave se conserva.
  local falta=0 actual=""
  [[ -f "$d/cert.pem" ]] && actual="$(openssl x509 -in "$d/cert.pem" -noout -ext subjectAltName 2>/dev/null | tail -n1 | tr -d ' ' | sed 's/IPAddress/IP/g')"
  IFS=, read -ra lista <<< "$sans"
  for x in "${lista[@]}"; do [[ ",$actual," == *",${x},"* ]] || falta=1; done
  if (( falta )); then
    openssl req -new -x509 -key "$d/key.pem" -out "$d/cert.pem" -days 3650 -sha256 \
      -subj "/CN=$NODE_NAME" -addext "subjectAltName=$sans" 2>/dev/null
    cat "$d/cert.pem" "$d/key.pem" > "$d/server.pem"; chmod 600 "$d/server.pem"
    ok "certificado emitido para: ${sans//,/ }"
    systemctl --user try-restart electrs-ssl mempool-frontend xmr-explorer-ssl 2>/dev/null || true
  else
    ok "certificado ya válido para todos los nombres"
  fi
}

# ---------------------------------------------------------------------------------------------
paso_tor() {
  if ! si "$TOR_ON"; then
    titulo "Tor (desactivado: TOR_ACTIVO=0)"
    if [[ -f "$UNIT_DIR/tor-nodo.service" ]]; then systemctl --user disable --now tor-nodo.service >/dev/null 2>&1 || true; ok "Tor parado"; fi
    return 0
  fi
  titulo "Tor (proxy SOCKS 9050 y servicios onion)"
  mkdir -p "$HOME/.tor-nodo"; chmod 700 "$HOME/.tor-nodo"
  local c=0
  generar torrc "$HOME/.tor-nodo/torrc" && c=1 || true
  servicio tor-nodo && c=1 || true
  arrancar tor-nodo "$c"
  esperar_archivo "$HOME/.tor-nodo/hs-monero/hostname" 60 || fallo "Tor no ha creado las direcciones onion (journalctl --user -u tor-nodo)"
  ok "direcciones onion creadas"
}

# ---------------------------------------------------------------------------------------------
paso_i2p() {
  si "$INSTALL_I2P" && si "$INSTALL_MONERO" || { info "I2P desactivado en nodo.conf (solo lo usa Monero)"; quitar i2pd-nodo.service; return 0; }
  if ! si "$I2P_ON"; then
    titulo "I2P (desactivado: I2P_ACTIVO=0)"
    if [[ -f "$UNIT_DIR/i2pd-nodo.service" ]]; then systemctl --user disable --now i2pd-nodo.service >/dev/null 2>&1 || true; ok "I2P parado"; fi
    return 0
  fi
  titulo "I2P (i2pd $I2PD_VERSION) para Monero"
  local v=""
  v="$(i2pd --version 2>/dev/null | head -n1 | awk '{print $3}' || true)"
  if [[ "$v" != "$I2PD_VERSION" ]]; then
    if [[ "$(. /etc/os-release; echo "$VERSION_CODENAME")" == trixie ]]; then
      local t; t="$(tmpdir)"
      local deb="i2pd_${I2PD_VERSION}-1trixie1_amd64.deb"
      info "descargando $deb de GitHub (PurpleI2P)…"
      descargar "https://github.com/PurpleI2P/i2pd/releases/download/${I2PD_VERSION}/$deb" "$t/$deb"
      echo "$I2PD_DEB_SHA256  $t/$deb" | sha256sum -c --quiet - || fallo "El SHA-256 de $deb no coincide con I2PD_DEB_SHA256"
      ok "SHA-256 correcto"
      necesita_sudo "instalar i2pd $I2PD_VERSION"
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$t/$deb" >/dev/null 2>&1 || sudo apt-get install -y "$t/$deb"
    else
      aviso "No es Debian 13: se instala el i2pd de los repositorios de la distribución."
      necesita_sudo "instalar i2pd"
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq i2pd >/dev/null
    fi
  fi
  # usamos i2pd-nodo (del usuario): el del sistema, parado (solo si hace falta, para no pedir sudo)
  if systemctl is-enabled --quiet i2pd.service 2>/dev/null || systemctl is-active --quiet i2pd.service 2>/dev/null; then
    sudo -n systemctl disable --now i2pd.service >/dev/null 2>&1 || { [[ -t 0 ]] && sudo systemctl disable --now i2pd.service >/dev/null 2>&1; } || true
  fi
  ok "i2pd $(i2pd --version 2>/dev/null | head -n1 | awk '{print $3}') instalado"

  mkdir -p "$HOME/.i2pd/tunnels.d"; chmod 700 "$HOME/.i2pd"
  local c=0
  generar i2pd.conf "$HOME/.i2pd/i2pd.conf" && c=1 || true
  generar tunnels.conf "$HOME/.i2pd/tunnels.conf" && c=1 || true
  servicio i2pd-nodo && c=1 || true
  arrancar i2pd-nodo "$c"
  esperar_archivo "$HOME/.i2pd/monero-p2p.dat" 60 || fallo "i2pd no ha creado las claves del túnel de Monero"
  ok "dirección I2P de Monero: $(i2p_b32 "$HOME/.i2pd/monero-p2p.dat")"
}

# ---------------------------------------------------------------------------------------------
instalar_bitcoin_core() {
  local v="$BITCOIN_VERSION" t f base n
  if "$HOME/.local/bin/bitcoind" -version 2>/dev/null | head -n1 | grep -qE "v${v//./\\.}(\.0)?( |\$)"; then
    ok "Bitcoin Core $v ya instalado"; return 0
  fi
  t="$(tmpdir)"; f="bitcoin-${v}-x86_64-linux-gnu.tar.gz"; base="https://bitcoincore.org/bin/bitcoin-core-${v}"
  info "descargando Bitcoin Core $v…"
  descargar "$base/$f" "$t/$f"
  descargar "$base/SHA256SUMS" "$t/SHA256SUMS"
  descargar "$base/SHA256SUMS.asc" "$t/SHA256SUMS.asc"
  (cd "$t" && sha256sum --ignore-missing --quiet -c SHA256SUMS) || fallo "El SHA-256 de $f no coincide"
  ok "SHA-256 correcto"

  # Firmas: claves de los constructores publicadas en github.com/bitcoin-core/guix.sigs
  export GNUPGHOME="$t/gnupg"; mkdir -m 700 "$GNUPGHOME"
  local lista
  lista="$(curl -fsS https://api.github.com/repos/bitcoin-core/guix.sigs/contents/builder-keys \
           | python3 -I -c 'import json,sys; [print(x["download_url"]) for x in json.load(sys.stdin) if x["name"].endswith(".gpg")]')" \
    || fallo "No se pudo obtener la lista de claves de guix.sigs"
  while read -r u; do curl -fsS "$u" | gpg --batch --quiet --import 2>/dev/null || true; done <<< "$lista"
  n="$(gpg --batch --status-fd 1 --verify "$t/SHA256SUMS.asc" "$t/SHA256SUMS" 2>/dev/null | grep -c '^\[GNUPG:\] GOODSIG' || true)"
  unset GNUPGHOME
  (( n >= BITCOIN_MIN_SIGS )) || fallo "Solo $n firmas válidas en SHA256SUMS (se piden $BITCOIN_MIN_SIGS)"
  ok "$n firmas válidas de constructores de Bitcoin Core"

  tar -xzf "$t/$f" -C "$t"
  install -m 755 "$t/bitcoin-${v}/bin/bitcoind" "$t/bitcoin-${v}/bin/bitcoin-cli" "$HOME/.local/bin/"
  ok "Bitcoin Core $v instalado en ~/.local/bin"
}

paso_bitcoin() {
  si "$INSTALL_BITCOIN" || { info "Bitcoin Core desactivado en nodo.conf (INSTALL_BITCOIN=0)"; quitar bitcoind.service; return 0; }
  titulo "Bitcoin Core $BITCOIN_VERSION"
  instalar_bitcoin_core
  mkdir -p "$BTC_DATADIR"

  local e=""
  [[ -n "$BITCOIN_BLOCKSDIR" ]] && e+="blocksdir=$BITCOIN_BLOCKSDIR"$'\n'
  # listen=1 siempre (en 127.0.0.1): electrs se conecta por ahí. Las entradas de otros nodos, solo por Tor.
  if si "$TOR_ON"; then
    if si "$BITCOIN_LISTEN"; then
      e+=$'# --- Red: Tor ---\nlisten=1\nlistenonion=1\ntorcontrol=127.0.0.1:9051\nbind=127.0.0.1:8333\nbind=127.0.0.1:8334=onion\n'
    else
      e+=$'# --- Red: Tor (sin conexiones entrantes) ---\nlisten=1\nlistenonion=0\ntorcontrol=127.0.0.1:9051\nbind=127.0.0.1:8333\n'
    fi
    if si "$BITCOIN_TOR_ONLY"; then
      e+=$'# Solo por Tor: nadie en la red Bitcoin ve la IP de casa\nproxy=127.0.0.1:9050\nonlynet=onion\n'
      si "$BITCOIN_PRIVATEBROADCAST" && e+=$'# Transacciones de las carteras por conexiones Tor de un solo uso\nprivatebroadcast=1\n'
    else
      e+=$'# Internet normal y, para nodos .onion, Tor\nonion=127.0.0.1:9050\n'
    fi
  else
    e+=$'# --- Red: internet (Tor desactivado; sin conexiones entrantes) ---\nlisten=1\nlistenonion=0\nbind=127.0.0.1:8333\n'
  fi
  [[ -n "$BITCOIN_MAXCONN" ]] && e+="maxconnections=$BITCOIN_MAXCONN"$'\n'
  [[ -n "$BITCOIN_MAXUPLOAD" ]] && e+="maxuploadtarget=$BITCOIN_MAXUPLOAD"$'\n'

  export BITCOIN_EXTRA="$e"
  # Con el NAS: bitcoind espera (hasta 10 min, y luego reintenta) a que esté montado
  if [[ -n "$NAS_TIPO" ]]; then
    BTC_ESPERA_LINES="TimeoutStartSec=660
ExecStartPre=/usr/bin/timeout 600 /bin/sh -c 'until mountpoint -q $NAS_PUNTO && [ -d $BITCOIN_BLOCKSDIR ]; do sleep 5; done'"
  else
    BTC_ESPERA_LINES=""
  fi
  export BTC_ESPERA_LINES
  BTC_RPC_PASS="$(secreto BTC_RPC_PASS)"; export BTC_RPC_PASS

  local c=0
  generar bitcoin.conf "$BTC_DATADIR/bitcoin.conf" 600 && c=1 || true
  servicio bitcoind && c=1 || true
  arrancar bitcoind "$c"
  if [[ -d "$BTC_DATADIR/chainstate" ]]; then info "Bitcoin Core sigue desde la cadena que ya hay en $BTC_DATADIR."
  else info "La primera vez, Bitcoin Core sincroniza la cadena desde cero (por Tor puede tardar varios días)."; fi
  info "Progreso:  ~/.local/bin/bitcoin-cli -datadir=$BTC_DATADIR getblockchaininfo | grep -E 'blocks|progress'"
}

# ---------------------------------------------------------------------------------------------
# Bitcoin Knots: binarios de bitcoinknots.org, comprobados con su SHA256SUMS firmado por varios constructores
# (claves en github.com/bitcoinknots/guix.sigs, rama knots). Van en ~/.local/knots/bin, aparte de Core.
instalar_knots() {
  local v="$KNOTS_VERSION" t f base n lista d="$HOME/.local/knots/bin"
  if "$d/bitcoind" -version 2>/dev/null | head -n1 | grep -qF "v$v"; then ok "Bitcoin Knots $v ya instalado"; return 0; fi
  t="$(tmpdir)"; f="bitcoin-${v}-x86_64-linux-gnu.tar.gz"; base="https://bitcoinknots.org/files/${v%%.*}.x/${v}"
  info "descargando Bitcoin Knots $v…"
  descargar "$base/$f" "$t/$f"
  descargar "$base/SHA256SUMS" "$t/SHA256SUMS"
  descargar "$base/SHA256SUMS.asc" "$t/SHA256SUMS.asc"
  (cd "$t" && sha256sum --ignore-missing --quiet -c SHA256SUMS) || fallo "El SHA-256 de $f no coincide"
  grep -qF "  $f" "$t/SHA256SUMS" || fallo "$f no está en SHA256SUMS"
  ok "SHA-256 correcto"
  export GNUPGHOME="$t/gnupg"; mkdir -m 700 "$GNUPGHOME"
  lista="$(curl -fsS 'https://api.github.com/repos/bitcoinknots/guix.sigs/contents/builder-keys?ref=knots' \
           | python3 -I -c 'import json,sys; [print(x["download_url"]) for x in json.load(sys.stdin) if x["name"].endswith(".gpg")]')" \
    || fallo "No se pudo obtener la lista de claves de bitcoinknots/guix.sigs"
  while read -r u; do curl -fsS "$u" | gpg --batch --quiet --import 2>/dev/null || true; done <<< "$lista"
  n="$(gpg --batch --status-fd 1 --verify "$t/SHA256SUMS.asc" "$t/SHA256SUMS" 2>/dev/null | grep -c '^\[GNUPG:\] GOODSIG' || true)"
  unset GNUPGHOME
  (( n >= KNOTS_MIN_SIGS )) || fallo "Solo $n firmas válidas en SHA256SUMS de Knots (se piden $KNOTS_MIN_SIGS)"
  ok "$n firmas válidas de constructores de Bitcoin Knots"
  tar -xzf "$t/$f" -C "$t"
  mkdir -p "$d"
  install -m 755 "$t/bitcoin-${v}/bin/bitcoind" "$t/bitcoin-${v}/bin/bitcoin-cli" "$d/"
  ok "Bitcoin Knots $v instalado en ~/.local/knots/bin"
}

# Carpeta nueva de Knots (en su volumen): si es de root, la crea sudo para el usuario
# Crea la carpeta de una cadena: como el usuario, con el ayudante del panel (sin contraseña) o con sudo
carpeta_cadena() { # carpeta
  mkdir -p "$1" 2>/dev/null || sudo -n /usr/local/sbin/nodo-root preparar-carpeta "$1" 2>/dev/null \
    || { [[ -t 0 ]] && sudo install -d -o "$USER" -g "$(id -gn)" "$1" 2>/dev/null; } || true
  [[ -d "$1" && -w "$1" ]]
}
carpeta_knots() { # carpeta
  carpeta_cadena "$1" || fallo "No se puede escribir en $1. ¿Está montado el disco? En Proxmox, pásalo al contenedor (pct set <ID> -mpN /ruta/en/el/host,mp=/mnt/disco) y dale permiso al usuario del nodo."
}

paso_knots() {
  if ! si "$INSTALL_KNOTS"; then
    info "Bitcoin Knots desactivado en nodo.conf (INSTALL_KNOTS=0)"
    quitar nodo-knots.timer nodo-knots.service bitcoind-knots.service
    return 0
  fi
  titulo "Bitcoin Knots $KNOTS_VERSION (segunda cadena de Bitcoin)"
  instalar_knots
  carpeta_knots "$KNOTS_DATADIR"
  # KNOTS_BLOCKSDIR (opcional, lo pone «nodo-cadena separar knots»): los bloques (blk/rev*.dat, ~800 GB) en otra
  # carpeta, p. ej. un disco duro grande, y en KNOTS_DIR solo las bases de datos (chainstate, índices), en un SSD
  local bloques="${KNOTS_BLOCKSDIR:-}"; bloques="${bloques%/}"
  if [[ -n "$bloques" ]]; then
    [[ "$bloques" == /* && "$bloques" != "$KNOTS_DATADIR" && "$bloques" != "$KNOTS_DATADIR"/* && "$KNOTS_DATADIR" != "$bloques"/* ]] \
      || fallo "KNOTS_BLOCKSDIR ($bloques) tiene que ser una ruta absoluta fuera de KNOTS_DIR ($KNOTS_DATADIR)."
    carpeta_knots "$bloques"
  fi
  if [[ ! -d "$KNOTS_DATADIR/chainstate" ]]; then
    local libre; libre="$(df -BG --output=avail "${bloques:-$KNOTS_DATADIR}" | tail -n1 | tr -dc 0-9)"
    (( libre >= 900 )) || aviso "En ${bloques:-$KNOTS_DATADIR} solo hay $libre GB libres: la cadena completa necesita ~850 GB (y su explorador, si lo activas, unos cientos de GB más)."
  fi
  local e=""
  [[ -n "$bloques" ]] && e+="# Bloques en otra carpeta (KNOTS_BLOCKSDIR); aquí solo las bases de datos"$'\n'"blocksdir=$bloques"$'\n'
  if [[ "$KNOTS_SYNC" == local ]]; then
    e+=$'# Primera sincronización: SOLO desde tu Bitcoin Core, por la red interna (nodo-knots lo cambia al terminar)\nconnect=127.0.0.1:8333\nlisten=1\nlistenonion=0\nbind=127.0.0.1:8343\n'
  elif [[ "$KNOTS_SYNC" == internet ]]; then
    e+=$'# --- Red: internet directo (sin conexiones entrantes): los otros nodos ven tu IP ---\nlisten=1\nlistenonion=0\nbind=127.0.0.1:8343\n'
    si "$TOR_ON" && e+=$'# Para nodos .onion, Tor\nonion=127.0.0.1:9050\n'
  elif si "$TOR_ON"; then
    if si "$BITCOIN_LISTEN"; then
      e+=$'# --- Red: Tor ---\nlisten=1\nlistenonion=1\ntorcontrol=127.0.0.1:9051\nbind=127.0.0.1:8343\nbind=127.0.0.1:8345=onion\n'
    else
      e+=$'# --- Red: Tor (sin conexiones entrantes) ---\nlisten=1\nlistenonion=0\ntorcontrol=127.0.0.1:9051\nbind=127.0.0.1:8343\n'
    fi
    if si "$BITCOIN_TOR_ONLY"; then e+=$'# Solo por Tor\nproxy=127.0.0.1:9050\nonlynet=onion\n'
    else e+=$'# Internet normal y, para nodos .onion, Tor\nonion=127.0.0.1:9050\n'; fi
  else
    e+=$'# --- Red: internet (Tor desactivado; sin conexiones entrantes) ---\nlisten=1\nlistenonion=0\nbind=127.0.0.1:8343\n'
  fi
  [[ "$KNOTS_SYNC" != local && -n "$BITCOIN_MAXCONN" ]] && e+="maxconnections=$BITCOIN_MAXCONN"$'\n'
  [[ "$KNOTS_SYNC" != local && -n "$BITCOIN_MAXUPLOAD" ]] && e+="maxuploadtarget=$BITCOIN_MAXUPLOAD"$'\n'
  # Política del mempool (Admin → Cadenas → Nodos → Knots): solo lo que no sea lo de Knots por defecto
  local pol=""
  [[ -n "${KNOTS_DATACARRIER:-}" ]] && pol+="datacarrier=$KNOTS_DATACARRIER"$'\n'
  [[ -n "${KNOTS_DATACARRIERSIZE:-}" ]] && pol+="datacarriersize=$KNOTS_DATACARRIERSIZE"$'\n'
  [[ -n "${KNOTS_REJECTPARASITES:-}" ]] && pol+="rejectparasites=$KNOTS_REJECTPARASITES"$'\n'
  [[ -n "${KNOTS_BAREMULTISIG:-}" ]] && pol+="permitbaremultisig=$KNOTS_BAREMULTISIG"$'\n'
  [[ -n "${KNOTS_MAXMEMPOOL:-}" ]] && pol+="maxmempool=$KNOTS_MAXMEMPOOL"$'\n'
  [[ -n "$pol" ]] && e+=$'# --- Política del mempool ---\n'"$pol"
  export KNOTS_EXTRA="$e"
  BTC_RPC_PASS="$(secreto BTC_RPC_PASS)"; KNOTS_RPC_PASS="$(secreto KNOTS_RPC_PASS)"; export BTC_RPC_PASS KNOTS_RPC_PASS
  local c=0
  generar bitcoin-knots.conf "$KNOTS_DATADIR/bitcoin.conf" 600 && c=1 || true
  servicio bitcoind-knots && c=1 || true
  # Que no arranque sin el disco de los bloques montado
  local dropin="$UNIT_DIR/bitcoind-knots.service.d/bloques.conf"
  if [[ -n "$bloques" ]]; then
    if [[ "$(cat "$dropin" 2>/dev/null)" != "[Unit]"$'\n'"RequiresMountsFor=$bloques" ]]; then
      mkdir -p "${dropin%/*}"; printf '[Unit]\nRequiresMountsFor=%s\n' "$bloques" > "$dropin"; c=1
    fi
  elif [[ -f "$dropin" ]]; then rm -f "$dropin"; c=1; fi
  systemctl --user daemon-reload
  arrancar bitcoind-knots "$c"
  # Paso automático a la red cuando acabe la primera sincronización desde Core
  install -D -m 755 "$REPO/herramientas/nodo-knots" "$HOME/.local/bin/nodo-knots"
  servicio nodo-knots || true
  generar systemd/nodo-knots.timer "$UNIT_DIR/nodo-knots.timer" || true
  systemctl --user daemon-reload
  if [[ "$KNOTS_SYNC" == local ]]; then
    systemctl --user enable --now nodo-knots.timer >/dev/null 2>&1 || aviso "no se pudo activar nodo-knots.timer"
    info "Knots descarga la cadena solo desde tu Bitcoin Core (red interna). Al terminar pasa solo a la red (nodo-knots)."
  else
    systemctl --user disable --now nodo-knots.timer >/dev/null 2>&1 || true
  fi
  info "Progreso:  ~/.local/knots/bin/bitcoin-cli -datadir=$KNOTS_DATADIR getblockchaininfo | grep -E 'blocks|progress'"
}

# ---------------------------------------------------------------------------------------------
clonar() { # repo carpeta etiqueta [--recursive]
  local url="$1" dir="$2" tag="$3"
  if [[ ! -d "$dir/.git" ]]; then
    git clone -q ${4:+--recursive} "$url" "$dir"
  fi
  git -C "$dir" fetch -q --tags origin
  git -C "$dir" -c advice.detachedHead=false checkout -q -f "$tag"
  [[ -n "${4:-}" ]] && git -C "$dir" submodule update -q --init --recursive
  return 0
}

paso_electrs() {
  electrs_core
  electrs_knots
}

electrs_core() {
  si "$INSTALL_ELECTRS" && si "$INSTALL_BITCOIN" || { info "electrs desactivado (o Bitcoin Core desactivado)"; quitar electrs-ssl.service electrs.service; return 0; }
  titulo "electrs $ELECTRS_VERSION (servidor Electrum)"
  local d="$HOME/electrs"
  # Ya compilado en esta versión: ni se vuelve a descargar (git fetch por la red, lento por Tor) ni se compila
  if [[ "$(cat "$d/.nodo-version" 2>/dev/null)" != "$ELECTRS_VERSION" || ! -x "$d/target/release/electrs" ]]; then
    clonar https://github.com/romanz/electrs.git "$d" "$ELECTRS_VERSION"
    info "compilando electrs (10–30 min)…"
    (cd "$d" && cargo build --locked --release -j "$(nucleos)")
    echo "$ELECTRS_VERSION" > "$d/.nodo-version"
  fi
  ok "electrs compilado"
  mkdir -p "$ELECTRS_DIR"
  BTC_RPC_PASS="$(secreto BTC_RPC_PASS)"; export BTC_RPC_PASS
  local c=0
  generar electrs.toml "$d/electrs.toml" 600 && c=1 || true
  servicio electrs && c=1 || true
  arrancar electrs "$c"
  local s=0; servicio electrs-ssl && s=1 || true
  arrancar electrs-ssl "$s"
  info "electrs empieza a indexar cuando Bitcoin Core termine de sincronizar."
}

# electrs de Bitcoin Knots: el de mempool (Esplora) con cabeceras BLAKE2b, de github.com/retropex/electrs en un
# commit fijado. Electrum en 50011 / 50012 (SSL) y su API REST solo en 127.0.0.1:3011, para el mempool de Knots.
# Lee los bloques por RPC (--jsonrpc-import): los archivos blk de Knots van cifrados con xor.dat y pueden estar
# en otra carpeta (KNOTS_BLOCKSDIR). La contraseña RPC va en ~/electrs-knots/.cookie (600), no en la línea de
# órdenes. Si no compila, se avisa y sigue el resto.
electrs_knots() {
  local d="$HOME/electrs-knots" src="$HOME/electrs-knots/src"
  if ! si "$KNOTS_WEB"; then
    quitar electrs-knots-ssl.service electrs-knots.service
    return 0
  fi
  titulo "electrs de Bitcoin Knots (cadena BLAKE2b)"
  mkdir -p "$d"; chmod 700 "$d"
  rm -f "$d/electrs.toml" "$d"/electrs.toml.bak-*   # el del electrs anterior (romanz), que no lee BLAKE2b
  if [[ "$(cat "$d/.nodo-version" 2>/dev/null)" != "$KNOTS_ELECTRS_COMMIT" || ! -x "$d/electrs" ]]; then
    if ! clonar https://github.com/retropex/electrs.git "$src" "$KNOTS_ELECTRS_COMMIT"; then
      aviso "no se ha podido descargar el electrs de Knots: queda sin instalar (el resto sigue)"; return 0
    fi
    [[ "$(git -C "$src" rev-parse HEAD)" == "$KNOTS_ELECTRS_COMMIT" ]] || fallo "el electrs de Knots no está en el commit esperado ($KNOTS_ELECTRS_COMMIT)"
    info "compilando el electrs de Knots (20–60 min)…"
    if (cd "$src" && cargo build --locked --release --bin electrs -j "$(nucleos)") >"$d/compilacion.log" 2>&1 \
       && [[ -x "$src/target/release/electrs" ]]; then
      install -m 755 "$src/target/release/electrs" "$d/electrs.nuevo" && mv "$d/electrs.nuevo" "$d/electrs"
      echo "$KNOTS_ELECTRS_COMMIT" > "$d/.nodo-version"
    else
      tail -n 25 "$d/compilacion.log" >&2
      aviso "no se ha podido compilar el electrs de Knots (detalles en ~/electrs-knots/compilacion.log): queda sin instalar (el resto sigue)"
      return 0
    fi
  fi
  ok "electrs de Knots compilado"
  carpeta_knots "$KNOTS_ELECTRS_DIR"
  KNOTS_RPC_PASS="$(secreto KNOTS_RPC_PASS)"; export KNOTS_RPC_PASS
  local k=0 ks=0 ck
  ck="$(umask 077; mktemp "$d/.cookie.XXXXXX")"
  printf '%s:%s' "$BTC_RPC_USER" "$KNOTS_RPC_PASS" > "$ck"
  if cmp -s "$ck" "$d/.cookie"; then rm -f "$ck"; else mv "$ck" "$d/.cookie"; k=1; fi
  servicio electrs-knots && k=1 || true
  arrancar electrs-knots "$k"
  servicio electrs-knots-ssl && ks=1 || true
  arrancar electrs-knots-ssl "$ks"
  ok "electrs de Knots en los puertos 50011 / 50012 (SSL); indexa cuando Knots termine de sincronizar"
}

# ---------------------------------------------------------------------------------------------
# ¿Entra el usuario mempool en esa base de datos con su contraseña?
db_ok() { MYSQL_PWD="$DB_PASS" mariadb -u mempool -h 127.0.0.1 -e "USE \`$1\`" >/dev/null 2>&1 \
  && MYSQL_PWD="$DB_PASS" mariadb -u mempool -h localhost -e "USE \`$1\`" >/dev/null 2>&1; }

# Antes de un sudo: si no hay terminal (actualización desde el panel) y sudo pide contraseña, se para con
# un mensaje claro en vez del error de sudo.
necesita_sudo() { # para qué
  sudo -n true 2>/dev/null && return 0
  [[ -t 0 ]] || fallo "Hace falta sudo para $1 y aquí no hay terminal para pedir la contraseña. En el nodo ejecuta:  cd ~/nodo-cripto && ./install.sh"
}

paso_mempool() {
  si "$INSTALL_MEMPOOL" && si "$INSTALL_ELECTRS" || { info "mempool desactivado (necesita electrs)"; return 0; }
  titulo "mempool $MEMPOOL_VERSION (explorador de Bitcoin)"
  DB_PASS="$(secreto DB_PASS)"; export DB_PASS
  # Si la base de datos ya está y entra con su contraseña, no hace falta sudo (p. ej. al actualizar desde el panel)
  if db_ok mempool; then ok "base de datos MariaDB 'mempool' ya lista"; else
  necesita_sudo "crear la base de datos de mempool"
  sudo mariadb <<SQL
CREATE DATABASE IF NOT EXISTS mempool;
CREATE USER IF NOT EXISTS 'mempool'@'localhost' IDENTIFIED BY '$DB_PASS';
CREATE USER IF NOT EXISTS 'mempool'@'127.0.0.1' IDENTIFIED BY '$DB_PASS';
ALTER USER 'mempool'@'localhost' IDENTIFIED BY '$DB_PASS';
ALTER USER 'mempool'@'127.0.0.1' IDENTIFIED BY '$DB_PASS';
GRANT ALL PRIVILEGES ON mempool.* TO 'mempool'@'localhost';
GRANT ALL PRIVILEGES ON mempool.* TO 'mempool'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
  ok "base de datos MariaDB 'mempool' lista"
  fi
  if si "$KNOTS_WEB" && db_ok mempool_knots; then ok "base de datos MariaDB 'mempool_knots' ya lista"
  elif si "$KNOTS_WEB" && sudo -n /usr/local/sbin/nodo-root mempool-db-knots 2>/dev/null && db_ok mempool_knots; then
    ok "base de datos MariaDB 'mempool_knots' lista (con el ayudante del panel)"
  elif si "$KNOTS_WEB"; then
    necesita_sudo "crear la base de datos del explorador de Knots"
    sudo mariadb <<SQL
CREATE DATABASE IF NOT EXISTS mempool_knots;
GRANT ALL PRIVILEGES ON mempool_knots.* TO 'mempool'@'localhost';
GRANT ALL PRIVILEGES ON mempool_knots.* TO 'mempool'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
    ok "base de datos MariaDB 'mempool_knots' lista"
  fi

  local d="$HOME/mempool"
  # Ya compilado en esta versión: ni se vuelve a descargar ni se compila
  if [[ "$(cat "$d/.nodo-version" 2>/dev/null)" != "$MEMPOOL_VERSION" || ! -f "$d/backend/dist/index.js" || ! -d "$d/frontend/dist/mempool/browser" ]]; then
    clonar https://github.com/mempool/mempool.git "$d" "$MEMPOOL_VERSION"
    rm -f "$d/.nodo-precios"   # código recién descargado: hay que volver a aplicar los precios del panel
    info "compilando el backend (incluye la parte en Rust)…"
    # La parte en Rust (rust/gbt) se compila y se copia a backend/rust-gbt antes de instalar el
    # backend: con el npm de Debian (< 9.4.2) "npm ci" busca esa carpeta antes de crearla.
    (cd "$d/rust/gbt" && npm run build-release && npm run to-backend)
    (cd "$d/backend" && { npm ci --no-install-links --no-audit --no-fund --loglevel=error \
         || npm install --no-install-links --no-audit --no-fund --loglevel=error; } \
       && npm run build --silent)
    info "compilando la web (15–40 min, usa bastante RAM)…"
    (cd "$d/frontend" && export NODE_OPTIONS=--max-old-space-size=4096 \
       && { npm ci --no-audit --no-fund --loglevel=error || npm install --no-audit --no-fund --loglevel=error; } \
       && npm run build --silent)
    echo "$MEMPOOL_VERSION" > "$d/.nodo-version"
  fi
  ok "mempool compilado"
  BTC_RPC_PASS="$(secreto BTC_RPC_PASS)"; export BTC_RPC_PASS
  local c=0 f=0
  # Precios de BTC en EUR y USD sacados del panel del nodo (apps/mempool/precios-panel): mempool no conecta con
  # ningún exchange y los pide por donde diga Admin → Precios (Tor, internet o nada). Se aplica sobre el código
  # de mempool y solo se recompila el backend cuando cambia.
  local pp="$REPO/apps/mempool/precios-panel" huella
  huella="$MEMPOOL_VERSION $(cat "$pp/panel-api.ts" "$pp/price-updater.patch" | sha256sum | cut -d' ' -f1)"
  if [[ "$(cat "$d/.nodo-precios" 2>/dev/null)" != "$huella" ]]; then
    info "mempool: precios del panel (se recompila el backend, unos minutos)…"
    git -C "$d" checkout -q -- backend/src/tasks/price-updater.ts
    install -m 644 "$pp/panel-api.ts" "$d/backend/src/tasks/price-feeds/panel-api.ts"
    git -C "$d" apply "$pp/price-updater.patch" || fallo "no se puede aplicar precios-panel/price-updater.patch a mempool $MEMPOOL_VERSION"
    (cd "$d/backend" && npm run build --silent) || fallo "no se ha podido recompilar el backend de mempool"
    echo "$huella" > "$d/.nodo-precios"
    c=1
  fi
  generar mempool-config.json "$d/backend/mempool-config.json" 600 && c=1 || true
  local w
  for w in serve-frontend.js inicio.html knots-logo.svg; do
    if ! cmp -s "$REPO/apps/mempool/$w" "$d/$w"; then install -m 644 "$REPO/apps/mempool/$w" "$d/$w"; f=1; fi
  done
  # El icono del panel también para la página de inicio y los exploradores (lo sirve serve-frontend.js)
  if ! cmp -s "$REPO/apps/panel/favicon.svg" "$d/favicon.svg"; then install -m 644 "$REPO/apps/panel/favicon.svg" "$d/favicon.svg"; fi
  # Explorador de Ethereum: Otterscan compilado en ~/otterscan/dist; serve-frontend.js lo sirve en el puerto 5100
  # (con /rpc de solo lectura hacia el Reth del LXC) cuando Ethereum está instalado desde el panel.
  # Código de GitHub en la etiqueta y el commit fijados; dependencias con el pnpm-lock.yaml (hashes de integridad).
  local o="$HOME/otterscan"
  if ! si "$INSTALL_OTTERSCAN"; then
    [[ -d "$o/dist" ]] && { rm -rf "$o/dist"; info "Otterscan desactivado (INSTALL_OTTERSCAN=0): quitado"; }
  elif [[ "$(cat "$o/.nodo-version" 2>/dev/null)" != "$OTTERSCAN_VERSION $OTTERSCAN_COMMIT" || ! -f "$o/dist/index.html" ]]; then
    titulo "Otterscan $OTTERSCAN_VERSION (explorador de Ethereum)"
    # Si la descarga o la compilación fallan, se avisa y se sigue: el resto de la web no depende de Otterscan
    if ! clonar https://github.com/otterscan/otterscan.git "$o/src" "$OTTERSCAN_VERSION"; then
      aviso "no se ha podido descargar Otterscan: el explorador de Ethereum queda sin instalar (el resto sigue)"
    elif [[ "$(git -C "$o/src" rev-parse HEAD)" != "$OTTERSCAN_COMMIT" ]]; then
      fallo "Otterscan $OTTERSCAN_VERSION no está en el commit esperado ($OTTERSCAN_COMMIT): no se compila"
    else
      info "compilando Otterscan (unos minutos)…"
      rm -rf "$o/src/dist"
      if (cd "$o/src" && export CYPRESS_INSTALL_BINARY=0 NODE_OPTIONS=--max-old-space-size=3072 \
            && npx --yes pnpm@10.15.1 install --frozen-lockfile --reporter=silent \
            && npx --yes pnpm@10.15.1 run build) >"$o/compilacion.log" 2>&1 && [[ -f "$o/src/dist/index.html" ]]; then
        rm -rf "$o/dist.nuevo"; cp -a "$o/src/dist" "$o/dist.nuevo"; rm -rf "$o/dist"; mv "$o/dist.nuevo" "$o/dist"
        echo "$OTTERSCAN_VERSION $OTTERSCAN_COMMIT" > "$o/.nodo-version"
        ok "Otterscan compilado: http://$LAN_IP:5100 (cuando el LXC de Ethereum esté instalado)"
      else
        tail -n 20 "$o/compilacion.log" >&2
        aviso "no se ha podido compilar Otterscan (detalles en ~/otterscan/compilacion.log): el explorador de Ethereum queda sin instalar (el resto sigue)"
      fi
    fi
  fi
  servicio mempool-frontend && f=1 || true
  if si "$BTC_WEB"; then
    servicio mempool-backend && c=1 || true
    arrancar mempool-backend "$c"
  else
    info "Bitcoin Core desactivado: sin explorador de Bitcoin (/btc/); la web sigue para lo demás"
    quitar mempool-backend.service
  fi
  arrancar mempool-frontend "$f"
  mempool_knots
}

# Rust de una versión mínima (la del rust-toolchain del proyecto). Si el de Debian es más antiguo, se instala esa
# versión solo para el usuario con rustup (~/.rustup y ~/.cargo, sin tocar el sistema ni el PATH de la sesión):
# rustup-init de static.rust-lang.org, comprobado con su .sha256. Escribe en stdout la carpeta bin que hay que poner
# delante en el PATH (vacía si vale el del sistema). Devuelve 1 si no se puede.
rust_minimo() { # versión (p. ej. 1.88)
  local min="$1" v arch t
  v="$(rustc --version 2>/dev/null | awk '{print $2}')"
  if [[ -n "$v" ]] && [[ "$(printf '%s\n%s\n' "$min" "$v" | sort -V | head -n1)" == "$min" ]]; then echo ""; return 0; fi
  if [[ ! -x "$HOME/.cargo/bin/rustup" ]]; then
    case "$(uname -m)" in x86_64) arch=x86_64-unknown-linux-gnu ;; aarch64) arch=aarch64-unknown-linux-gnu ;; *) return 1 ;; esac
    info "el Rust del sistema ($v) es más antiguo que $min: instalo Rust $min para el usuario con rustup…" >&2
    t="$(mktemp -d)"
    if ! curl -fsSL --proto '=https' -o "$t/rustup-init" "https://static.rust-lang.org/rustup/dist/$arch/rustup-init" \
       || ! curl -fsSL --proto '=https' -o "$t/rustup-init.sha256" "https://static.rust-lang.org/rustup/dist/$arch/rustup-init.sha256" \
       || [[ "$(sha256sum "$t/rustup-init" | cut -d' ' -f1)" != "$(cut -d' ' -f1 < "$t/rustup-init.sha256")" ]]; then
      rm -rf "$t"; return 1
    fi
    chmod 755 "$t/rustup-init"
    "$t/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none >&2 || { rm -rf "$t"; return 1; }
    rm -rf "$t"
  fi
  "$HOME/.cargo/bin/rustup" toolchain install "$min" --profile minimal >&2 || return 1
  echo "$HOME/.cargo/bin"
}

# mempool de Bitcoin Knots: el fork de github.com/Horizon-btc/mempool (lee las cabeceras BLAKE2b), en un commit
# fijado, en ~/mempool-knots. Su backend (127.0.0.1:8998) habla con el electrs de Knots por su API REST
# (Esplora, 127.0.0.1:3011) y usa la base de datos mempool_knots; la web la sirve serve-frontend.js en /knots/.
# Si no compila, se avisa y sigue el resto.
mempool_knots() {
  local d="$HOME/mempool-knots"
  if ! si "$KNOTS_WEB"; then
    quitar mempool-knots-backend.service
    return 0
  fi
  titulo "mempool de Bitcoin Knots (cadena BLAKE2b)"
  if [[ "$(cat "$d/.nodo-version" 2>/dev/null)" != "$KNOTS_MEMPOOL_COMMIT" || ! -f "$d/backend/dist/index.js" || ! -d "$d/frontend/dist/mempool/browser" ]]; then
    if ! clonar https://github.com/Horizon-btc/mempool.git "$d" "$KNOTS_MEMPOOL_COMMIT"; then
      aviso "no se ha podido descargar el mempool de Knots: queda sin instalar (el resto sigue)"; quitar mempool-knots-backend.service; return 0
    fi
    [[ "$(git -C "$d" rev-parse HEAD)" == "$KNOTS_MEMPOOL_COMMIT" ]] || fallo "el mempool de Knots no está en el commit esperado ($KNOTS_MEMPOOL_COMMIT)"
    info "compilando el mempool de Knots: backend y web (20–60 min, usa bastante RAM)…"
    rm -f "$d/.nodo-version"
    # Su parte en Rust (rust/gbt) pide un Rust más nuevo que el de Debian 13 (1.85)
    local rmin rbin=""
    rmin="$(tr -dc '0-9.' < "$d/rust/gbt/rust-toolchain" 2>/dev/null)"
    if [[ -n "$rmin" ]] && ! rbin="$(rust_minimo "$rmin")"; then
      aviso "no se ha podido instalar Rust $rmin para el mempool de Knots: queda sin instalar (el resto sigue)"; quitar mempool-knots-backend.service; return 0
    fi
    if ( if [[ -n "$rbin" ]]; then export PATH="$rbin:$PATH" RUSTUP_TOOLCHAIN="$rmin"; fi
         cd "$d/rust/gbt" && npm run build-release && npm run to-backend || exit 1
         cd "$d/backend" || exit 1
         npm ci --no-install-links --no-audit --no-fund --loglevel=error \
           || npm install --no-install-links --no-audit --no-fund --loglevel=error || exit 1
         npm run build --silent || exit 1
         cd "$d/frontend" || exit 1
         export NODE_OPTIONS=--max-old-space-size=4096
         npm ci --no-audit --no-fund --loglevel=error || npm install --no-audit --no-fund --loglevel=error || exit 1
         npm run build --silent ) >"$d/compilacion.log" 2>&1 \
       && [[ -f "$d/backend/dist/index.js" && -d "$d/frontend/dist/mempool/browser" ]]; then
      echo "$KNOTS_MEMPOOL_COMMIT" > "$d/.nodo-version"
    else
      tail -n 25 "$d/compilacion.log" >&2
      aviso "no se ha podido compilar el mempool de Knots (detalles en ~/mempool-knots/compilacion.log): queda sin instalar (el resto sigue)"
      quitar mempool-knots-backend.service
      return 0
    fi
  fi
  ok "mempool de Knots compilado"
  KNOTS_RPC_PASS="$(secreto KNOTS_RPC_PASS)"; export KNOTS_RPC_PASS
  local kc=0
  generar mempool-knots-config.json "$d/backend/mempool-config.json" 600 && kc=1 || true
  servicio mempool-knots-backend && kc=1 || true
  arrancar mempool-knots-backend "$kc"
  rm -f "$HOME/mempool/backend/mempool-knots-config.json"   # el del mempool anterior, que no lee BLAKE2b
  ok "mempool de Knots en http://$LAN_IP/knots/"
}

# ---------------------------------------------------------------------------------------------
instalar_monerod() {
  local v="$MONERO_VERSION" t f h
  # monero-wallet-rpc (del mismo paquete) es para vigilar direcciones con su clave de visualización (Herramientas)
  if "$HOME/.local/bin/monerod" --version 2>/dev/null | grep -q "v${v}[^0-9]" \
     && "$HOME/.local/bin/monero-wallet-rpc" --version 2>/dev/null | grep -q "v${v}[^0-9]"; then ok "monerod $v ya instalado"; return 0; fi
  t="$(tmpdir)"; f="monero-linux-x64-v${v}.tar.bz2"
  export GNUPGHOME="$t/gnupg"; mkdir -m 700 "$GNUPGHOME"
  # Clave de binaryFate (firma los hashes oficiales); huella publicada en getmonero.org
  descargar https://raw.githubusercontent.com/monero-project/monero/master/utils/gpg_keys/binaryfate.asc "$t/binaryfate.asc"
  gpg --batch --quiet --import "$t/binaryfate.asc" 2>/dev/null
  gpg --batch --with-colons --fingerprint 2>/dev/null | grep -q '^fpr:::::::::81AC591FE9C4B65C5806AFC3F0AF4D462A0BDF92:' \
    || fallo "La clave de binaryFate no tiene la huella esperada"
  descargar https://www.getmonero.org/downloads/hashes.txt "$t/hashes.txt"
  gpg --batch --status-fd 1 --verify "$t/hashes.txt" 2>/dev/null | grep -q '^\[GNUPG:\] VALIDSIG 81AC591FE9C4B65C5806AFC3F0AF4D462A0BDF92' \
    || fallo "La firma de hashes.txt no es válida"
  unset GNUPGHOME
  ok "hashes.txt firmado por binaryFate"
  h="$(grep -E "^[0-9a-f]{64}  $f\$" "$t/hashes.txt" | awk '{print $1}')"
  [[ -n "$h" ]] || fallo "hashes.txt no tiene $f. ¿Hay una versión más nueva? Cambia MONERO_VERSION en nodo.conf."
  info "descargando Monero $v…"
  descargar "https://dlsrc.getmonero.org/cli/$f" "$t/$f" "https://downloads.getmonero.org/cli/$f"
  echo "$h  $t/$f" | sha256sum -c --quiet - || fallo "El SHA-256 de $f no coincide"
  ok "SHA-256 correcto"
  tar -xjf "$t/$f" -C "$t"
  install -m 755 "$t"/monero-x86_64-linux-gnu-v"${v}"/monerod "$HOME/.local/bin/monerod"
  install -m 755 "$t"/monero-x86_64-linux-gnu-v"${v}"/monero-wallet-rpc "$HOME/.local/bin/monero-wallet-rpc"
  ok "monerod y monero-wallet-rpc $v instalados en ~/.local/bin"
}

paso_monero() {
  si "$INSTALL_MONERO" || { info "Monero desactivado en nodo.conf"; quitar monero-vigilancia.service monerod.service; return 0; }
  titulo "Monero $MONERO_VERSION (sincroniza por $XMR_SYNC, transacciones por $XMR_TX)"
  if si "$TOR_ON" && [[ ! -s "$HOME/.tor-nodo/hs-monero/hostname" ]]; then fallo "Falta la dirección onion de Monero: ejecuta antes el paso tor"; fi
  if si "$I2P_ON" && [[ ! -s "$HOME/.i2pd/monero-p2p.dat" ]]; then fallo "Faltan las claves I2P de Monero: ejecuta antes el paso i2p"; fi
  instalar_monerod
  carpeta_cadena "$MONERO_DIR" || fallo "No se puede escribir en $MONERO_DIR. ¿Está montado el disco y es del usuario del nodo?"
  XMR_ONION=""; XMR_I2P=""
  if si "$TOR_ON"; then XMR_ONION="$(cat "$HOME/.tor-nodo/hs-monero/hostname")"; fi
  if si "$I2P_ON"; then XMR_I2P="$(i2p_b32 "$HOME/.i2pd/monero-p2p.dat")"; fi
  export XMR_ONION XMR_I2P
  if si "$MONERO_PRUNE"; then MONERO_PRUNE_LINES=$'# Cadena podada\nprune-blockchain=1\nsync-pruned-blocks=1'; else MONERO_PRUNE_LINES="# Cadena completa (sin podar)"; fi
  export MONERO_PRUNE_LINES
  # Redes para las transacciones propias: las pedidas en XMR_TX que estén en marcha
  local tx="" r
  for r in tor i2p; do
    [[ "+$XMR_TX+" == *"+$r+"* ]] || continue
    if [[ "$r" == tor ]] && si "$TOR_ON"; then tx+="${tx:++}tor"; fi
    if [[ "$r" == i2p ]] && si "$I2P_ON"; then tx+="${tx:++}i2p"; fi
  done
  if [[ -z "$tx" ]]; then
    if si "$TOR_ON"; then tx=tor; elif si "$I2P_ON"; then tx=i2p; fi
    if [[ -n "$tx" ]]; then aviso "XMR_TX=$XMR_TX necesita una red que está parada: las transacciones saldrán por $tx"
    else aviso "Sin Tor ni I2P: tus transacciones de Monero salen directas por internet (se ve tu IP)"; fi
  fi
  if [[ "$XMR_SYNC" == tor ]]; then
    XMR_P2P_LINES=$'# Pares y bloques: todo por Tor\nproxy=127.0.0.1:9050'
  else
    XMR_P2P_LINES=$'# Pares y bloques: directo por internet (más rápido; los pares ven tu IP)'
  fi
  [[ -n "$XMR_OUT_PEERS" ]] && XMR_P2P_LINES+=$'\n'"out-peers=$XMR_OUT_PEERS"
  [[ -n "$XMR_IN_PEERS" ]] && XMR_P2P_LINES+=$'\n'"in-peers=$XMR_IN_PEERS"
  [[ -n "$XMR_LIMIT_UP" ]] && XMR_P2P_LINES+=$'\n'"limit-rate-up=$XMR_LIMIT_UP"
  [[ -n "$XMR_LIMIT_DOWN" ]] && XMR_P2P_LINES+=$'\n'"limit-rate-down=$XMR_LIMIT_DOWN"
  if [[ -n "$tx" ]]; then
    XMR_TX_LINES="# Transacciones propias solo por: $tx"
    [[ "+$tx+" == *"+tor+"* ]] && XMR_TX_LINES+=$'\ntx-proxy=tor,127.0.0.1:9050,16'
    [[ "+$tx+" == *"+i2p+"* ]] && XMR_TX_LINES+=$'\ntx-proxy=i2p,127.0.0.1:4447,16'
  else
    XMR_TX_LINES="# Transacciones propias: directas por internet (Tor e I2P desactivados)"
  fi
  # Entradas de otros nodos: solo por Tor e I2P (monerod no escucha en la red)
  XMR_IN_LINES="# Entradas solo por Tor e I2P"
  if si "$TOR_ON"; then XMR_IN_LINES+=$'\n'"anonymous-inbound=$XMR_ONION:18084,127.0.0.1:18084,32"; fi
  if si "$I2P_ON"; then XMR_IN_LINES+=$'\n'"anonymous-inbound=$XMR_I2P:18085,127.0.0.1:18085,32"; fi
  export XMR_P2P_LINES XMR_TX_LINES XMR_IN_LINES
  local c=0 conf="$MONERO_DIR/bitmonero.conf"
  generar bitmonero.conf "$conf" && c=1 || true
  servicio monerod && c=1 || true
  arrancar monerod "$c"
  if [[ -s "$MONERO_DIR/lmdb/data.mdb" ]]; then info "Monero sigue desde la cadena que ya hay en $MONERO_DIR."
  else info "Monero empieza a sincronizar desde cero (1–3 días)."; fi

  # Vigilar direcciones de Monero (panel → Herramientas): monero-wallet-rpc con carteras de solo lectura (dirección +
  # clave de visualización), contra este monerod. Solo en 127.0.0.1:18086 y con contraseña (en ~/.nodo-secretos).
  local vc="$HOME/.config/nodo-cripto/xmr-vigilancia.conf" vd="$HOME/.local/share/nodo-xmr-vigilancia" vt cv=0
  mkdir -p "$HOME/.config/nodo-cripto" "$vd"; chmod 700 "$HOME/.config/nodo-cripto" "$vd"
  vt="$(mktemp "$vc.XXXXXX")"; chmod 600 "$vt"
  printf '%s\n' "daemon-address=127.0.0.1:18081" "trusted-daemon=1" "rpc-bind-ip=127.0.0.1" "rpc-bind-port=18086" \
    "rpc-login=vigilancia:$(secreto XMR_VIGILANCIA_PASS)" "wallet-dir=$vd" "non-interactive=1" \
    "log-file=$vd/monero-wallet-rpc.log" "max-log-files=2" > "$vt"
  if cmp -s "$vt" "$vc"; then rm -f "$vt"; else mv "$vt" "$vc"; cv=1; fi
  servicio monero-vigilancia && cv=1 || true
  arrancar monero-vigilancia "$cv"
}

# ---------------------------------------------------------------------------------------------
paso_rpcproxy() {
  si "$INSTALL_MONERO_RPC_PROXY" && si "$INSTALL_MONERO" || { info "Proxy RPC de Monero desactivado en nodo.conf"; quitar monero-rpc-auth.service; return 0; }
  titulo "RPC de Monero en la red local ($LAN_IP:18081 y :18089)"
  mkdir -p "$HOME/monero-rpc-auth"
  local c=0
  if ! cmp -s "$REPO/apps/monero-rpc-auth/proxy.js" "$HOME/monero-rpc-auth/proxy.js"; then
    install -m 644 "$REPO/apps/monero-rpc-auth/proxy.js" "$HOME/monero-rpc-auth/proxy.js"; c=1
  fi
  if [[ ! -s "$HOME/.monero-rpc-login" ]]; then
    (umask 077; printf 'monero:%s\n' "$(openssl rand -hex 16)" > "$HOME/.monero-rpc-login")
    ok "usuario y contraseña generados en ~/.monero-rpc-login"
  fi
  servicio monero-rpc-auth && c=1 || true
  arrancar monero-rpc-auth "$c"
}

# ---------------------------------------------------------------------------------------------
paso_explorador() {
  if ! { si "$INSTALL_XMR_EXPLORER" && si "$INSTALL_MONERO"; }; then
    info "Explorador de Monero desactivado en nodo.conf"
    quitar xmr-explorer-vigilante.timer xmr-explorer-vigilante.service xmr-explorer-ssl.service xmr-explorer.service
    return 0
  fi
  titulo "Explorador de bloques de Monero (onion-monero-blockchain-explorer)"
  local m="$HOME/monero-src" e="$HOME/onion-monero-blockchain-explorer" tag="v$XMR_EXPLORER_MONERO_SRC"
  if [[ "$(cat "$m/.nodo-version" 2>/dev/null)" != "$tag" ]]; then
    info "descargando el código de Monero $tag (lo necesita el explorador)…"
    clonar https://github.com/monero-project/monero.git "$m" "$tag" --recursive
    rm -rf "$m/build"
    info "compilando Monero (30–90 min)…"
    (cd "$m" && USE_SINGLE_BUILDDIR=1 CFLAGS=-fPIC CXXFLAGS=-fPIC make -j "$(nucleos)" release)
    echo "$tag" > "$m/.nodo-version"
    rm -f "$e/.nodo-version"
  fi
  ok "librerías de Monero compiladas"
  # La rama master del explorador ya sigue a la versión en desarrollo de Monero (FCMP++), y Monero
  # 0.18.5 quitó funciones que usa el explorador. Se compila una versión fija del explorador
  # (XMR_EXPLORER_COMMIT) con el código de Monero con el que la publicaron (XMR_EXPLORER_MONERO_SRC).
  # Solo lee la base de datos (mismo formato en todas las 0.18), así que funciona con el monerod más nuevo.
  clonar https://github.com/moneroexamples/onion-monero-blockchain-explorer.git "$e" "$XMR_EXPLORER_COMMIT"
  if [[ "$(cat "$e/.nodo-version" 2>/dev/null)" != "$tag-$(git -C "$e" rev-parse --short HEAD)" || ! -x "$e/build/xmrblocks" ]]; then
    info "compilando el explorador…"
    rm -rf "$e/build"; mkdir -p "$e/build"
    (cd "$e/build" && cmake -DMONERO_DIR="$m" -DCMAKE_BUILD_TYPE=Release .. >/dev/null && make -j "$(nucleos)")
    echo "$tag-$(git -C "$e" rev-parse --short HEAD)" > "$e/.nodo-version"
  fi
  ok "explorador compilado"
  local c=0; servicio xmr-explorer && c=1 || true
  arrancar xmr-explorer "$c"
  local s=0; servicio xmr-explorer-ssl && s=1 || true
  arrancar xmr-explorer-ssl "$s"
  # Vigilante: xmrblocks se cuelga a veces cuando monerod agranda la base de datos
  install -D -m 755 "$REPO/apps/xmr-explorer/vigilar.sh" "$HOME/.local/bin/xmr-explorer-vigilar"
  servicio xmr-explorer-vigilante || true
  generar systemd/xmr-explorer-vigilante.timer "$UNIT_DIR/xmr-explorer-vigilante.timer" || true
  systemctl --user daemon-reload
  systemctl --user enable --now xmr-explorer-vigilante.timer >/dev/null 2>&1 \
    && ok "vigilante del explorador activo (lo reinicia si deja de contestar)" \
    || aviso "no se pudo activar xmr-explorer-vigilante.timer"
  info "Mientras Monero sincroniza, el explorador muestra solo hasta donde vaya la cadena."
}

# ---------------------------------------------------------------------------------------------
paso_panel() {
  si "$INSTALL_PANEL" || { info "Panel desactivado en nodo.conf"; return 0; }
  titulo "Panel de estado"
  mkdir -p "$HOME/panel"
  local c=0 f
  for f in server.js admin.js eth.js avisos.js qr.js vigilancia.js alertas-precios.js parados.js analizador.js fuentes-precios.js historial-precios.js i18n.js sincro.js index.html logs.html precios.html admin.html herramientas.html btc.svg knots.svg xmr.svg eth.svg favicon.svg; do
    if ! cmp -s "$REPO/apps/panel/$f" "$HOME/panel/$f"; then install -m 644 "$REPO/apps/panel/$f" "$HOME/panel/$f"; c=1; fi
  done
  servicio panel && c=1 || true
  arrancar panel "$c"
  # Herramientas que usa el panel: horario de conexión, copias y mover cadenas
  local h
  for h in nodo-horario nodo-backup nodo-cadena nodo-actualizar nodo-red-test; do install -D -m 755 "$REPO/herramientas/$h" "$HOME/.local/bin/$h"; done
  local hc=0; servicio nodo-horario && hc=1 || true
  arrancar nodo-horario "$hc"
  # Comprobación diaria de actualizaciones de nodo-cripto (solo avisa; se instalan desde el panel)
  servicio nodo-actualizar || true
  generar systemd/nodo-actualizar.timer "$UNIT_DIR/nodo-actualizar.timer" || true
  systemctl --user daemon-reload
  systemctl --user enable --now nodo-actualizar.timer >/dev/null 2>&1 || aviso "no se pudo activar nodo-actualizar.timer"
  ok "panel en http://$LAN_IP:$PANEL_PORT (solo desde la red local)"
  [[ -s "$HOME/.nodo-admin" ]] || info "Para usar la página de admin del panel, pon una contraseña:  ./install.sh admin"
}

# Avisos por SimpleX: simplex-chat (CLI oficial, binario de GitHub comprobado con su SHA-256) como bot local.
# Solo escucha en 127.0.0.1:5225; el panel le habla por ahí, manda los informes y las alertas y crea las
# invitaciones de un solo uso (Admin → Avisos). Su base de datos (claves del bot): ~/.local/share/nodo-simplex
paso_avisos() {
  if ! si "$INSTALL_AVISOS"; then
    if [[ -f "$UNIT_DIR/simplex-nodo.service" ]]; then titulo "Avisos por SimpleX (desactivados)"; quitar simplex-nodo.service; fi
    return 0
  fi
  titulo "Avisos por SimpleX (simplex-chat $SIMPLEX_VERSION)"
  local d="$HOME/.local/simplex" bin="$HOME/.local/bin/simplex-chat" f="simplex-chat-ubuntu-24_04-x86_64" t c=0 l falta=()
  [[ "$(dpkg --print-architecture)" == amd64 ]] || fallo "simplex-chat solo se instala aquí en amd64."
  local libs; libs="$(/sbin/ldconfig -p 2>/dev/null || true)"
  for l in libgmp.so.10 libz.so.1 libcrypto.so.3; do [[ "$libs" == *"$l "* ]] || falta+=("$l"); done
  if (( ${#falta[@]} )); then
    necesita_sudo "instalar las librerías de simplex-chat (${falta[*]})"
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libgmp10 zlib1g libssl3t64 >/dev/null
  fi
  mkdir -p "$d" "$HOME/.local/bin" "$HOME/.local/share/nodo-simplex"; chmod 700 "$HOME/.local/share/nodo-simplex"
  if [[ "$(cat "$d/version" 2>/dev/null)" == "$SIMPLEX_VERSION $SIMPLEX_SHA256" && -x "$bin" ]] \
     && echo "$SIMPLEX_SHA256  $bin" | sha256sum -c --quiet - 2>/dev/null; then
    ok "simplex-chat $SIMPLEX_VERSION ya instalado"
  else
    t="$(tmpdir)"
    info "descargando simplex-chat $SIMPLEX_VERSION…"
    descargar "https://github.com/simplex-chat/simplex-chat/releases/download/$SIMPLEX_VERSION/$f" "$t/$f"
    echo "$SIMPLEX_SHA256  $t/$f" | sha256sum -c --quiet - || fallo "El SHA-256 de $f no coincide con SIMPLEX_SHA256: no se instala"
    ok "SHA-256 correcto"
    install -m 755 "$t/$f" "$bin.nuevo" && mv -f "$bin.nuevo" "$bin"
    echo "$SIMPLEX_VERSION $SIMPLEX_SHA256" > "$d/version"
    ok "simplex-chat $SIMPLEX_VERSION instalado en ~/.local/bin"
    c=1
  fi
  servicio simplex-nodo && c=1 || true
  arrancar simplex-nodo "$c"
  info "Red de SimpleX: $SIMPLEX_RED. Para recibir los avisos: Admin → Avisos → Invitar"
}

# Copias de seguridad de la configuración y las claves (nodo-backup), según BACKUP_* de nodo.conf
paso_backups() {
  titulo "Copias de seguridad"
  install -D -m 755 "$REPO/herramientas/nodo-backup" "$HOME/.local/bin/nodo-backup"
  case "$BACKUP_FRECUENCIA" in
    semanal) BACKUP_CALENDARIO="Mon *-*-* $BACKUP_HORA:00" ;;
    *) BACKUP_CALENDARIO="*-*-* $BACKUP_HORA:00" ;;
  esac
  export BACKUP_CALENDARIO
  servicio nodo-backup || true
  generar systemd/nodo-backup.timer "$UNIT_DIR/nodo-backup.timer" || true
  systemctl --user daemon-reload
  if [[ -n "$BACKUP_DESTINO" && "$BACKUP_FRECUENCIA" != manual ]]; then
    systemctl --user enable nodo-backup.timer >/dev/null 2>&1
    systemctl --user restart nodo-backup.timer
    ok "copias automáticas: $BACKUP_FRECUENCIA a las $BACKUP_HORA ($BACKUP_DESTINO)"
    if si "$BACKUP_CIFRAR" && ! grep -q '^BACKUP_PASS=.' "$SECRETOS" 2>/dev/null; then
      aviso "falta la frase de cifrado de las copias: ponla en el panel (Admin → Copias de seguridad)"
    fi
  else
    systemctl --user disable --now nodo-backup.timer >/dev/null 2>&1 || true
    if [[ -n "$BACKUP_DESTINO" ]]; then info "copias solo a mano (desde el panel o con nodo-backup)"
    else info "sin copias de seguridad (se configuran en el panel: Admin → Copias de seguridad)"; fi
  fi
}

# Contraseña de la página de admin del panel. Solo se guarda su hash (scrypt) en ~/.nodo-admin.
paso_admin() {
  titulo "Contraseña de la página de admin del panel"
  [[ -t 0 ]] || fallo "Este paso pide la contraseña por teclado: ejecútalo desde una terminal."
  [[ -s "$HOME/.nodo-admin" ]] && info "Ya hay una contraseña: se cambiará por la nueva."
  local p1 p2 h
  read -rsp "    Contraseña nueva (12 caracteres o más): " p1; echo
  read -rsp "    Repítela: " p2; echo
  [[ "$p1" == "$p2" ]] || fallo "Las contraseñas no coinciden."
  (( ${#p1} >= 12 )) || fallo "Demasiado corta: pon al menos 12 caracteres."
  h="$(printf '%s' "$p1" | node "$REPO/apps/panel/admin.js" --hash)" || fallo "No se pudo calcular el hash."
  unset p1 p2
  (umask 077; printf '%s\n' "$h" > "$HOME/.nodo-admin")
  ok "contraseña guardada (solo el hash, en ~/.nodo-admin). Entra en http://$LAN_IP:$PANEL_PORT/admin"
}

# ---------------------------------------------------------------------------------------------
paso_resumen() {
  titulo "Resumen"
  local hs="$HOME/.tor-nodo" fp
  fp="$(openssl x509 -in "$HOME/.electrs-ssl/cert.pem" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)"
  cat <<EOF

  Red local ($LAN_IP, o $NODE_NAME si está en tu DNS):
    Panel de estado        http://$LAN_IP:$PANEL_PORT
    Exploradores           http://$LAN_IP   (Bitcoin en /btc/, Monero en /xmr/)
    Electrum / Trezor      $LAN_IP:50002:s   (sin SSL: $LAN_IP:50001:t)
    Monero (carteras)      $LAN_IP:18089     (sin contraseña desde $ALLOW_IPS)

  Por Tor (desde cualquier sitio):
    Electrum / Trezor      $(cat "$hs/hs-electrs/hostname" 2>/dev/null):50001:t
    Explorador Bitcoin     http://$(cat "$hs/hs-mempool/hostname" 2>/dev/null)
    Explorador Monero      http://$(cat "$hs/hs-xmr-explorer/hostname" 2>/dev/null)

  Huella SHA-256 del certificado:
    $fp

  Contraseñas generadas: ~/.nodo-secretos y ~/.monero-rpc-login (no las compartas).
  Estado de todo:        ./estado.sh
EOF
}

# ---------------------------------------------------------------------------------------------
# Asistente web de configuración: escribe nodo.conf antes de instalar nada.
configurar() { # [--seguir [--ya]]  con --seguir la página se queda abierta y enseña la instalación en vivo;
               # con --ya (nodo.conf ya existe) no hay formulario: solo el progreso
  local ya=0; [[ "${2:-}" == --ya ]] && ya=1
  if (( ya )); then titulo "Página de la instalación (en el navegador)"; else titulo "Configuración inicial (en el navegador)"; fi
  [[ $EUID -ne 0 ]] || fallo "Ejecútalo con tu usuario normal, no como root (pedirá sudo cuando haga falta)."
  if ! command -v python3 >/dev/null; then
    (( ya )) && { aviso "sin python3 no hay página: la instalación se ve solo aquí"; return 0; }
    info "hace falta python3 para el asistente: instalándolo…"
    sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 >/dev/null
  fi
  local ip; ip="${LAN_IP:-$(detectar_ip)}"
  if [[ -z "$ip" ]]; then
    (( ya )) && { aviso "no se detecta la IP de red: la instalación se ve solo aquí"; return 0; }
    fallo "No se pudo detectar la IP de red. Crea nodo.conf a mano:  cp nodo.conf.example nodo.conf"
  fi
  (( ya )) || info "Si no tienes navegador a mano: Ctrl+C, y  cp nodo.conf.example nodo.conf  (y edítalo)."
  local py=(python3 -I "$REPO/apps/configurar/configurar.py" --repo "$REPO" --ip "$ip" --puerto "${CONFIG_PORT:-8099}")
  if [[ "${1:-}" != --seguir ]]; then
    local rc=0
    "${py[@]}" || rc=$?
    (( rc == 0 )) || fallo "Configuración cancelada: no se ha instalado nada."
    ok "nodo.conf guardado"
    return 0
  fi

  # Si sigue abierta la página de una instalación anterior (queda 15 min), se cierra: usa el mismo puerto
  local pidf="$HOME/.cache/nodo-cripto/web.pid" viejo
  viejo="$(cat "$pidf" 2>/dev/null || true)"
  if [[ "$viejo" =~ ^[0-9]+$ ]] && tr '\0' ' ' < "/proc/$viejo/cmdline" 2>/dev/null | grep -q 'configurar/configurar.py'; then
    kill "$viejo" 2>/dev/null || true; sleep 1
  fi
  # La página sigue abierta durante la instalación: registro en vivo y barra de progreso
  rm -rf "$ESTADO_DIR"; mkdir -p "$ESTADO_DIR"; chmod 700 "$ESTADO_DIR"
  (( ya )) && py+=(--ya)
  "${py[@]}" --seguir "$ESTADO_DIR" --padre $$ &
  local web=$!
  echo "$web" > "$pidf"
  if (( ya )); then
    sleep 1
    kill -0 "$web" 2>/dev/null || { aviso "no se pudo abrir la página: la instalación se ve solo aquí"; return 0; }
  else
    while [[ ! -f "$ESTADO_DIR/guardado" ]]; do
      kill -0 "$web" 2>/dev/null || { wait "$web" || true; fallo "Configuración cancelada: no se ha instalado nada."; }
      sleep 1
    done
    ok "nodo.conf guardado: la instalación sigue aquí y en la página"
  fi
  # Todo lo que sale por la terminal va también al registro que enseña la página
  exec > >(tee -a "$ESTADO_DIR/registro") 2>&1
  export NODO_PROGRESO="$ESTADO_DIR/progreso"
}

# sudo una sola vez al principio y renovado en segundo plano: la instalación no se para a pedirlo
mantener_sudo() {
  info "Pide la contraseña de sudo ahora, para no tener que volver a la terminal durante la instalación."
  sudo -v || fallo "Hace falta sudo para instalar."
  ( while sleep 50; do kill -0 $$ 2>/dev/null || exit 0; sudo -n true 2>/dev/null || exit 0; done ) &
  SUDO_PID=$!
}

# ---------------------------------------------------------------------------------------------
main() {
  if [[ "${1:-}" == --lista || "${1:-}" == -h || "${1:-}" == --help ]]; then
    echo "Pasos (en orden): ${PASOS[*]}"
    echo "Aparte: configurar (asistente web que escribe nodo.conf), admin (contraseña de la página de admin del panel)"
    echo "Uso: ./install.sh [paso ...]"; exit 0
  fi
  if [[ "${1:-}" == configurar ]]; then
    configurar
    info "Para aplicar los cambios:  ./install.sh"
    exit 0
  fi
  # La instalación se ve también en el navegador (barra de progreso y terminal). La primera vez (sin
  # nodo.conf) la página empieza por el asistente; si ya hay nodo.conf, va directa al progreso.
  # NODO_WEB=0 ./install.sh  instala solo en la terminal.
  ESTADO_DIR="$HOME/.cache/nodo-cripto/instalacion" SUDO_PID=""
  local modo=""
  if [[ ! -f "$REPO/nodo.conf" ]]; then
    (( $# == 0 )) && modo=nuevo
  elif [[ "${NODO_WEB:-1}" != 0 && $EUID -ne 0 && " $* " != *" admin "* ]]; then
    modo=ya
  fi
  if [[ -n "$modo" ]]; then
    [[ $EUID -ne 0 ]] || fallo "Ejecútalo con tu usuario normal, no como root (pedirá sudo cuando haga falta)."
    mantener_sudo
    trap 'rc=$?; rm -rf "$TMP_BASE"; [[ -n "$SUDO_PID" ]] && kill "$SUDO_PID" 2>/dev/null; [[ -d "$ESTADO_DIR" ]] && echo "$rc" > "$ESTADO_DIR/fin"' EXIT
    if [[ "$modo" == nuevo ]]; then configurar --seguir; else configurar --seguir --ya; fi
  fi
  cargar_config
  local pasos=("$@") p
  (( ${#pasos[@]} )) || pasos=("${PASOS[@]}")
  for p in "${pasos[@]}"; do
    declare -F "paso_$p" >/dev/null || fallo "Paso desconocido: $p (pasos: ${PASOS[*]})"
  done
  [[ -n "${NODO_PROGRESO:-}" ]] && echo "pasos ${pasos[*]}" > "$NODO_PROGRESO"
  for p in "${pasos[@]}"; do
    [[ -n "${NODO_PROGRESO:-}" ]] && echo "paso $(date +%s) $p" >> "$NODO_PROGRESO"
    "paso_$p"
  done
  # Instalación completa y bien: desde este commit, nodo-actualizar solo aplica los pasos que toquen los cambios
  if (( $# == 0 )); then mkdir -p "$HOME/.cache/nodo-cripto"; git -C "$REPO" rev-parse HEAD > "$HOME/.cache/nodo-cripto/aplicado" 2>/dev/null || true; fi
  return 0
}

main "$@"
