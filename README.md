# nodo-cripto

Instala en **Debian 13** un nodo propio de **Bitcoin** y **Monero** que sale a internet **solo por Tor e I2P**, con exploradores de bloques y un panel de estado. Todo funciona como **servicios de usuario de systemd**, sin root, y arranca solo al encender la máquina.

| Componente | Para qué |
|---|---|
| **Bitcoin Core** (`bitcoind`) | Nodo completo de Bitcoin, solo por Tor y con envío privado de transacciones |
| **electrs** | Servidor Electrum para Electrum, Sparrow, Trezor Suite… (50001 sin cifrar, 50002 con SSL) |
| **mempool** | Explorador de bloques de Bitcoin (`http://<IP>/btc/`) |
| **Monero** (`monerod`) | Nodo Monero: P2P por Tor (o por internet, si lo eliges), transacciones y entradas solo por Tor e I2P |
| **Otterscan** | [Otterscan](https://github.com/otterscan/otterscan), explorador de Ethereum sobre tu Reth (`http://<IP>:5100`), si tienes el LXC de Ethereum |
| **Explorador de Monero** | [onion-monero-blockchain-explorer](https://github.com/moneroexamples/onion-monero-blockchain-explorer), un "mempool de Monero" (`http://<IP>/xmr/`, y HTTPS en el 8081) |
| **Proxy RPC de Monero** | RPC completo de Monero en la red local (18081 / 18089): sin contraseña desde las redes que elijas y con contraseña desde el resto |
| **Tor** e **I2P** (`i2pd`) | Instancias propias del usuario, con direcciones `.onion` para electrs, mempool, Monero y el explorador |
| **Panel de estado** | `http://<IP>:8090`: estado de todo, nodos conectados, precios, logs, cómo conectar las carteras y administración |

Las descargas se comprueban antes de instalarlas:
- **Bitcoin Core:** SHA-256, y además al menos 3 firmas de sus constructores (claves de `bitcoin-core/guix.sigs`).
- **Monero:** `hashes.txt`, firmado por binaryFate (se comprueba la huella de su clave).
- **i2pd:** SHA-256 fijo en `nodo.conf`.
- **electrs, mempool y el explorador:** se compilan desde el código fuente, en la versión (etiqueta de git) indicada.

**Las contraseñas no están en el repositorio:** se generan en cada instalación (`~/.nodo-secretos`, `~/.monero-rpc-login`).

---

## Requisitos

- **Debian 13 (trixie)**, recién instalado, con un **usuario normal que pueda usar `sudo`**. Puede ser una VM o un contenedor LXC de Proxmox (ver [Proxmox: contenedor LXC](#proxmox-contenedor-lxc)).
- **RAM:** 12 GB o más. 16 GB van holgados.
- **CPU:** 4 núcleos o más. Compilar todo tarda de 1 a 3 horas.
- **Disco para las cadenas:** unos **1,1 TB** hoy, que van creciendo. Pon **2 TB** o más.
  - Bitcoin: unos 850 GB de bloques, más 40 GB de chainstate e índices.
  - electrs: unos 60 GB.
  - Monero podado: unos 110 GB (unos 250 GB sin podar).
- **Disco del sistema:** 64 GB o más. El código y lo compilado ocupan unos 25 GB.
- Si la red tiene **AdGuard / Pi-hole**, no deben bloquear los dominios de descarga. El script los comprueba al empezar y te dice cuáles fallan.

### SSD o HDD
Lo ideal es que todo esté en **SSD**. Si el disco grande es un **HDD** (por ejemplo USB):
- Pon en él solo los bloques de Bitcoin, con `BITCOIN_BLOCKSDIR` en `nodo.conf`.
- Deja chainstate, electrs y Monero en un SSD (`DATA_DIR`, o un SSD distinto para cada uno con `BITCOIN_DIR`, `ELECTRS_DIR` y `MONERO_DIR`).

Con el chainstate de Bitcoin o la base de Monero en un HDD, la primera sincronización puede tardar **semanas** en vez de días.

---

## Preparar el disco de las cadenas

**En Proxmox**, pasa el disco a la VM por su id. Así sigue siendo el mismo disco aunque cambie el orden de los USB:
```bash
ls -l /dev/disk/by-id/ | grep -v part
```
```bash
qm set <VMID> -scsi1 /dev/disk/by-id/<id-del-disco>,backup=0
```
`backup=0` hace que las copias de seguridad de Proxmox no intenten copiar las cadenas.

**En la VM**, dale formato y móntalo. Esto **borra el disco**: comprueba antes con `lsblk` que `/dev/sdb` es el correcto.
```bash
lsblk -o NAME,SIZE,MODEL,SERIAL
```
```bash
sudo mkfs.ext4 -L blockchain /dev/sdb
```
```bash
sudo mkdir -p /mnt/Blockchain
```
```bash
echo 'LABEL=blockchain /mnt/Blockchain ext4 defaults,noatime,nofail 0 2' | sudo tee -a /etc/fstab
```
```bash
sudo systemctl daemon-reload && sudo mount /mnt/Blockchain && sudo chown "$USER": /mnt/Blockchain
```

---

## Instalación

```bash
sudo apt install -y git
```
```bash
git clone https://github.com/<tu-usuario>/nodo-cripto.git ~/nodo-cripto && cd ~/nodo-cripto
```
```bash
./install.sh
```

La primera vez (sin `nodo.conf`), antes de instalar ni arrancar nada, abre un **asistente web de configuración**. En la terminal sale una dirección como `http://192.168.1.50:8099/?c=…`: ábrela en el navegador de un ordenador de tu red. El código solo vale para esa sesión. En el asistente eliges:

1. **Los discos de las cadenas**: todo en un disco (`DATA_DIR`) o **cada cadena en el suyo** (Bitcoin, electrs y Monero por separado: `BITCOIN_DIR`, `ELECTRS_DIR`, `MONERO_DIR`). Vale cualquier carpeta: un SSD externo, varios, el disco del sistema de la VM… Además:
   - **Discos formateados sin montar**: se marcan y se montan al instalar (van a `/etc/fstab`; no se formatean).
   - **Discos vacíos** (sin particiones ni formato, p. ej. uno nuevo añadido en Proxmox): se marcan para **formatearlos en ext4** y montarlos. Pide confirmación, y al instalar se vuelve a comprobar que siguen vacíos.
   - De cada carpeta dice si **ya tiene la cadena sincronizada** y, si es así, **se aprovecha**: el nodo sigue desde donde estaba. Encuentra la cadena tanto en `carpeta/Bitcoin`, `carpeta/Monero`, `carpeta/electrs-db` como directamente en la carpeta. También ajusta lo que tiene que coincidir (poda de Monero, txindex, carpeta de bloques) y avisa si una cadena no cabe en su disco.
2. **Dónde van los bloques de Bitcoin**: en el mismo disco, en otra carpeta o en un **NAS** (NFS o SMB). Ver [NAS](#nas-para-los-bloques-de-bitcoin).
3. La red (nombre del nodo, redes sin contraseña), qué instalar, las opciones de Bitcoin y Monero y la contraseña de la página de admin.

Si el disco viene de otro nodo, puedes pedir **direcciones nuevas**: se borran la clave .onion de Bitcoin y la lista de pares de Monero del nodo anterior, y este nodo tendrá direcciones .onion propias, sin relación con las de antes.

Antes de abrir el asistente pide **una vez** la contraseña de `sudo` en la terminal, para que la instalación no se pare a pedirla. Al pulsar **Guardar e instalar** escribe `nodo.conf` y empieza la instalación: la misma página pasa a enseñarla en vivo, con una **barra de progreso**, los pasos (hechos, en curso, desactivados) y la **salida de la terminal**. Al acabar dice si ha ido bien (con los enlaces al panel y a los exploradores) o en qué paso se ha parado. La instalación corre en la terminal: no la cierres (o usa `tmux`); la página sigue abierta 15 minutos después de terminar. Las siguientes veces (`./install.sh` tras un error, para actualizar o con pasos sueltos) también sale una dirección: la página va directa al progreso, sin formulario (`NODO_WEB=0 ./install.sh` para instalar solo en la terminal). Para volver a abrir el asistente más tarde: `./install.sh configurar` (luego `./install.sh` para aplicar). Si prefieres no usar el navegador: `cp nodo.conf.example nodo.conf`, edítalo y ejecuta `./install.sh`.

Se ejecuta **con tu usuario, no como root**, desde una sesión SSH o desde la consola. Pide la contraseña de `sudo` al principio, para los paquetes y la base de datos.

Puedes **repetirlo** cuando quieras:
- Lo que ya está hecho se salta.
- Si una configuración cambia, se guarda antes una copia `.bak-FECHA` y se reinicia solo ese servicio.

También se puede ejecutar un paso suelto:
```bash
./install.sh --lista
```
```bash
./install.sh panel
```

Pasos, en orden: `sistema ssl tor i2p bitcoin electrs mempool monero rpcproxy explorador panel resumen`.

### Cuánto tarda

| Qué | Tiempo aproximado |
|---|---|
| Instalar y compilar todo | 1–3 h (Monero y la web de mempool son lo más lento) |
| Sincronizar Bitcoin solo por Tor | **varios días** (más rápido con `BITCOIN_TOR_ONLY=0` mientras sincroniza) |
| Indexar electrs (después de Bitcoin) | 6–24 h |
| Sincronizar Monero | 1–3 días (más rápido con `XMR_SYNC=internet`) |

Mientras sincronizan, los exploradores y las carteras no van a funcionar del todo: es normal. Para ver cómo va:
```bash
./estado.sh
```

Para ir más rápido la primera vez, puedes poner `BITCOIN_TOR_ONLY=0` y `BITCOIN_DBCACHE=4096` en `nodo.conf`. Cuando Bitcoin esté al día, vuelve a `BITCOIN_TOR_ONLY=1` y `BITCOIN_DBCACHE=2048` y ejecuta `./install.sh bitcoin`.

Con Monero pasa igual: `XMR_SYNC=internet` sincroniza la cadena directo por internet (tu proveedor y los nodos ven tu IP y que usas Monero), y `XMR_SYNC=tor` lo vuelve a pasar todo por Tor; se aplica con `./install.sh monero`. En los dos casos monerod no escucha en tu red y tus transacciones salen solo por Tor y/o I2P (`XMR_TX`).

### NAS para los bloques de Bitcoin

En un NAS solo van los **bloques** de Bitcoin (~850 GB, `BITCOIN_BLOCKSDIR`). Las bases de datos (chainstate e índices de Bitcoin, electrs y Monero) se quedan siempre en el disco local: sobre NFS o SMB pueden **corromperse** o ir muy lentas.

- **NFS:** pon la IP del NAS y la carpeta exportada (p. ej. `/volume1/bitcoin`). El NAS tiene que dejar escribir al uid de tu usuario (normalmente 1000).
- **SMB/CIFS:** pon la IP del NAS, el recurso compartido, el usuario y la contraseña. La contraseña se guarda en `~/.nodo-secretos` y en `/etc/nodo-cripto/nas-smb.cred` (solo root).

`install.sh` instala `nfs-common` o `cifs-utils`, añade el montaje a `/etc/fstab` (con `nofail`, para que el nodo arranque aunque el NAS no esté) y comprueba que puede escribir. Si el NAS no está montado, bitcoind espera hasta que lo esté.

### Proxmox: espacio para las cadenas en una VM

- **Disco nuevo solo para las cadenas (recomendado):** en Proxmox, VM → *Hardware* → *Añadir* → *Disco duro*, del tamaño que quieras (o `qm set <VMID> -scsi1 local-lvm:1500,backup=0`). En el asistente aparece como **disco vacío**: márcalo para formatearlo y montarlo.
- **Un SSD/HDD físico:** pásalo a la VM por su id (ver [Preparar el disco](#preparar-el-disco-de-las-cadenas)); si ya tiene formato, el asistente lo monta; si está vacío, lo formatea.
- **El disco del sistema de la VM:** también vale (elige `/` o una carpeta como `/home/nodo/cadenas`). Si se queda corto, amplíalo en Proxmox (*Hardware* → disco → *Disk Action* → *Resize*) y luego la partición dentro de la VM (`growpart` + `resize2fs`).

### Bitcoin Knots

Con `INSTALL_KNOTS=1` (o desde **Admin → Cadenas → Nodos**) el nodo tiene también **Bitcoin Knots**, a la vez que Bitcoin Core, con su propia cadena.

- **Ojo, es otra cadena**: las versiones de Knots desde la 29.4 (la que se instala es la 29.5.1) siguen la cadena **BLAKE2b (BIP110)**, que se separó de Bitcoin en el bloque 961.631 (desde el 961.640 su prueba de trabajo es BLAKE2b). No es la misma cadena que la de tu Core: Knots no puede sincronizar desde él (solo pide cabeceras a nodos que anuncian BLAKE2b) y la descarga de otros nodos de esa cadena.
- **Red** (`KNOTS_SYNC`): `tor` (los otros nodos no ven tu IP) o `internet` (más rápido, pero ven tu IP). `local` (solo desde tu Core) solo sirve con una versión de Knots que siga la misma cadena que Core.
- **Explorador opcional** (`KNOTS_EXPLORADOR=1`, o la casilla «Explorador y electrs» en **Cadenas → Nodos → Knots**): la cadena BLAKE2b tiene cabeceras de 164 bytes que el electrs y el mempool de Core no entienden, así que para Knots se compilan versiones que sí, fijadas por commit: el electrs de mempool de [retropex/electrs](https://github.com/retropex/electrs) (Electrum en 50011 / 50012 SSL; lee los bloques por RPC, en modo ligero) y el fork de mempool de [Horizon-btc/mempool](https://github.com/Horizon-btc/mempool) (el de mempool.guide) en `http://<IP>/knots/`. La primera compilación tarda; el índice ocupa unos cientos de GB en `KNOTS_ELECTRS_DIR`.
- **Política del mempool**: en el mismo formulario, `datacarrier`, `datacarriersize`, `rejectparasites`, `permitbaremultisig` y `maxmempool` (`KNOTS_DATACARRIER`… en `nodo.conf`; vacío = lo de Knots). Solo cambia lo que acepta y reenvía tu nodo.
- **Disco**: ~850 GB. Por defecto `/mnt/knots/Bitcoin` (`KNOTS_DIR`); en el panel se elige la carpeta. En Proxmox hay que pasar el disco al contenedor (`pct set ID -mpN /ruta/en/el/host,mp=/mnt/disco`). Si la cadena está en un disco duro, sincroniza muy despacio: en **Cadenas → Carpetas → «Bases de datos a un disco rápido»** se llevan a un SSD o NVMe solo el chainstate y los índices (unas decenas de GB) y los bloques se quedan en el disco duro (`KNOTS_BLOCKSDIR`). Lo mismo vale para Bitcoin Core (`BITCOIN_BLOCKSDIR`).
- **Descarga verificada**: binarios de bitcoinknots.org, con su `SHA256SUMS` firmado por varios constructores (claves de `github.com/bitcoinknots/guix.sigs`); se exigen `KNOTS_MIN_SIGS` firmas válidas (3).

### Ethereum (en su propio LXC de Proxmox)

Un nodo completo de Ethereum (**Reth** + **Nimbus**) en un contenedor LXC aparte, que crea y administra el panel: **Admin → Cadenas → Blockchain Ethereum**.

1. En el panel eliges dónde va la cadena, la IP del contenedor, la RAM y los núcleos, y pulsas **Preparar la instalación**.
   - **Todo en el NVMe**: un volumen nuevo (~2 TB recomendados; Reth en modo completo ocupa más de 1 TB).
   - **Mixto**: el estado en el NVMe (~800 GB) y el historial de bloques y transacciones en un disco duro del host (`--datadir.static-files`). Ethereum entero en un disco duro no funciona: no llega a ponerse al día.
2. El panel da un comando para la consola del **host** de Proxmox (como root). Descarga el script del panel, comprueba su SHA-256 y lo ejecuta. El script está en `ethereum/crear-lxc-eth.sh`; el panel le pone tus datos, su clave SSH pública y una contraseña de un solo uso (caduca a las 3 h y deja de valer al terminar).
3. El script crea el LXC (Debian 13, sin privilegios), descarga Reth y Nimbus de sus releases oficiales y comprueba su SHA-256 (fijado en `ethereum/versiones.env`, comprobado con la firma PGP de Reth y el SHA-512 de Nimbus). Nimbus arranca desde un checkpoint: pide el último bloque final a dos servidores públicos distintos, tienen que coincidir y Nimbus lo verifica con su cliente ligero. El panel enseña el avance paso a paso; si algo falla, se arregla y se vuelve a ejecutar el mismo comando.
4. Al terminar, el panel entra en el LXC por SSH (`eth@IP`, con su clave y la del LXC fijada) **solo** para las órdenes de `nodo-eth-agente`: estado, arrancar/parar/reiniciar Reth y Nimbus, logs y actualizar a las versiones del repositorio. No tiene una shell en el LXC. El LXC no acepta contraseñas por SSH.

Desde entonces Ethereum sale en la página de estado, en Admin → Servicios (y en «Parar todos los nodos»), en Logs y en su página de Admin. En su página de Admin también se puede **reiniciar el LXC de forma segura** (p. ej. tras cambiar los DNS): para Nimbus y luego Reth, esperando a que guarden lo que tienen en memoria, y reinicia el contenedor; vuelven a arrancar solos. El RPC para carteras de la red local es `http://<IP del LXC>:8545` (`eth`, `net`, `web3` y `ots`). En la tarjeta **Nodos conectados** de la página de estado salen sus pares, los de Reth (ejecución) y los de Nimbus (consenso): los de Reth los lee el agente por el socket IPC de Reth (`/mnt/eth/reth/reth.ipc`, solo para el usuario `eth`), que el panel activa en `reth.service` (reinicia Reth una vez). Ethereum **no va por Tor** (Reth y Nimbus usan la red directamente) y el horario de conexión no lo corta. RAM: Reth + Nimbus usan unos 10–12 GB.

**Explorador de Ethereum**: [Otterscan](https://github.com/otterscan/otterscan) en `http(s)://<IP>:5100`, con su tarjeta en la página de inicio de los exploradores. Se compila en el nodo (`INSTALL_OTTERSCAN`, versión y commit fijados en `nodo.conf`) y lee de tu Reth por la API `ots`, que el panel activa solo en el LXC (pone al día `reth.service` desde el repositorio y reinicia Reth una vez). El navegador solo habla con el nodo: un `/rpc` que deja pasar consultas de lectura (nunca enviar ni firmar transacciones) y una política CSP que bloquea cualquier web de fuera (sin Sourcify, Kleros ni IPFS). Limitaciones de Reth en modo `--full`: la lista de transacciones de una dirección no está disponible (`ots_searchTransactions*` no lo implementa Reth) y el detalle interno de transacciones antiguas puede fallar porque su estado ya está podado; bloques, transacciones, saldos y contratos sí funcionan.

### Proxmox: contenedor LXC

`proxmox/crear-lxc.sh` crea, en el host de Proxmox, un contenedor Debian 13 sin privilegios listo para `./install.sh`:

```bash
./proxmox/crear-lxc.sh --datos /mnt/nodo-datos --ip 192.168.30.12/24 --gw 192.168.30.1 --repo https://github.com/<tu-usuario>/nodo-cripto.git
```

- `--datos`: carpeta **del host** donde está montado el disco de las cadenas. Dentro queda en `/mnt/Blockchain`.
- `--disco RUTA[:DENTRO]` (se puede repetir): más discos del host, p. ej. un SSD para Monero (`--disco /mnt/ssd2:/mnt/ssd-monero`).
- `--volumen ALMACÉN:GB[:DENTRO]` (se puede repetir): volúmenes **nuevos** que crea Proxmox, p. ej. `--volumen local-lvm:1000:/mnt/cadenas`.
- `--raiz GB`: tamaño del disco del sistema del contenedor (64). Sin `--datos`, `--disco` ni `--volumen`, las cadenas van ahí: ponle ~1500.
- En el asistente de `./install.sh` eliges luego qué cadena va en cada una de esas carpetas.
- `--bloques` (opcional): carpeta del host para los bloques (otro disco, o un NAS montado **en el host**). Dentro queda en `/mnt/bloques-bitcoin`; en el asistente elige «Otra carpeta». Dentro de un LXC sin privilegios no se puede montar un NAS.
- El uid de tu usuario (1000) es el **mismo dentro y fuera** del contenedor (`lxc.idmap`): los archivos del disco valen igual aquí, en una VM o en otro PC. Si el disco trae cadenas de otro uid, `--chown` les cambia el dueño.
- `--simular` enseña lo que haría sin tocar nada. `--ayuda` lista el resto de opciones (RAM, núcleos, almacenamiento, VLAN, MAC…).

### Mover el nodo a otra máquina

1. En el nodo viejo, para los servicios (`systemctl --user stop mempool-backend electrs bitcoind monerod`) y apágalo.
2. Conecta el disco de las cadenas a la máquina nueva. En Proxmox con LXC: móntalo en el host y crea el contenedor con `crear-lxc.sh --datos …`. En una VM: pásale el disco (ver arriba).
3. Clona el repo y ejecuta `./install.sh`. En el asistente elige ese disco: detecta las cadenas y las aprovecha. Marca **direcciones nuevas** si no quieres que el nodo nuevo use las direcciones .onion del viejo.

Las contraseñas (RPC, Monero, admin), el certificado y las direcciones .onion de Monero y de los exploradores se crean nuevas. Actualiza las carteras con los datos nuevos que da el resumen.

---

## Cómo conectarse

Al terminar, `./install.sh` muestra un resumen con todas las direcciones. Siempre puedes volver a verlo con `./install.sh resumen`.

`<IP>` es la IP del nodo en tu red (`LAN_IP`); si su nombre (`NODE_NAME`) está en tu DNS, también vale el nombre.

| Uso | Dirección |
|---|---|
| Panel de estado | `http://<IP>:8090` (`PANEL_PORT`, solo desde la red local) |
| Exploradores | `http://<IP>`: página de inicio para elegir explorador |
| Explorador de Bitcoin | `http://<IP>/btc/` |
| Explorador de Bitcoin Knots | `http://<IP>/knots/` (si `KNOTS_EXPLORADOR=1`) |
| Explorador de Monero | `http://<IP>/xmr/` (o `https://<IP>:8081`) |
| Explorador de Ethereum | `http://<IP>:5100` o `https://<IP>:5100` (Otterscan, si el LXC de Ethereum está instalado) |
| Electrum / Sparrow / Trezor Suite | `<IP>:50002:s` (SSL) o `<IP>:50001:t`; con Knots, `<IP>:50012:s` o `<IP>:50011:t` |
| Carteras Monero | `<IP>:18089` (o `:18081`) |
| Atomic swaps (eigenwallet, asb) | Electrum `tcp://<IP>:50001` y nodo Monero `http://<IP>:18089` |
| Desde fuera de casa | las direcciones `.onion` del resumen y del panel |
| Multicartera (otro LXC) | `http://<IP>:8090/api/nodos.json`, solo desde `CARTERA_IPS` (ver abajo) |
| Precios en JSON | `http://<IP>:8090/api/prices.json` (todas las fuentes), `http://<IP>:8090/api/prices/history?source=kraken&pair=btc_eur&range=7d` (historial guardado) y `/api/prices/extremes?range=7d`, con los campos en inglés. Guía para usarla desde otras apps: [apps/panel/PRICES-API.md](apps/panel/PRICES-API.md) |

### nodos.json (para la multicartera)

El panel publica en `http://<IP>:8090/api/nodos.json` dónde está cada nodo, para que una app aparte (la multicartera, en su propio LXC) se configure sola: IP y puertos de electrs (Core y Knots), la API de mempool, el RPC de Monero (18089/18081) y el de Ethereum (`<IP del LXC>:8545`), si cada nodo está activo y sincronizado, y la huella SHA-256 del certificado autofirmado para fijarla. También lleva, en `explorador` de cada moneda, las plantillas de enlace a los exploradores del nodo (`tx`, `direccion` y `bloque`, con `{txid}`, `{direccion}` y `{bloque}`; por `https` y por `http`), para abrir una transacción desde la cartera; Monero no tiene página de direcciones. **No lleva contraseñas**: para Monero dice si a esa IP le pedirá contraseña (`requiere_password`, según `ALLOW_IPS`).

Solo lo sirve a las IPs o redes de `CARTERA_IPS` en `nodo.conf` (por defecto, toda la red `192.168.0.0/16`; se puede limitar a la IP del LXC de la cartera) y a 127.0.0.1; al resto le contesta 403. Tras cambiarlo, `./install.sh panel`. El panel deja además una copia en `~/.config/nodo-cripto/nodos.json`, que se reescribe cuando algo cambia.

### Página de admin del panel

En `http://<IP>:8090/admin`, con un menú arriba (y el idioma, español o inglés, como el resto del panel):

- **Servicios**: arrancar, parar y reiniciar cada servicio (con iconos), parar y arrancar todos los nodos a la vez, y un interruptor para apagar o encender todo excepto el panel (también Tor, I2P, las webs con SSL y el RPC de Monero).
- **Red**, con una página por cadena: **General** (cortar o conectar la red al momento, activar o desactivar Tor e I2P), **Bitcoin Core** (solo por Tor o por internet, entrantes, envío privado, conexiones y límite de subida), **Bitcoin Knots** (por internet o por Tor), **Monero** (por dónde sincroniza y salen tus transacciones, pares y límites), **Ethereum** (sus pares y puertos; va siempre por internet). **Test de conexión**, como ipleak.net: la IP con la que el nodo sale a internet (país y proveedor), la de salida por Tor y los servidores DNS que de verdad resuelven sus consultas (test de fugas de bash.ws); si la IP es de un nodo de salida de **Nym** (NymVPN) lo dice, con los datos de ese nodo según la API pública de Nym. Esos servicios ven la IP del nodo (`nodo-red-test`).
- **Precios**: qué **pares** se piden (BTC, XMR, ETH y XBT contra EUR, USD y BTC; `PRECIOS_PARES`, solo se piden los activos, para gastar menos datos), por dónde se piden (Tor, internet directo o no pedirlos; `PRECIOS_RED`) y la lista de **fuentes**: CoinGecko, Kraken, Bitstamp, Coinbase, mempool.space, NonKYC, Wagyu, ChangeNOW y xbt.live (NonKYC y xbt.live dan también XBT, la moneda de la cadena de Knots; Wagyu y ChangeNOW no son exchanges sino swaps: dan la cotización de cambio, con su comisión, en los dos sentidos —1 XMR a BTC y 1 BTC a XMR—, que se guardan por separado, no cuentan para el precio principal y se ven en la pestaña Swaps de la página Precios). Se activan o desactivan y se ordenan por prioridad (`PRECIOS_FUENTES`), y cada cuántos minutos se piden (`PRECIOS_MINUTOS`, 5 por defecto; cada fuente puede tener los suyos en la tabla de fuentes, `PRECIOS_MINUTOS_FUENTE`): el precio de cada par sale de la primera fuente activa que lo tenga; CoinGecko es la única con gráficas y variaciones. Se aplica al momento, sin reiniciar. Todos los precios de todas las fuentes salen en JSON en `http://<IP>:8090/api/prices.json` (el principal de cada par en `precios`, con el más alto y el más bajo entre los exchanges; los swaps en `swaps`, con los dos sentidos; y en `fuentes` lo que ha dado cada una, con su hora y su error si lo hay; `esquema` sube solo si cambia o desaparece algún campo). Cada precio que se recoge se guarda en el **historial de precios** (`PRECIOS_DIR`, por defecto `DATA_DIR/precios`; un CSV por fuente, par y mes), que se ve en la página Precios (por exchange o por par, con gráficas de 24 h a todo) y se mueve de disco en Cadenas → Carpetas.
- **Horario**: conectar solo en una franja (p. ej. de 01:00 a 07:00, los días que elijas). Fuera de la franja la red se corta como con «Cortar ahora». Lo aplica cada minuto el servicio `nodo-horario`.
- **Cadenas → Nodos**: activar o desactivar **Bitcoin Knots** y **Monero** y elegir su carpeta: Knots (carpeta, primera sincronización desde tu Core o por Tor, caché) y Monero (carpeta, cadena podada o completa, explorador y RPC para carteras). Avisa del espacio libre del disco y no deja convertir una cadena podada en completa en la misma carpeta. Al desactivar se paran y se quitan sus servicios; la cadena se queda en su carpeta. La base de datos del explorador de Knots la crea el ayudante `nodo-root` (si lo instalaste antes de esta versión, ejecuta una vez `./install.sh sistema`). Ethereum tiene su propia pestaña.
- **Cadenas → Carpetas**: tamaño de cada cadena y espacio libre en cada disco, con su barra de uso (también, solo para verlas, las de Reth y Nimbus en el LXC de Ethereum). Al pulsar una tarjeta se abre una ventana para esa carpeta, con el disco de destino a elegir de una lista: **mover** una cadena (también la de Bitcoin Knots, su electrs y los bloques que van aparte) a otro disco (el nodo pasa a usarla), **copiarla** (p. ej. para otro nodo), **usar otra carpeta** que ya tenga la cadena o, en Bitcoin Core y Knots, llevar **las bases de datos a un disco rápido** (SSD/NVMe) dejando los bloques donde están. La copia va con rsync en dos pasadas, así los servicios solo se paran un rato al final (`nodo-cadena`).
- **Copias de seguridad**: de la configuración y las claves (no de las cadenas) a una carpeta o a un NAS por NFS o SMB, cada día, cada semana o a mano, cifradas con gpg (ver abajo).
- **Actualizaciones**: comprueba cada día (`nodo-actualizar.timer`) si hay cambios en el repositorio de nodo-cripto y los enseña; con «Actualizar ahora» los trae (solo avance rápido, nunca mezcla) y los aplica con `install.sh` (todos los pasos menos `sistema`). No toca `nodo.conf`. Las versiones de los programas solo cambian si el repositorio las cambia.
- **Ajustes**: caché de Bitcoin Core, redes que entran sin contraseña al RPC de Monero (o cambiar esa contraseña) y nombre del nodo (`NODE_NAME`, vuelve a emitir el certificado).
- **Contraseñas**: la de la propia página.

Los ajustes se guardan en `nodo.conf` (las contraseñas, en `~/.nodo-secretos`) y se aplican con `install.sh` en segundo plano; la página muestra cómo va en «Última tarea».

Para montar el NAS de las copias y crear carpetas nuevas en discos de root, el panel usa un ayudante, `/usr/local/sbin/nodo-root`, que `install.sh` instala como root con una regla de sudoers solo para él (`/etc/sudoers.d/nodo-cripto`). Solo hace eso, con los argumentos validados; el panel no tiene más permisos de root.

Antes hay que ponerle una contraseña (de 12 caracteres o más) desde una terminal en el nodo. Solo se guarda su hash, en `~/.nodo-admin`:
```bash
./install.sh admin
```
La sesión caduca a los 30 minutos sin usarla (y como mucho a las 8 horas); se mantiene aunque el panel se reinicie (se guarda solo un hash del token en `~/.cache/nodo-cripto/sesiones-admin.json`). Tras 5 contraseñas mal seguidas, la entrada se bloquea 15 minutos. Como el resto del panel, solo contesta a IPs de la red local y no tiene servicio onion.

El panel va por **HTTP** sin cifrar (así el navegador puede guardar la contraseña sin avisos de certificado). Dentro de tu red, alguien que pueda espiar el tráfico (p. ej. en una wifi compartida) podría ver la contraseña de admin: úsalo en una red de confianza.

El certificado SSL de electrs (50002) y del explorador de Monero (8081) es **autofirmado**: la primera vez las carteras y el navegador avisan. Comprueba que la huella SHA-256 coincide con la del resumen o la del panel.

### Puertos abiertos en la red local

| Puerto | Qué |
|---|---|
| 80 | Web de los exploradores: inicio, `/btc/` (mempool) y `/xmr/` (Monero). El enlace al panel solo aparece desde la red local |
| 443, 8443 | Lo mismo por HTTPS |
| 8090 | Panel (`PANEL_PORT`), HTTP, solo IPs de la red local |
| 8081 | Explorador de Monero (HTTPS, directo) |
| 5100 | Explorador de Ethereum (Otterscan), HTTP y HTTPS, solo IPs de la red local |
| 50001, 50002 | electrs (sin cifrar / SSL) |
| 50011, 50012 | electrs de Bitcoin Knots (sin cifrar / SSL), si `KNOTS_EXPLORADOR=1` |
| 18081, 18089 | RPC de Monero (proxy con contraseña fuera de `ALLOW_IPS`) |
| 8545 (LXC de Ethereum) | RPC de Ethereum para carteras, si está instalado. Reth y Nimbus usan además 30303 y 9000 hacia internet |
| 8099 | Asistente de configuración y progreso de la instalación: solo mientras `install.sh` está en marcha (y 15 min después), con código de un solo uso |

Todo lo demás (RPC de Bitcoin, P2P, Tor, I2P, base de datos) escucha solo en `127.0.0.1`. **No abras ningún puerto a internet en el router**: desde fuera se entra por Tor.

---

### Copias de seguridad

Se configuran en el panel (Admin → Copias de seguridad) o en `nodo.conf` (`BACKUP_*`). Cada copia es un `nodo-backup-MÁQUINA-FECHA.tar.gz.gpg` con `nodo.conf`, `~/.nodo-secretos`, `~/.monero-rpc-login`, el hash de admin, las claves de las `.onion` (`~/.tor-nodo/hs-*`), las de I2P (`~/.i2pd/*.dat`), las de Bitcoin (`onion_v3_private_key`, `i2p_private_key`) y el certificado. Se guardan las últimas `BACKUP_GUARDAR` y se borran las más antiguas.

- **Carpeta**: cualquier carpeta del nodo. En un **contenedor LXC** no se puede montar un NAS dentro: móntalo en el host Proxmox (Datacenter → Storage, o `/etc/fstab`) y pásalo al contenedor, p. ej. `pct set 100 -mp1 /mnt/pve/nas,mp=/mnt/backups`, y elige esa carpeta.
- **NAS (NFS o SMB)**: el nodo lo monta solo mientras copia, en `/mnt/nodo-backup`, y deja las copias en la subcarpeta `nodo-cripto-MÁQUINA`.

Con cifrado, la frase va en `~/.nodo-secretos` (`BACKUP_PASS`): **guárdala también fuera del nodo**, sin ella no se puede abrir la copia. Para restaurar en un nodo nuevo, instálalo, para los servicios y:
```bash
nodo-backup restaurar /ruta/nodo-backup-….tar.gz.gpg
./install.sh
```

### Avisos por SimpleX

En Admin → Avisos, «Activar los avisos» instala [simplex-chat](https://github.com/simplex-chat/simplex-chat) (el programa oficial de SimpleX para terminal; binario de GitHub comprobado con `SIMPLEX_SHA256`) como bot del nodo. Solo escucha en `127.0.0.1:5225` y el panel le habla por ahí. Se conecta a los servidores de SimpleX por Tor si Tor está activado (`SIMPLEX_RED`).

- **Invitar**: crea un enlace de un solo uso (y su QR). Ábrelo con SimpleX Chat en el móvil y el bot te saluda. El bot no tiene dirección pública: solo le escriben los contactos invitados desde el panel.
- **Informe** cada 1–24 h, desde la hora que elijas (12 h por defecto: 09:00 y 21:00). Cuenta cómo va cada cadena (fase, % y tiempo que queda, avance desde el último informe), los servicios, los discos, la salida a internet (Nym) y la carga.
- **Alertas**, cuando duran un rato, y otra vez cuando se arreglan: un servicio caído o que se reinicia solo, un nodo que no contesta, que se queda sin conexiones, sin bloques nuevos o atascado sincronizando, un disco por encima del 90 %, el LXC de Ethereum (o Reth/Nimbus) caído, la salida que deja de ir por Nym, y el nodo que se vuelve a encender tras un corte. También avisa cuando una cadena termina de sincronizar.
- **Órdenes** en el chat con el bot: `/estado` (el informe ahora), `/problemas`, `/ayuda`.

Si se apaga el nodo entero no puede avisar: lo notarás porque no llega el informe. La base de datos del bot (sus claves y contactos) está en `~/.local/share/nodo-simplex/` y no va en las copias de seguridad: si se pierde, se vuelve a invitar.

### Herramientas: vigilar direcciones

En la página **Herramientas** del panel (con la contraseña de admin) puedes vigilar direcciones de Bitcoin, Ethereum y Monero. Cada minuto se consultan en tus propios nodos, sin servicios de fuera: Bitcoin en el backend de mempool del nodo (también lo que está sin confirmar) y Ethereum en Reth (solo ETH, no tokens, y cuando ya está sincronizado). Cuando entra o sale algo, se apunta en «Movimientos» y llega un aviso por SimpleX (si los avisos están activados), y otro cuando la transacción de Bitcoin se confirma. Al añadir una dirección no se avisa de lo que ya tenía. Las direcciones se guardan solo en el nodo (`~/.config/nodo-cripto/vigilancia.json`).

**Monero** necesita la dirección principal de la cartera (empieza por 4) y su **clave privada de visualización** (nunca la de gasto). Con ellas se crea una cartera de solo lectura en `monero-wallet-rpc` (del mismo paquete oficial que monerod, servicio `monero-vigilancia`, solo en `127.0.0.1:18086`) contra tu monerod; la clave no se guarda en ningún otro sitio. Ve las entradas (también sin confirmar, y las de sus subdirecciones), pero no las salidas: una cartera de solo lectura no sabe qué se ha gastado, así que muestra lo recibido. «Mirar desde» (la fecha en que creaste la cartera) decide desde qué bloque revisa la cadena la primera vez; vacío, desde hoy. Las carteras están en `~/.local/share/nodo-xmr-vigilancia/`.

### Herramientas: alertas de precios

En **Herramientas → Alertas de precios** (con la contraseña de admin) creas alertas que avisan por SimpleX cuando un precio pasa **por encima** o **por debajo** de un valor:

- **Por par**: el precio principal del par, el mismo de la página Precios, por la prioridad de fuentes de Admin → Precios.
- **Por swap**: lo que da Wagyu o ChangeNOW, o el mejor de los dos, en un sentido: BTC por 1 XMR, o XMR por 1 BTC.

Se mira cada 30 s con los precios que ya recoge el nodo, sin peticiones nuevas. Después de avisar, la alerta se vuelve a armar cuando el precio se aleja un 0,5 % al otro lado del valor, para no avisar sin parar si baila justo en el límite. Con «Solo una vez», la alerta queda en pausa después de avisar. Se guardan en `~/.config/nodo-cripto/alertas-precios.json`. Los avisos también se apuntan en la página.

### Herramientas: analizador de carteras

En **Herramientas → Analizador de carteras** (con la contraseña de admin) puedes subir archivos, una carpeta entera o un `.zip` y el panel busca dentro carteras: `wallet.dat` de Bitcoin (Berkeley DB o SQLite), keystore de Ethereum (JSON v3, incluidos los `UTC--…`) y archivos `.keys` de Monero. De cada una dice el tipo y si está **protegida con contraseña** (🔒) o no (🔓). **No se piden ni se prueban contraseñas**: si está cifrada, solo sale el candado.

De las que se pueden leer sin contraseña saca el detalle: en **Ethereum** la dirección va en claro dentro del keystore aunque esté cifrado, así que muestra su **saldo** y su **número de envíos** preguntando a Reth (hace falta el LXC de Ethereum). Leer direcciones y saldo de `wallet.dat` de Bitcoin y de carteras de Monero es un paso que queda para más adelante.

Todo pasa en el nodo: los archivos subidos se guardan en una carpeta temporal privada (`~/.cache/nodo-cripto/analizador`, permisos `700`) y se borran al reiniciar el panel, con el botón «Borrar todo» o al salir. Nada sale del nodo.

## Dónde está cada cosa

| Qué | Ruta |
|---|---|
| Configuración del instalador | `~/nodo-cripto/nodo.conf` |
| Contraseñas generadas | `~/.nodo-secretos` (RPC de Bitcoin, MariaDB) y `~/.monero-rpc-login` |
| Bitcoin | `DATA_DIR/Bitcoin/` o `BITCOIN_DIR` (`bitcoin.conf`, `debug.log`), binarios en `~/.local/bin/` |
| electrs | `~/electrs/` (`electrs.toml`), base en `DATA_DIR/electrs-db/` o `ELECTRS_DIR` |
| mempool | `~/mempool/` (`backend/mempool-config.json`, `serve-frontend.js`), base MariaDB `mempool` |
| Otterscan | `~/otterscan/dist` (la web compilada; código en `~/otterscan/src`, registro en `~/otterscan/compilacion.log`) |
| Monero | `DATA_DIR/Monero/` o `MONERO_DIR` (`bitmonero.conf`, `lmdb/`, `bitmonero.log`), `~/.local/bin/monerod` |
| Explorador de Monero | `~/onion-monero-blockchain-explorer/build/xmrblocks` (compilado con `~/monero-src`) |
| Tor | `~/.tor-nodo/` (`torrc`, claves de las `.onion` en `hs-*`) |
| I2P | `~/.i2pd/` (`i2pd.conf`, `tunnels.conf`, claves) |
| Certificado | `~/.electrs-ssl/` (`cert.pem`, `key.pem`, `server.pem`) |
| Panel | `~/panel/` (contraseña de admin: hash en `~/.nodo-admin`) |
| Herramientas del panel | `~/.local/bin/nodo-horario`, `nodo-backup`, `nodo-cadena`; estado en `~/.cache/nodo-cripto/` |
| Ayudante de root | `/usr/local/sbin/nodo-root` y `/etc/sudoers.d/nodo-cripto` |
| Avisos por SimpleX | `~/.local/bin/simplex-chat`, base del bot en `~/.local/share/nodo-simplex/`, ajustes en `~/.config/nodo-cripto/avisos.json` |
| Servicios | `~/.config/systemd/user/*.service` |

Para conservar las mismas direcciones `.onion` e I2P al reinstalar, haz **copias de seguridad** desde el panel (o guarda `~/.tor-nodo/hs-*` y `~/.i2pd/*.dat`). Sin ellas, se crean direcciones nuevas.

## Comandos útiles

Estado de todos los servicios:
```bash
systemctl --user status bitcoind electrs mempool-backend monerod xmr-explorer tor-nodo i2pd-nodo panel --no-pager
```
Logs de un servicio en directo:
```bash
journalctl --user -u monerod -f
```
Log de Bitcoin Core:
```bash
tail -f /mnt/Blockchain/Bitcoin/debug.log
```
Reiniciar un servicio:
```bash
systemctl --user restart electrs
```
Para parar todo, para `bitcoind` el último y déjale tiempo: puede tardar varios minutos en cerrar.

## Actualizar

Cambia la versión en `nodo.conf` (`BITCOIN_VERSION`, `MONERO_VERSION`, `ELECTRS_VERSION`, `MEMPOOL_VERSION`, `I2PD_VERSION` + `I2PD_DEB_SHA256`) y ejecuta el paso correspondiente:

| Qué actualizas | Paso |
|---|---|
| Bitcoin Core | `./install.sh bitcoin` |
| Monero | `./install.sh monero` (el explorador va aparte: `XMR_EXPLORER_COMMIT` y `XMR_EXPLORER_MONERO_SRC`) |
| electrs | `./install.sh electrs` |
| mempool | `./install.sh mempool` |
| I2P | `./install.sh i2p` |

## Problemas típicos

| Síntoma | Qué mirar |
|---|---|
| "Tu DNS bloquea: …" | Permite esos dominios en AdGuard / Pi-hole, o pon otro DNS en la VM, y repite. |
| Bitcoin sin conexiones | Recién arrancado, Tor tarda unos minutos. `systemctl --user status tor-nodo`. |
| El panel o la web no cargan desde otro equipo | Firewall entre redes (OPNsense, etc.): permite los puertos de la tabla de arriba hacia la IP del nodo. |
| `monero-rpc-auth` no arranca | Escucha en `LAN_IP`: si la IP de la VM cambia, ejecuta `./install.sh ssl rpcproxy`. |
| Falla al compilar la web de mempool | Suele ser por falta de RAM: baja `JOBS` o da más memoria a la VM. |
| El explorador de Monero no carga (se queda esperando) | Se cuelga a veces cuando Monero agranda su base de datos, sobre todo mientras sincroniza. `xmr-explorer-vigilante.timer` lo reinicia solo en unos minutos; para hacerlo a mano: `systemctl --user restart xmr-explorer`. |
| El explorador de Monero da error en transacciones antiguas | Con `MONERO_PRUNE=1` faltan datos de las transacciones antiguas. Para tenerlas todas, hay que resincronizar sin podar. |

## Licencia

Los scripts de este repositorio son MIT. Cada programa que instala tiene su propia licencia: Bitcoin Core (MIT), electrs (MIT), mempool (AGPL-3.0), Monero (BSD-3), onion-monero-blockchain-explorer (BSD-3), Tor (BSD-3), i2pd (BSD-3).

El interruptor de encendido del panel de admin está adaptado de *RealisticSwitch*, de [Evil Buttons](https://github.com/radiumcoders/evil-buttons) (Apache License 2.0; copia en [`licencias/evil-buttons-LICENSE.txt`](licencias/evil-buttons-LICENSE.txt)). Se ha pasado de React a HTML y CSS sin dependencias.
