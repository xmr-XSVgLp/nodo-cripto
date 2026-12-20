#!/usr/bin/env bash
# nodo-cripto: crea en Proxmox el LXC de Ethereum (Debian 13, sin privilegios) con Reth + Nimbus,
# y lo deja listo para que el panel del nodo lo administre por SSH.
#
# NO se descarga de GitHub: lo genera el panel (Admin → Cadenas → Ethereum) con tus datos (IP, disco,
# RAM…), una contraseña de un solo uso para avisar al panel y la clave SSH pública del panel. Se ejecuta
# como root EN EL HOST de Proxmox con el comando que da el panel, que comprueba antes su SHA-256.
# Si algo falla, arregla lo que diga y vuelve a ejecutar el mismo comando: sigue donde se quedó.
#
# Qué hace:
#   1. Comprueba el host, el almacenamiento, el disco del historial (modo mixto) y que la IP esté libre.
#   2. Descarga la plantilla de Debian 13 (si no la tienes).
#   3. Crea el contenedor: disco del sistema, un volumen para la cadena (/mnt/eth) y, en modo mixto,
#      la carpeta del disco duro para el historial (/mnt/eth-historial).
#   4. Lo arranca y comprueba que tiene red.
#   5. Instala lo justo (curl, python3, ssh, sudo) y crea el usuario eth.
#   6. Descarga Reth y Nimbus de sus releases oficiales y comprueba su SHA-256.
#   7. Crea los servicios y el acceso del panel: solo con su clave, solo desde su IP y solo para las
#      órdenes de nodo-eth-agente (estado, arrancar/parar, logs, actualizar).
#   8. Punto de partida de Nimbus (checkpoint sync): pide el último bloque final a dos servidores
#      públicos distintos, comprueba que coinciden y Nimbus lo verifica con su cliente ligero.
#   9. Arranca Reth y Nimbus y avisa al panel.
set -Eeuo pipefail

#@@DATOS@@

TOTAL=9
C_AZ=$'\e[1;34m' C_OK=$'\e[1;32m' C_AV=$'\e[1;33m' C_ER=$'\e[1;31m' C_0=$'\e[0m'
[[ -t 1 ]] || { C_AZ=; C_OK=; C_AV=; C_ER=; C_0=; }
PASO=0
titulo() { printf '\n%s==> [%s/%s] %s%s\n' "$C_AZ" "$PASO" "$TOTAL" "$*" "$C_0"; }
info()   { printf '    %s\n' "$*"; }
ok()     { printf '    %s✔ %s%s\n' "$C_OK" "$*" "$C_0"; }
aviso()  { printf '    %s⚠ %s%s\n' "$C_AV" "$*" "$C_0" >&2; }

# Avisa al panel de cómo va (si no contesta, sigue igual)
json() { python3 -I -c 'import json,sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2]))))' "$@"; }
panel() { # ruta json
  curl -fsS -m 15 -X POST -H 'Content-Type: application/json' --data-binary "$2" "$PANEL_URL$1?t=$TOKEN" >/dev/null 2>&1 || true
}
paso() { # texto
  PASO=$((PASO + 1)); titulo "$1"
  panel /eth/progreso "$(json paso "$PASO" total "$TOTAL" texto "$1" estado en-curso ctid "${CTID:-}")"
}
fallo() {
  printf '\n%s✖ %s%s\n' "$C_ER" "$*" "$C_0" >&2
  panel /eth/progreso "$(json paso "$PASO" total "$TOTAL" texto "$*" estado error ctid "${CTID:-}")"
  exit 1
}
trap 'fallo "Error en la línea $LINENO: $BASH_COMMAND"' ERR
dentro() { pct exec "$CTID" -- "$@"; }

#@@ARCHIVOS@@

# --- 1. Comprobaciones -------------------------------------------------------------------------
paso "Comprobaciones"
[[ $EUID -eq 0 ]] || fallo "Ejecútalo como root en el host de Proxmox."
command -v pct >/dev/null && command -v pvesm >/dev/null || fallo "No encuentro 'pct': esto se ejecuta en el host de Proxmox."
[[ "$(dpkg --print-architecture)" == amd64 ]] || fallo "Solo hay programas de Ethereum preparados para amd64."
[[ "$MODO" == nvme || "$MODO" == mixto ]] || fallo "MODO no válido: $MODO"
[[ "$IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]] || fallo "IP no válida: $IP"
[[ "$GW" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fallo "Puerta de enlace no válida: $GW"
for v in RAM SWAP NUCLEOS RAIZ VOL_GB; do [[ "${!v}" =~ ^[0-9]+$ ]] || fallo "$v tiene que ser un número"; done

# ¿Ya existe (una ejecución anterior que se cortó)? Entonces se sigue con ese contenedor.
EXISTE=0
previo="$(grep -l '^#nodo-cripto-eth' /etc/pve/lxc/*.conf 2>/dev/null | head -n1 || true)"
if [[ -n "$previo" ]]; then
  previo="$(basename "$previo" .conf)"
  [[ -z "$CTID" || "$CTID" == "$previo" ]] || fallo "Ya hay un LXC de Ethereum de nodo-cripto (el $previo). Bórralo (pct destroy $previo) o usa ese número."
  CTID="$previo"; EXISTE=1
  ok "ya existe el contenedor $CTID de una ejecución anterior: sigo con él"
else
  [[ -n "$CTID" ]] || CTID="$(pvesh get /cluster/nextid)"
  [[ "$CTID" =~ ^[0-9]+$ ]] || fallo "Número de contenedor no válido: $CTID"
  if pct status "$CTID" >/dev/null 2>&1 || qm status "$CTID" >/dev/null 2>&1; then fallo "Ya existe una VM o contenedor con el número $CTID."; fi
  pvesm status --storage "$ALMACEN" >/dev/null 2>&1 || fallo "No existe el almacenamiento $ALMACEN (mira: pvesm status)."
  libre="$(pvesm status --storage "$ALMACEN" | awk 'NR==2 {print int($6/1048576)}')"
  if [[ -n "$libre" ]] && (( libre < VOL_GB + RAIZ )); then
    aviso "en $ALMACEN quedan ~${libre} GB y el volumen será de ${VOL_GB} GB: con LVM-thin solo ocupa lo que se usa, pero vigila que no se llene"
  fi
  ip_sola="${IP%/*}"
  if ping -c1 -W1 "$ip_sola" >/dev/null 2>&1; then fallo "La IP $ip_sola ya la usa otro equipo: elige otra en el panel."; fi
  ok "IP $ip_sola libre"
fi

# Red: el mismo puente y VLAN que el contenedor del panel (si no se han elegido)
conf_panel="$(grep -l "ip=${PANEL_IP}/" /etc/pve/lxc/*.conf 2>/dev/null | head -n1 || true)"
if [[ "$PUENTE" == auto ]]; then
  PUENTE="$( [[ -n "$conf_panel" ]] && grep -m1 '^net0:' "$conf_panel" | grep -o 'bridge=[^,]*' | cut -d= -f2 || true)"
  PUENTE="${PUENTE:-vmbr0}"
fi
if [[ "$VLAN" == auto ]]; then
  VLAN="$( [[ -n "$conf_panel" ]] && grep -m1 '^net0:' "$conf_panel" | grep -o 'tag=[^,]*' | cut -d= -f2 || true)"
fi
ok "red: puente $PUENTE${VLAN:+, VLAN $VLAN}, IP $IP, puerta de enlace $GW"

HIST_HOST=""
if [[ "$MODO" == mixto ]]; then
  [[ "$HDD_DIR" == /* && "$HDD_DIR" != *[[:space:],]* ]] || fallo "Carpeta del disco duro no válida: $HDD_DIR"
  mountpoint -q "$HDD_DIR" || fallo "$HDD_DIR no es un disco montado en el host (¿está conectado el disco?)."
  HIST_HOST="$HDD_DIR/ethereum"
  mkdir -p "$HIST_HOST"
  chown 1000:1000 "$HIST_HOST"
  hl="$(df -BG --output=avail "$HDD_DIR" | tail -n1 | tr -dc 0-9)"
  ok "historial en $HIST_HOST (${hl} GB libres)"
fi

# --- 2. Plantilla ------------------------------------------------------------------------------
paso "Plantilla Debian 13"
PLANTILLAS=local
if (( EXISTE )); then ok "no hace falta (el contenedor ya existe)"
else
  pveam update >/dev/null 2>&1 || aviso "no se pudo actualizar la lista de plantillas; uso la que haya"
  PLANTILLA="$(pveam available --section system 2>/dev/null | awk '{print $2}' | grep '^debian-13-standard_.*_amd64\.tar' | sort -V | tail -n1 || true)"
  [[ -n "$PLANTILLA" ]] || PLANTILLA="$(pveam list "$PLANTILLAS" | awk '{print $1}' | sed 's|.*/||' | grep '^debian-13-standard_.*_amd64\.tar' | sort -V | tail -n1 || true)"
  [[ -n "$PLANTILLA" ]] || fallo "No encuentro la plantilla debian-13-standard (pveam available --section system)."
  if pveam list "$PLANTILLAS" | grep -q "/$PLANTILLA"; then ok "$PLANTILLA ya descargada"
  else pveam download "$PLANTILLAS" "$PLANTILLA" >/dev/null; ok "$PLANTILLA descargada"; fi
fi

# --- 3. Contenedor -----------------------------------------------------------------------------
paso "Crear el contenedor"
if (( EXISTE )); then ok "contenedor $CTID ya creado"
else
  red="name=eth0,bridge=$PUENTE,ip=$IP,gw=$GW"
  [[ -n "$VLAN" ]] && red+=",tag=$VLAN"
  mps=(--mp0 "$ALMACEN:$VOL_GB,mp=/mnt/eth,backup=0")
  [[ -n "$HIST_HOST" ]] && mps+=(--mp1 "$HIST_HOST,mp=/mnt/eth-historial,backup=0")
  pct create "$CTID" "$PLANTILLAS:vztmpl/$PLANTILLA" \
    --hostname "$NOMBRE" --ostype debian --unprivileged 1 --features nesting=1 \
    --cores "$NUCLEOS" --memory "$RAM" --swap "$SWAP" --rootfs "$ALMACEN:$RAIZ" \
    --net0 "$red" --onboot 1 --timezone host "${mps[@]}" \
    --description "nodo-cripto-eth: Ethereum (Reth + Nimbus), creado desde el panel del nodo" >/dev/null
  if [[ -n "$HIST_HOST" ]]; then
    # El usuario eth (uid 1000) es el mismo dentro y fuera: así puede escribir en la carpeta del disco duro
    for f in /etc/subuid /etc/subgid; do grep -qx 'root:1000:1' "$f" 2>/dev/null || echo 'root:1000:1' >> "$f"; done
    cat >> "/etc/pve/lxc/$CTID.conf" <<'EOF'
lxc.idmap: u 0 100000 1000
lxc.idmap: g 0 100000 1000
lxc.idmap: u 1000 1000 1
lxc.idmap: g 1000 1000 1
lxc.idmap: u 1001 101001 64535
lxc.idmap: g 1001 101001 64535
EOF
  fi
  ok "contenedor $CTID «$NOMBRE»: $NUCLEOS núcleos, $RAM MB de RAM, volumen de $VOL_GB GB en $ALMACEN → /mnt/eth${HIST_HOST:+, $HIST_HOST → /mnt/eth-historial}"
fi
panel /eth/progreso "$(json paso "$PASO" total "$TOTAL" texto "Contenedor $CTID creado" estado en-curso ctid "$CTID")"

# --- 4. Arrancar -------------------------------------------------------------------------------
paso "Arrancar y comprobar la red"
pct status "$CTID" | grep -q running || pct start "$CTID"
for ((i = 0; i < 60; i++)); do dentro getent hosts deb.debian.org >/dev/null 2>&1 && break; sleep 2; done
dentro getent hosts deb.debian.org >/dev/null 2>&1 || fallo "El contenedor no tiene red ni DNS (revisa la IP, la puerta de enlace o la VLAN)."
ok "contenedor en marcha y con red"

# --- 5. Debian ---------------------------------------------------------------------------------
paso "Preparar Debian (paquetes, usuario eth, SSH)"
dentro bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get -y -qq full-upgrade >/dev/null && apt-get install -y -qq ca-certificates curl python3 openssh-server sudo >/dev/null'
# Si la red no tiene IPv6, que los programas prueben antes IPv4 (Nimbus solo prueba la primera dirección)
dentro bash -c 'grep -q "^precedence ::ffff:0:0/96" /etc/gai.conf 2>/dev/null || echo "precedence ::ffff:0:0/96  100" >> /etc/gai.conf'
dentro bash -c 'getent passwd eth >/dev/null || { groupadd -g 1000 eth && useradd -m -u 1000 -g 1000 -s /bin/bash eth; }; usermod -aG systemd-journal eth'
dentro bash -c 'install -d -o eth -g eth /mnt/eth; chown eth:eth /mnt/eth; [[ -d /mnt/eth-historial ]] && chown eth:eth /mnt/eth-historial || true'
dentro bash -c 'cat > /etc/ssh/sshd_config.d/nodo-eth.conf <<EOF
# nodo-cripto: solo entra el panel, con su clave (ver ~eth/.ssh/authorized_keys)
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers eth
EOF
systemctl enable -q ssh && systemctl restart ssh'
ok "paquetes instalados, usuario eth y SSH solo con clave"

# --- 6. Programas ------------------------------------------------------------------------------
paso "Descargar y comprobar Reth y Nimbus"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
archivo_programas > "$T/nodo-eth-programas"
pct push "$CTID" "$T/nodo-eth-programas" /usr/local/sbin/nodo-eth-programas --perms 0755
v="$(dentro cat /etc/ethereum/versiones 2>/dev/null || true)"
if grep -qx "reth=$RETH_VERSION" <<< "$v"; then ok "Reth $RETH_VERSION ya instalado"
else dentro /usr/local/sbin/nodo-eth-programas reth "$RETH_VERSION" "$RETH_SHA256"; ok "Reth $RETH_VERSION (SHA-256 correcto)"; fi
if grep -qx "nimbus=$NIMBUS_VERSION" <<< "$v"; then ok "Nimbus $NIMBUS_VERSION ya instalado"
else dentro /usr/local/sbin/nodo-eth-programas nimbus "$NIMBUS_VERSION" "$NIMBUS_ARCHIVO" "$NIMBUS_SHA256"; ok "Nimbus $NIMBUS_VERSION (SHA-256 correcto)"; fi

# --- 7. Servicios y acceso del panel -----------------------------------------------------------
paso "Configurar servicios y acceso del panel"
archivo_reth > "$T/reth.service"
archivo_nimbus > "$T/nimbus.service"
archivo_agente > "$T/nodo-eth-agente"
pct push "$CTID" "$T/reth.service" /etc/systemd/system/reth.service --perms 0644
pct push "$CTID" "$T/nimbus.service" /etc/systemd/system/nimbus.service --perms 0644
pct push "$CTID" "$T/nodo-eth-agente" /usr/local/bin/nodo-eth-agente --perms 0755
dentro bash -c 'install -d -m 750 -o root -g eth /etc/ethereum
[[ -s /etc/ethereum/jwt.hex ]] || python3 -I -c "import secrets; print(secrets.token_hex(32))" > /etc/ethereum/jwt.hex
chown root:eth /etc/ethereum/jwt.hex; chmod 640 /etc/ethereum/jwt.hex'
# De dónde puede actualizarse el agente del panel (nodo-eth-programas agente): solo de este repositorio de GitHub
if [[ "$REPO_GH" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then dentro bash -c "echo '$REPO_GH' > /etc/ethereum/repo; chmod 644 /etc/ethereum/repo"
else aviso "el repositorio de nodo-cripto no es de GitHub: el agente del panel no se podrá actualizar solo"; fi
if [[ "$MODO" == mixto ]]; then extra='RETH_EXTRA=--datadir.static-files /mnt/eth-historial/static_files'; else extra='RETH_EXTRA='; fi
dentro bash -c "printf '%s\n' '# Opciones de Reth de este LXC (las pone el panel del nodo)' '$extra' > /etc/ethereum/reth.env"
dentro bash -c 'cat > /etc/sudoers.d/nodo-eth.tmp <<EOF
# nodo-cripto: lo que el panel puede hacer como root, a través de nodo-eth-agente
eth ALL=(root) NOPASSWD: /usr/bin/systemctl --no-block start reth.service, /usr/bin/systemctl --no-block stop reth.service, /usr/bin/systemctl --no-block restart reth.service
eth ALL=(root) NOPASSWD: /usr/bin/systemctl --no-block start nimbus.service, /usr/bin/systemctl --no-block stop nimbus.service, /usr/bin/systemctl --no-block restart nimbus.service
eth ALL=(root) NOPASSWD: /usr/local/sbin/nodo-eth-programas
EOF
chmod 440 /etc/sudoers.d/nodo-eth.tmp && visudo -cqf /etc/sudoers.d/nodo-eth.tmp && mv -f /etc/sudoers.d/nodo-eth.tmp /etc/sudoers.d/nodo-eth'
printf 'restrict,command="/usr/local/bin/nodo-eth-agente",from="%s" %s\n' "$PANEL_IP" "$PUBKEY" > "$T/authorized_keys"
dentro install -d -m 700 -o eth -g eth /home/eth/.ssh
pct push "$CTID" "$T/authorized_keys" /home/eth/.ssh/authorized_keys --perms 0600
dentro chown eth:eth /home/eth/.ssh/authorized_keys
dentro systemctl daemon-reload
ok "servicios reth y nimbus; el panel ($PANEL_IP) entra solo con su clave y solo para nodo-eth-agente"

# --- 8. Checkpoint de Nimbus -------------------------------------------------------------------
paso "Punto de partida de la cadena de consenso (checkpoint)"
# El estado se descarga de CHECKPOINT1 y, ya con Nimbus en marcha (paso 9), su bloque final se compara con el
# de CHECKPOINT2. (La verificación con cliente ligero, --trusted-block-root, no vale: estos servidores no dan
# esos datos.) El cliente HTTP de Nimbus solo habla TLS 1.2 y solo prueba la primera dirección del servidor:
# sin IPv6 en la red fallaba, así que mientras dura se fija la IPv4 del servidor en /etc/hosts del LXC.
if dentro test -f /mnt/eth/nimbus/.checkpoint-ok; then ok "Nimbus ya parte de un checkpoint"
else
  dentro systemctl stop nimbus.service 2>/dev/null || true
  dentro rm -rf /mnt/eth/nimbus/db
  dentro install -d -m 700 -o eth -g eth /mnt/eth/nimbus
  cp_host="${CHECKPOINT1#https://}"; cp_host="${cp_host%%/*}"
  cp_ip="$(dentro getent ahostsv4 "$cp_host" | awk 'NR==1 {print $1}')"
  if [[ "$cp_ip" =~ ^[0-9.]+$ ]]; then
    dentro bash -c "sed -i '/# nodo-eth checkpoint\$/d' /etc/hosts; echo '$cp_ip $cp_host # nodo-eth checkpoint' >> /etc/hosts"
  fi
  cp_ok=0
  dentro runuser -u eth -- /usr/local/bin/nimbus_beacon_node trustedNodeSync --network=mainnet \
    --data-dir=/mnt/eth/nimbus --trusted-node-url="$CHECKPOINT1" --backfill=false && cp_ok=1
  dentro sed -i '/# nodo-eth checkpoint$/d' /etc/hosts
  (( cp_ok )) || fallo "Nimbus no pudo arrancar desde el checkpoint de ${CHECKPOINT1#https://} (mira el mensaje de arriba). Vuelve a ejecutar el mismo comando."
  dentro touch /mnt/eth/nimbus/.checkpoint-ok
  ok "Nimbus parte del checkpoint de ${CHECKPOINT1#https://}"
fi

# --- 9. Arrancar y avisar al panel -------------------------------------------------------------
paso "Arrancar Reth y Nimbus y avisar al panel"
dentro systemctl enable -q --now reth.service nimbus.service
sleep 3
dentro systemctl is-active --quiet reth.service || aviso "reth no está en marcha todavía: mira  pct exec $CTID -- journalctl -u reth -n 50"
# Comprobación del checkpoint: el bloque final de Nimbus tiene que ser el mismo que da otro servidor
info "comprobando el checkpoint con ${CHECKPOINT2#https://}…"
igual=""
for ((i = 0; i < 12; i++)); do
  sleep 20
  igual="$(dentro python3 -I - "$CHECKPOINT2" <<'PY' 2>/dev/null || true
import json, sys, urllib.request
def get(u):
    with urllib.request.urlopen(u, timeout=20) as r:
        return json.load(r)['data']
mio = get('http://127.0.0.1:5052/eth/v1/beacon/headers/finalized')
# La raíz del bloque de ese mismo slot en el otro servidor (no depende de que los dos vayan por la misma época)
otro = get(sys.argv[1].rstrip('/') + '/eth/v1/beacon/blocks/' + mio['header']['message']['slot'] + '/root')['root']
otro = otro if otro.startswith('0x') else '0x' + otro
print('si' if mio['root'] == otro else 'no')
PY
)"
  [[ "$igual" == si ]] && break
done
if [[ "$igual" == si ]]; then ok "el bloque final de Nimbus coincide con el de ${CHECKPOINT2#https://}"
else aviso "no he podido confirmar que el bloque final de Nimbus coincida con ${CHECKPOINT2#https://} (puede ir una época por detrás): compáralo en el panel o en beaconcha.in"; fi
hostkey="$(dentro cat /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $1" "$2}')"
versiones="$(dentro cat /etc/ethereum/versiones | tr '\n' ' ')"
resp="$(curl -fsS -m 30 -X POST -H 'Content-Type: application/json' \
  --data-binary "$(json ctid "$CTID" ip "${IP%/*}" hostkey "$hostkey" versiones "$versiones" modo "$MODO")" \
  "$PANEL_URL/eth/registro?t=$TOKEN" 2>&1)" || fallo "El panel no ha aceptado el registro: $resp"
ok "el panel ya conoce el LXC $CTID (${IP%/*}) y su clave SSH"

cat <<EOF

${C_OK}Listo.${C_0} Ethereum se administra desde el panel: Admin → Cadenas → Ethereum.

  Contenedor: $CTID «$NOMBRE», IP ${IP%/*}
  Cadena:     /mnt/eth (volumen de $VOL_GB GB en $ALMACEN)${HIST_HOST:+
  Historial:  $HIST_HOST (en el host) → /mnt/eth-historial}
  RPC para carteras de tu red: http://${IP%/*}:8545

  La primera sincronización de Reth tarda de uno a varios días. Nimbus se pone al día en minutos.
  Puedes borrar este script: $0

EOF
