#!/usr/bin/env bash
# nodo-cripto: crea en Proxmox un contenedor LXC (Debian 13, sin privilegios) listo para ./install.sh.
#
# Se ejecuta como root EN EL HOST de Proxmox. Las cadenas pueden ir:
#   --datos RUTA            en un disco ya montado en el host (dentro: /mnt/Blockchain)
#   --disco RUTA[:DENTRO]   en más discos del host, uno por cadena si quieres (se puede repetir)
#   --volumen ALM:GB[:DENTRO]  en volúmenes NUEVOS que crea Proxmox en un almacenamiento (se puede repetir)
#   --raiz GB               o en el propio disco del contenedor, si le das espacio de sobra
#   --bloques RUTA          los bloques de Bitcoin en otro disco o un NAS montado en el host
# Si un disco trae cadenas de otro nodo, se reutilizan. Luego, en el asistente de ./install.sh,
# se elige qué cadena va en cada carpeta.
#
# Uso:
#   ./crear-lxc.sh --datos /mnt/nodo-datos [opciones]
#   ./crear-lxc.sh --disco /mnt/ssd1 --disco /mnt/ssd2:/mnt/ssd-monero
#   ./crear-lxc.sh --volumen local-lvm:1000:/mnt/cadenas
#   ./crear-lxc.sh --ayuda
#
# El usuario del nodo (uid 1000 por defecto) es el MISMO uid dentro y fuera del contenedor
# (lxc.idmap), así los archivos del disco valen igual en este LXC, en una VM o en otro PC.
set -Eeuo pipefail

ID="" NOMBRE=nodo-cripto DATOS="" BLOQUES="" ALMACEN=local-lvm PLANTILLAS=local RAIZ=64 RAM=16384 SWAP=2048
DISCOS_H=() VOLUMENES=() VOL_DENTRO=()
NUCLEOS=4 PUENTE=vmbr0 IP=dhcp GW="" MAC="" VLAN="" USUARIO=nodo UIDN=1000 REPO_URL="" CHOWN=0 SIMULAR=0

ayuda() {
  cat <<'EOF'
Uso: ./crear-lxc.sh [--datos RUTA] [--disco RUTA[:DENTRO]]… [--volumen ALM:GB[:DENTRO]]… [opciones]

Dónde van las cadenas (se pueden combinar; luego el asistente de ./install.sh elige cuál va en cada sitio):
  --datos RUTA       carpeta del HOST con el disco de las cadenas montado; dentro: /mnt/Blockchain
  --disco RUTA[:DENTRO]  otra carpeta/disco del HOST (p. ej. un SSD para Monero); dentro: DENTRO o
                     /mnt/<nombre>. Se puede repetir.
  --volumen ALM:GB[:DENTRO]  volumen NUEVO de GB gigas en el almacenamiento ALM (p. ej. local-lvm:1000);
                     dentro: DENTRO o /mnt/cadenasN. Se puede repetir.
  --raiz GB          tamaño del disco del sistema del contenedor (64). Sin ninguna de las anteriores,
                     las cadenas van aquí: ponle ~1500.
  --bloques RUTA     carpeta del HOST para los bloques de Bitcoin (otro disco o un NAS montado en el
                     host); dentro: /mnt/bloques-bitcoin

Contenedor:
  --id N             número del contenedor (por defecto, el siguiente libre)
  --nombre NOMBRE    nombre del contenedor (nodo-cripto)
  --almacen ALM      almacenamiento del disco del sistema (local-lvm)
  --ram MB           memoria (16384)       --swap MB   swap (2048)
  --nucleos N        núcleos (4)
  --puente vmbrX     puente de red (vmbr0) --vlan N    etiqueta VLAN (ninguna)
  --ip IP/MÁSCARA    IP fija, p. ej. 192.168.30.11/24 (por defecto dhcp)
  --gw IP            puerta de enlace (necesaria con IP fija)
  --mac MAC          MAC fija (útil si el router tiene una reserva DHCP)
  --usuario NOMBRE   usuario del nodo dentro del contenedor (nodo)
  --uid N            su uid/gid (1000): el dueño de los archivos del disco
  --repo URL         repositorio a clonar en ~/nodo-cripto (por defecto, el de este script si es https)
  --plantillas ALM   almacenamiento de las plantillas LXC (local)
  --chown            si las cadenas del disco son de otro uid, cambiarlas al del usuario (tarda)
  --simular          solo muestra lo que haría
EOF
}

C_AZ=$'\e[1;34m' C_OK=$'\e[1;32m' C_AV=$'\e[1;33m' C_ER=$'\e[1;31m' C_0=$'\e[0m'
[[ -t 1 ]] || { C_AZ=; C_OK=; C_AV=; C_ER=; C_0=; }
titulo() { printf '\n%s==> %s%s\n' "$C_AZ" "$*" "$C_0"; }
info()   { printf '    %s\n' "$*"; }
ok()     { printf '    %s✔ %s%s\n' "$C_OK" "$*" "$C_0"; }
aviso()  { printf '    %s⚠ %s%s\n' "$C_AV" "$*" "$C_0" >&2; }
fallo()  { printf '\n%s✖ %s%s\n' "$C_ER" "$*" "$C_0" >&2; exit 1; }
trap 'fallo "Error en la línea $LINENO: $BASH_COMMAND"' ERR
# Ejecuta, o solo lo enseña con --simular
x() { if (( SIMULAR )); then printf '    [simular] %s\n' "$*"; else "$@"; fi; }
dentro() { x pct exec "$ID" -- "$@"; }

while (( $# )); do
  case "$1" in
    --datos) DATOS="${2%/}"; shift ;;
    --bloques) BLOQUES="${2%/}"; shift ;;
    --id) ID="$2"; shift ;;
    --nombre) NOMBRE="$2"; shift ;;
    --almacen) ALMACEN="$2"; shift ;;
    --plantillas) PLANTILLAS="$2"; shift ;;
    --disco) DISCOS_H+=("${2%/}"); shift ;;
    --volumen) VOLUMENES+=("$2"); shift ;;
    --raiz) RAIZ="$2"; shift ;;
    --ram) RAM="$2"; shift ;;
    --swap) SWAP="$2"; shift ;;
    --nucleos) NUCLEOS="$2"; shift ;;
    --puente) PUENTE="$2"; shift ;;
    --vlan) VLAN="$2"; shift ;;
    --ip) IP="$2"; shift ;;
    --gw) GW="$2"; shift ;;
    --mac) MAC="$2"; shift ;;
    --usuario) USUARIO="$2"; shift ;;
    --uid) UIDN="$2"; shift ;;
    --repo) REPO_URL="$2"; shift ;;
    --chown) CHOWN=1 ;;
    --simular) SIMULAR=1 ;;
    -h|--ayuda|--help) ayuda; exit 0 ;;
    *) ayuda >&2; fallo "Opción desconocida: $1" ;;
  esac
  shift
done

# --- Comprobaciones ----------------------------------------------------------------------------
titulo "Comprobaciones"
if (( ! SIMULAR )); then
  [[ $EUID -eq 0 ]] || fallo "Ejecútalo como root en el host de Proxmox."
  command -v pct >/dev/null || fallo "No encuentro 'pct': esto se ejecuta en el host de Proxmox, no dentro de una VM."
fi
for v in RAIZ RAM SWAP NUCLEOS UIDN; do [[ "${!v}" =~ ^[0-9]+$ ]] || fallo "--${v,,} tiene que ser un número (es «${!v}»)."; done
(( UIDN >= 1000 && UIDN < 65536 )) || fallo "--uid tiene que estar entre 1000 y 65535."
[[ "$USUARIO" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || fallo "--usuario «$USUARIO» no es un nombre de usuario válido."
[[ "$NOMBRE" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,62})$ ]] || fallo "--nombre «$NOMBRE» no vale como nombre de máquina."
if [[ "$IP" != dhcp ]]; then
  [[ "$IP" =~ ^[0-9.]+/[0-9]+$ ]] || fallo "--ip tiene que ser dhcp o IP/MÁSCARA (p. ej. 192.168.30.11/24)."
  [[ -n "$GW" ]] || fallo "Con IP fija hace falta --gw (la puerta de enlace)."
fi

# Montajes: carpetas del host (mp) y volúmenes nuevos de Proxmox
MP=()        # argumentos --mpN para pct create
HOST_DIRS=() # carpetas del host que se montan (para revisar dueños)
DENTRO_USADO=()
anadir_host() { # ruta_host ruta_dentro
  local h="$1" d="$2"
  [[ "$h" == /* && "$d" == /* && "$h$d" != *[[:space:],]* ]] || fallo "Rutas no válidas: «$h» → «$d» (absolutas, sin espacios ni comas)."
  [[ -d "$h" ]] || fallo "$h no existe en el host. Monta antes ahí el disco."
  if mountpoint -q "$h"; then ok "$h ($(findmnt -no SOURCE,FSTYPE "$h" | tr -s ' ')) → $d"
  else aviso "$h no es un punto de montaje: lo que vaya ahí estará en el disco del host. ¿Está montado el disco?"; fi
  for u in "${DENTRO_USADO[@]}"; do [[ "$u" != "$d" ]] || fallo "Dos discos irían a la misma carpeta $d del contenedor."; done
  DENTRO_USADO+=("$d"); HOST_DIRS+=("$h")
  MP+=("--mp${#DENTRO_USADO[@]}" "$h,mp=$d")
}
[[ -n "$DATOS" ]] && anadir_host "$DATOS" /mnt/Blockchain
for e in "${DISCOS_H[@]}"; do
  if [[ "$e" == *:* ]]; then anadir_host "${e%%:*}" "${e#*:}"; else anadir_host "$e" "/mnt/$(basename "$e")"; fi
done
[[ -n "$BLOQUES" ]] && anadir_host "$BLOQUES" /mnt/bloques-bitcoin
nv=0
for e in "${VOLUMENES[@]}"; do
  IFS=: read -r alm gb den <<< "$e"
  nv=$((nv + 1)); den="${den:-/mnt/cadenas$nv}"
  [[ -n "$alm" && "$gb" =~ ^[0-9]+$ && "$den" == /* ]] || fallo "--volumen tiene que ser ALMACÉN:GB[:/ruta] (p. ej. local-lvm:1000:/mnt/monero), no «$e»."
  for u in "${DENTRO_USADO[@]}"; do [[ "$u" != "$den" ]] || fallo "Dos discos irían a la misma carpeta $den del contenedor."; done
  DENTRO_USADO+=("$den"); VOL_DENTRO+=("$den")
  MP+=("--mp${#DENTRO_USADO[@]}" "$alm:$gb,mp=$den,backup=0")
  ok "volumen nuevo de $gb GB en $alm → $den (las copias de seguridad de Proxmox no lo incluyen)"
done
# mp0 es el primero: renumerar desde 0
for ((i = 0; i < ${#MP[@]}; i += 2)); do MP[i]="--mp$((i / 2))"; done
if (( ${#DENTRO_USADO[@]} == 0 )); then
  aviso "sin --datos, --disco ni --volumen: las cadenas irán en el disco del sistema del contenedor (${RAIZ} GB)"
  (( RAIZ >= 1200 )) || aviso "con --raiz $RAIZ no caben (Bitcoin + electrs + Monero ocupan ~1,1 TB): usa --raiz 1500 o un disco aparte"
fi

if [[ -n "$BLOQUES" ]]; then
  case "$(findmnt -no FSTYPE -T "$BLOQUES")" in
    nfs*) info "NFS: el NAS tiene que dejar escribir al uid $UIDN (o mapear a él con all_squash/anonuid)" ;;
    cifs|smb*) info "SMB: monta el recurso en el host con uid=$UIDN,gid=$UIDN para que el contenedor pueda escribir" ;;
  esac
fi

if [[ -z "$ID" ]]; then
  if (( SIMULAR )) && ! command -v pvesh >/dev/null; then ID=999; else ID="$(pvesh get /cluster/nextid)"; fi
fi
[[ "$ID" =~ ^[0-9]+$ ]] || fallo "--id tiene que ser un número."
if (( ! SIMULAR )) && { pct status "$ID" >/dev/null 2>&1 || qm status "$ID" >/dev/null 2>&1 || [[ -e "/etc/pve/nodes/"*"/lxc/$ID.conf" ]]; }; then
  fallo "Ya existe una VM o contenedor con el número $ID. Usa --id con otro."
fi
ok "contenedor $ID «$NOMBRE»: ${NUCLEOS} núcleos, ${RAM} MB de RAM, disco del sistema de ${RAIZ} GB en $ALMACEN"

# Cadenas que ya hay en los discos del host: tienen que ser del uid del usuario
hay=() ajenas=()
for h in "${HOST_DIRS[@]}"; do
  for d in "$h" "$h"/*; do
    [[ -d "$d/chainstate" ]] && hay+=("Bitcoin en $d")
    [[ -s "$d/lmdb/data.mdb" ]] && hay+=("Monero en $d")
    [[ -d "$d/blocks" && ! -d "$d/chainstate" ]] && hay+=("bloques en $d")
    [[ "${d##*/}" == electrs-db && -n "$(ls -A "$d" 2>/dev/null)" ]] && hay+=("electrs en $d")
  done
  a="$(find "$h" -mindepth 1 -maxdepth 2 ! -user "$UIDN" ! -path "$h/lost+found*" -print -quit 2>/dev/null || true)"
  [[ -n "$a" ]] && ajenas+=("$h")
done
if (( ${#hay[@]} )); then ok "cadenas encontradas, se reutilizan: ${hay[*]}"
elif (( ${#HOST_DIRS[@]} )); then info "los discos no tienen cadenas: se sincronizarán desde cero"; fi
if (( ${#ajenas[@]} )); then
  if (( CHOWN )); then
    for h in "${ajenas[@]}"; do
      info "cambiando el dueño de $h a $UIDN:$UIDN (con muchos archivos tarda unos minutos)…"
      x chown -R "$UIDN:$UIDN" "$h" || aviso "no se pudo cambiar todo en $h (en un NAS, dale permiso al uid $UIDN desde el NAS)"
    done
    ok "cadenas con dueño $UIDN"
  else
    fallo "Hay archivos que no son del uid $UIDN en: ${ajenas[*]}. Vuelve a ejecutar con --chown para cambiarlos (o usa --uid con el suyo)."
  fi
fi
for h in "${HOST_DIRS[@]}"; do
  [[ "$(stat -c %u "$h")" == "$UIDN" ]] || x chown "$UIDN:$UIDN" "$h" || aviso "no se pudo cambiar el dueño de $h"
done

if [[ -z "$REPO_URL" ]]; then
  r="$(git -C "$(dirname "$(readlink -f "$0")")" remote get-url origin 2>/dev/null || true)"
  [[ "$r" == https://* ]] && REPO_URL="$r"
fi

# --- Plantilla Debian 13 -----------------------------------------------------------------------
titulo "Plantilla Debian 13"
if (( SIMULAR )) && ! command -v pveam >/dev/null; then
  PLANTILLA="debian-13-standard_X_amd64.tar.zst"
else
  pveam update >/dev/null || aviso "no se pudo actualizar la lista de plantillas; uso la que haya"
  ARQ="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
  PLANTILLA="$(pveam available --section system | awk '{print $2}' | grep "^debian-13-standard_.*_${ARQ}\.tar" | sort -V | tail -n1 || true)"
  [[ -n "$PLANTILLA" ]] || PLANTILLA="$(pveam list "$PLANTILLAS" | awk '{print $1}' | sed 's|.*/||' | grep "^debian-13-standard_.*_${ARQ}\.tar" | sort -V | tail -n1 || true)"
  [[ -n "$PLANTILLA" ]] || fallo "No encuentro la plantilla debian-13-standard para $ARQ (pveam available --section system)."
fi
if (( ! SIMULAR )) && pveam list "$PLANTILLAS" | grep -q "/$PLANTILLA"; then ok "$PLANTILLA ya descargada"
else x pveam download "$PLANTILLAS" "$PLANTILLA"; ok "$PLANTILLA descargada"; fi

# --- Contenedor --------------------------------------------------------------------------------
titulo "Creando el contenedor $ID"
red="name=eth0,bridge=$PUENTE,ip=$IP"
[[ -n "$GW" ]] && red+=",gw=$GW"
[[ -n "$MAC" ]] && red+=",hwaddr=$MAC"
[[ -n "$VLAN" ]] && red+=",tag=$VLAN"
x pct create "$ID" "$PLANTILLAS:vztmpl/$PLANTILLA" \
  --hostname "$NOMBRE" --ostype debian --unprivileged 1 --features nesting=1 \
  --cores "$NUCLEOS" --memory "$RAM" --swap "$SWAP" --rootfs "$ALMACEN:$RAIZ" \
  --net0 "$red" --onboot 1 --timezone host "${MP[@]}"
ok "contenedor creado${DENTRO_USADO[*]:+, con los discos en: ${DENTRO_USADO[*]}}"

# El uid del usuario se mapea tal cual: dentro y fuera es el mismo dueño de los archivos
for f in /etc/subuid /etc/subgid; do
  if ! grep -qx "root:$UIDN:1" "$f" 2>/dev/null; then
    if (( SIMULAR )); then info "[simular] echo root:$UIDN:1 >> $f"; else echo "root:$UIDN:1" >> "$f"; fi
  fi
done
a=$((UIDN + 1)) resto=$((65536 - UIDN - 1))
mapa="lxc.idmap: u 0 100000 $UIDN
lxc.idmap: g 0 100000 $UIDN
lxc.idmap: u $UIDN $UIDN 1
lxc.idmap: g $UIDN $UIDN 1
lxc.idmap: u $a $((100000 + a)) $resto
lxc.idmap: g $a $((100000 + a)) $resto"
if (( SIMULAR )); then printf '    [simular] añadir a /etc/pve/lxc/%s.conf:\n%s\n' "$ID" "$(sed 's/^/      /' <<< "$mapa")"
else printf '%s\n' "$mapa" >> "/etc/pve/lxc/$ID.conf"; fi
ok "uid/gid $UIDN igual dentro y fuera (lxc.idmap)"

x pct start "$ID"
if (( ! SIMULAR )); then
  info "esperando a que el contenedor tenga red…"
  for ((i = 0; i < 60; i++)); do pct exec "$ID" -- getent hosts deb.debian.org >/dev/null 2>&1 && break; sleep 2; done
  pct exec "$ID" -- getent hosts deb.debian.org >/dev/null 2>&1 || fallo "El contenedor no tiene red ni DNS (revisa --ip/--gw/--puente, o el DHCP del router)."
fi
ok "contenedor en marcha y con red"

# --- Dentro del contenedor ---------------------------------------------------------------------
titulo "Preparando Debian dentro del contenedor"
dentro bash -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get -y -qq full-upgrade >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq sudo git ca-certificates curl >/dev/null'
ok "sistema actualizado; sudo y git instalados"
dentro bash -c "getent passwd $UIDN >/dev/null && { echo 'el uid $UIDN ya existe en el contenedor' >&2; exit 1; }; groupadd -g $UIDN $USUARIO && useradd -m -u $UIDN -g $UIDN -G sudo -s /bin/bash $USUARIO"
ok "usuario $USUARIO (uid $UIDN) creado, con sudo"
for d in "${VOL_DENTRO[@]}"; do dentro chown "$UIDN:$UIDN" "$d"; done
(( ${#VOL_DENTRO[@]} )) && ok "volúmenes nuevos listos para $USUARIO: ${VOL_DENTRO[*]}"
if [[ -n "$REPO_URL" ]]; then
  dentro su - "$USUARIO" -c "git clone -q '$REPO_URL' ~/nodo-cripto"
  ok "repositorio clonado en /home/$USUARIO/nodo-cripto"
else
  aviso "no sé de qué repositorio clonar (usa --repo URL): clónalo tú dentro como $USUARIO"
fi
if [[ -t 0 ]] && (( ! SIMULAR )); then
  info "Pon la contraseña de $USUARIO (para sudo y para entrar por SSH):"
  until pct exec "$ID" -- passwd "$USUARIO"; do aviso "inténtalo otra vez"; done
else
  aviso "falta la contraseña de $USUARIO:  pct exec $ID -- passwd $USUARIO"
fi

# --- Siguiente paso ----------------------------------------------------------------------------
titulo "Listo"
cat <<EOF

  Entra en el contenedor como $USUARIO:
    pct enter $ID        y luego   su - $USUARIO
    (o por SSH, a su IP: pct exec $ID -- ip -br -4 a)

  Y ejecuta el instalador:
    cd ~/nodo-cripto && ./install.sh

  Primero abre un asistente web (te da la dirección en la terminal) donde eliges en qué carpeta
  va cada cadena (discos del contenedor: ${DENTRO_USADO[*]:-ninguno, todo en su disco del sistema}).
  ${BLOQUES:+Para los bloques de Bitcoin: «Otra carpeta» → /mnt/bloques-bitcoin. }Si un disco trae cadenas sincronizadas, se aprovechan.

EOF
