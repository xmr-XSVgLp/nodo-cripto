#!/usr/bin/env python3
"""Asistente web de la primera instalación de nodo-cripto.

Lo arranca ./install.sh cuando no hay nodo.conf (o con ./install.sh configurar). Sirve una página en
la red local, protegida con un código de un solo uso que se muestra en la terminal, donde se elige:
dónde están las cadenas (y si se reutilizan las ya sincronizadas), los bloques de Bitcoin en otra
carpeta o en un NAS (NFS/SMB), la red, qué instalar y las opciones de Bitcoin y Monero.

Al guardar escribe nodo.conf (y, si se piden, la contraseña del NAS en ~/.nodo-secretos y la de la
página de admin en ~/.nodo-admin). No monta ni instala nada: eso lo hace install.sh después.
- Sin --seguir: termina con código 0 al guardar y install.sh sigue.
- Con --seguir DIR --ya (nodo.conf ya existe): sin formulario, la página enseña solo la instalación.
- Con --seguir DIR (primera instalación): crea DIR/guardado y se queda abierto enseñando la instalación
  en vivo: install.sh escribe su salida en DIR/registro, los pasos en DIR/progreso y el final en DIR/fin.
Solo usa la biblioteca estándar de Python.
"""
import argparse
import base64
import hashlib
import http.server
import ipaddress
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime

HOME = os.path.expanduser('~')
AQUI = os.path.dirname(os.path.abspath(__file__))
SECRETOS = os.path.join(HOME, '.nodo-secretos')
ADMIN_HASH = os.path.join(HOME, '.nodo-admin')
MARCA_DIRECCIONES = os.path.join(HOME, '.cache', 'nodo-cripto', 'direcciones-nuevas')
FS_RED = {'nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'fuse.sshfs', '9p', 'virtiofs'}

# ---------------------------------------------------------------------------------------------
# Validación (todo lo que acaba en nodo.conf, que install.sh carga con "source")
RE_RUTA = re.compile(r'^(/[A-Za-z0-9._-]+)+$')
RE_ETIQUETA = re.compile(r'^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$')


def ruta_ok(v):
    """Ruta absoluta, sin espacios ni caracteres raros, sin «.» ni «..» (va tal cual a nodo.conf y a fstab)."""
    v = v.rstrip('/')
    return (len(v) <= 200 and bool(RE_RUTA.match(v))
            and not any(p in ('.', '..') for p in v.split('/')))


def host_ok(v):
    if not v or len(v) > 253:
        return False
    try:
        ipaddress.IPv4Address(v)
        return True
    except ValueError:
        pass
    partes = v.split('.')
    return not all(p.isdigit() for p in partes) and all(RE_ETIQUETA.match(p) for p in partes)


def ip_o_red_ok(v):
    try:
        ipaddress.IPv4Network(v, strict=False)
        return True
    except ValueError:
        return False


def booleano(v):
    return '1' if v in (True, 1, '1', 'true', 'on') else '0'


class Error(Exception):
    pass


# ---------------------------------------------------------------------------------------------
# Lectura de nodo.conf / nodo.conf.example
def leer_conf(*rutas):
    vals = {}
    for r in rutas:
        try:
            with open(r, encoding='utf-8') as f:
                for linea in f:
                    m = re.match(r'^([A-Z_][A-Z0-9_]*)=(.*)$', linea.rstrip('\n'))
                    if m:
                        vals[m.group(1)] = m.group(2).strip().strip('"\'')
        except OSError:
            pass
    return vals


def escribir_conf(base, destino, cambios):
    with open(base, encoding='utf-8') as f:
        txt = f.read()
    for k, v in cambios.items():
        patron = re.compile(r'^%s=.*$' % re.escape(k), re.M)
        if v == '' and not patron.search(txt):
            continue   # vacío y no estaba: no hace falta añadirlo
        if patron.search(txt):
            txt = patron.sub(lambda _m: '%s=%s' % (k, v), txt, count=1)
        else:
            txt = txt.rstrip('\n') + '\n%s=%s\n' % (k, v)
    if os.path.exists(destino):
        shutil.copy2(destino, destino + '.bak-' + datetime.now().strftime('%Y%m%d-%H%M%S'))
    tmp = destino + '.tmp-%d' % os.getpid()
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(txt)
    os.chmod(tmp, 0o644)
    os.replace(tmp, destino)


def guardar_secreto(nombre, valor):
    lineas = []
    try:
        with open(SECRETOS, encoding='utf-8') as f:
            lineas = [l for l in f.read().splitlines() if not l.startswith(nombre + '=')]
    except OSError:
        pass
    if valor:
        lineas.append('%s=%s' % (nombre, valor))
    tmp = SECRETOS + '.tmp-%d' % os.getpid()
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lineas) + ('\n' if lineas else ''))
    os.replace(tmp, SECRETOS)


def hash_admin(clave):
    # Mismo formato que apps/panel/admin.js: scrypt$N$r$p$sal$hash (base64)
    n, r, p = 1 << 15, 8, 1
    sal = secrets.token_bytes(16)
    h = hashlib.scrypt(clave.encode(), salt=sal, n=n, r=r, p=p, maxmem=64 * 1024 * 1024, dklen=64)
    return 'scrypt$%d$%d$%d$%s$%s' % (n, r, p, base64.b64encode(sal).decode(), base64.b64encode(h).decode())


# ---------------------------------------------------------------------------------------------
# Información de la máquina
def comando(args, timeout=10):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ''


def en_contenedor():
    return comando(['systemd-detect-virt', '-c']).strip() not in ('', 'none')


def ram_mb():
    try:
        with open('/proc/meminfo') as f:
            for l in f:
                if l.startswith('MemTotal:'):
                    return int(l.split()[1]) // 1024
    except OSError:
        pass
    return 0


def libre_gb(ruta):
    try:
        st = os.statvfs(ruta)
        return round(st.f_bavail * st.f_frsize / 1e9, 1)
    except OSError:
        return None


def ids_disco():
    """/dev/sdX -> /dev/disk/by-id/… (nombre estable, el que va a nodo.conf)."""
    ids = {}
    try:
        for n in sorted(os.listdir('/dev/disk/by-id')):
            if n.startswith(('wwn-', 'nvme-eui.')) or '-part' in n:
                continue
            ids.setdefault(os.path.realpath('/dev/disk/by-id/' + n), '/dev/disk/by-id/' + n)
    except OSError:
        pass
    return ids


def discos():
    """Montados (para elegir carpeta), formateados sin montar (para montarlos) y vacíos (para formatearlos)."""
    montados, sin_montar, vacios = [], [], []
    try:
        datos = json.loads(comando(['lsblk', '-J', '-b', '-o', 'NAME,PATH,SIZE,FSTYPE,LABEL,UUID,MOUNTPOINTS,MODEL,TYPE,PTTYPE']) or '{}')
    except ValueError:
        datos = {}
    ids = ids_disco()

    def recorrer(dev, modelo):
        modelo = dev.get('model') or modelo
        mps = [m for m in (dev.get('mountpoints') or []) if m]
        fs = dev.get('fstype') or ''
        info = {'dispositivo': dev.get('path'), 'tamano_gb': round(int(dev.get('size') or 0) / 1e9),
                'fs': fs, 'etiqueta': dev.get('label') or '', 'uuid': dev.get('uuid') or '', 'modelo': (modelo or '').strip()}
        if fs and fs not in ('swap', 'LVM2_member', 'crypto_LUKS', 'linux_raid_member', 'zfs_member'):
            if mps:
                for m in mps:
                    if m.startswith(('/boot', '[SWAP]')):
                        continue
                    montados.append(dict(info, punto=m, libre_gb=libre_gb(m), sistema=m == '/'))
            elif fs in ('ext4', 'xfs', 'btrfs') and info['uuid']:
                sin_montar.append(info)
        elif (dev.get('type') == 'disk' and not fs and not dev.get('pttype') and not dev.get('children') and not mps
              and info['tamano_gb'] >= 20 and dev.get('path') in ids):
            vacios.append(dict(info, id=ids[dev['path']]))
        for h in dev.get('children') or []:
            recorrer(h, modelo)

    for d in datos.get('blockdevices') or []:
        recorrer(d, '')
    # Puntos de montaje que lsblk no ve (NAS, montajes de un LXC…)
    vistos = {m['punto'] for m in montados}
    for l in comando(['findmnt', '-rn', '-o', 'TARGET,SOURCE,FSTYPE', '--real']).splitlines():
        p = l.split(' ')
        if len(p) >= 3 and p[0] not in vistos and (p[0] == '/' or p[0].startswith(('/mnt', '/media', '/srv', '/data', '/home'))):
            montados.append({'punto': p[0].replace('\\x20', ' '), 'dispositivo': p[1], 'fs': p[2], 'libre_gb': libre_gb(p[0]),
                             'tamano_gb': None, 'etiqueta': '', 'uuid': '', 'modelo': '', 'sistema': p[0] == '/'})
    montados.sort(key=lambda m: (not m.get('sistema'), m['punto']))
    return montados, sin_montar, vacios


def tamano(ruta, limite=200000):
    """Bytes de una carpeta (recorre como mucho `limite` archivos para no tardar)."""
    total, n, pila = 0, 0, [ruta]
    while pila and n < limite:
        try:
            with os.scandir(pila.pop()) as it:
                for e in it:
                    n += 1
                    try:
                        if e.is_dir(follow_symlinks=False):
                            pila.append(e.path)
                        else:
                            total += e.stat(follow_symlinks=False).st_size
                    except OSError:
                        pass
        except OSError:
            pass
    return total


def fecha(ruta):
    try:
        return datetime.fromtimestamp(os.stat(ruta).st_mtime).strftime('%d/%m/%Y %H:%M')
    except OSError:
        return None


def leer_claves(ruta, claves):
    """Lee solo esas claves de un .conf (nunca devuelve contraseñas)."""
    vals = {}
    try:
        with open(ruta, encoding='utf-8', errors='replace') as f:
            for l in f:
                m = re.match(r'^\s*([a-z-]+)\s*=\s*(.*?)\s*$', l)
                if m and m.group(1) in claves:
                    vals[m.group(1)] = m.group(2)
    except OSError:
        pass
    return vals


ESTANDAR = {'bitcoin': 'Bitcoin', 'electrs': 'electrs-db', 'monero': 'Monero'}


def tiene_cadena(cadena, d):
    if cadena == 'bitcoin':
        return os.path.isdir(os.path.join(d, 'chainstate'))
    if cadena == 'monero':
        return os.path.isfile(os.path.join(d, 'lmdb', 'data.mdb'))
    try:   # electrs crea db_dir/bitcoin/ (o mainnet/) con los .sst
        return any(e.is_dir() and any(True for _ in os.scandir(e.path)) for e in os.scandir(d))
    except OSError:
        return False


def carpeta_cadena(cadena, base):
    """Dónde va (o está) la cadena: base/Bitcoin, base/electrs-db, base/Monero… o la propia base si la cadena está directamente ahí."""
    std = os.path.join(base, ESTANDAR[cadena])
    if tiene_cadena(cadena, std):
        return std
    if os.path.basename(base) != ESTANDAR[cadena] and tiene_cadena(cadena, base):
        return base
    return std


def info_disco(ruta):
    padre = ruta
    while padre != '/' and not os.path.isdir(padre):
        padre = os.path.dirname(padre)
    punto = comando(['findmnt', '-no', 'TARGET', '-T', padre]).strip() or '/'
    return {'punto': punto, 'fs': comando(['findmnt', '-no', 'FSTYPE', '-T', padre]).strip(), 'libre_gb': libre_gb(padre),
            'sistema': punto == '/', 'existe': os.path.isdir(ruta), 'escribible': os.access(padre, os.W_OK)}


def comprobar(bases, bloques=''):
    """bases: {'bitcoin': ruta, 'electrs': ruta, 'monero': ruta} (carpeta del disco de cada cadena)."""
    uid = os.getuid()
    r = {'cadenas': {}, 'avisos': [], 'ajenas': [], 'discos': {}}
    for cadena, base in bases.items():
        d = carpeta_cadena(cadena, base)
        disco = info_disco(d)
        r['discos'].setdefault(disco['punto'], dict(disco, para=[]))['para'].append(cadena)
        x = {'dir': d, 'base': base, 'disco': disco['punto'], 'hay': tiene_cadena(cadena, d)}
        if disco['fs'] in FS_RED:
            r['avisos'].append('%s irá en un disco de red (%s): su base de datos puede corromperse o ir muy lenta. '
                               'Usa un disco local (en el NAS, solo los bloques de Bitcoin).' % (cadena.capitalize(), disco['fs']))
        if not disco['existe'] and not os.path.isdir(base):
            r['avisos'].append('%s no existe: se creará al instalar.' % base)
        if x['hay']:
            if os.stat(d).st_uid != uid:
                r['ajenas'].append(d)
            if cadena == 'bitcoin':
                conf = leer_claves(os.path.join(d, 'bitcoin.conf'), ('blocksdir',))
                dir_bloques = bloques or conf.get('blocksdir') or d
                n = 0
                try:
                    n = sum(1 for e in os.scandir(os.path.join(dir_bloques, 'blocks')) if e.name.startswith('blk') and e.name.endswith('.dat'))
                except OSError:
                    pass
                x.update(chainstate_gb=round(tamano(os.path.join(d, 'chainstate')) / 1e9, 1), bloques_archivos=n,
                         bloques_dir=dir_bloques if dir_bloques != d else '', blocksdir_conf=conf.get('blocksdir', ''),
                         txindex=os.path.isdir(os.path.join(d, 'indexes', 'txindex')),
                         actualizado=fecha(os.path.join(d, 'chainstate')), onion=os.path.exists(os.path.join(d, 'onion_v3_private_key')))
                if n == 0:
                    r['avisos'].append('Hay chainstate de Bitcoin en %s pero no encuentro sus bloques en %s/blocks. Sin ellos Bitcoin '
                                       'no arranca: elige dónde están en «Bloques de Bitcoin».' % (d, dir_bloques))
            elif cadena == 'electrs':
                x.update(gb=round(tamano(d) / 1e9, 1), actualizado=fecha(d))
            else:
                mdb = os.path.join(d, 'lmdb', 'data.mdb')
                podada = leer_claves(os.path.join(d, 'bitmonero.conf'), ('prune-blockchain',)).get('prune-blockchain')
                x.update(gb=round(os.path.getsize(mdb) / 1e9, 1), actualizado=fecha(mdb),
                         podada=None if podada is None else podada == '1', pares=os.path.exists(os.path.join(d, 'p2pstate.bin')))
        r['cadenas'][cadena] = x
    if bloques:
        disco = info_disco(bloques)
        r['discos'].setdefault(disco['punto'], dict(disco, para=[]))['para'].append('bloques')
    if r['ajenas']:
        r['avisos'].append('Estas carpetas son de otro usuario: %s. Al instalar se cambiará su dueño a %s '
                           '(en un contenedor LXC, cámbialo desde el host).' % (', '.join(r['ajenas']), os.environ.get('USER', 'tu usuario')))
    dirs = [x['dir'] for x in r['cadenas'].values()] + ([bloques] if bloques else [])
    for a in dirs:
        for b in dirs:
            if a != b and a.startswith(b + '/'):
                r['avisos'].append('%s está dentro de %s: cada cadena necesita su propia carpeta.' % (a, b))
            elif a == b and dirs.count(a) > 1:
                r['avisos'].append('Dos cadenas usarían la misma carpeta %s.' % a)
                break
    return r


def probar_nas(tipo, servidor):
    puerto = 2049 if tipo == 'nfs' else 445
    try:
        ip = socket.getaddrinfo(servidor, puerto, socket.AF_INET)[0][4][0]
    except OSError:
        return {'ok': False, 'msg': 'No encuentro «%s» en el DNS.' % servidor}
    try:
        with socket.create_connection((ip, puerto), timeout=4):
            pass
    except OSError as e:
        return {'ok': False, 'msg': '%s (%s) no responde en el puerto %d (%s): ¿está el servicio %s activo y permitido?' % (
            servidor, ip, puerto, e.strerror or e, tipo.upper())}
    return {'ok': True, 'msg': '%s (%s) responde en el puerto %d de %s. El montaje se prueba al instalar.' % (servidor, ip, puerto, tipo.upper())}


# ---------------------------------------------------------------------------------------------
# Guardar
COMPONENTES = ['INSTALL_BITCOIN', 'INSTALL_ELECTRS', 'INSTALL_MEMPOOL', 'INSTALL_MONERO', 'INSTALL_I2P',
               'INSTALL_MONERO_RPC_PROXY', 'INSTALL_XMR_EXPLORER', 'INSTALL_PANEL']


def validar(d, contenedor):
    """Devuelve (cambios para nodo.conf, secretos, extras) o lanza Error."""
    c = {}
    data = str(d.get('DATA_DIR', '')).strip().rstrip('/')
    if not ruta_ok(data):
        raise Error('La carpeta del disco de las cadenas tiene que ser una ruta absoluta sin espacios (p. ej. /mnt/Blockchain).')
    bases = {k: data for k in ESTANDAR}
    if d.get('discos_modo') == 'varios':
        for k in ESTANDAR:
            v = str((d.get('bases') or {}).get(k, '')).strip().rstrip('/') or data
            if not ruta_ok(v):
                raise Error('La carpeta de %s tiene que ser una ruta absoluta sin espacios.' % k)
            bases[k] = v
    c['DATA_DIR'] = bases['bitcoin'] if d.get('discos_modo') == 'varios' else data

    # Discos a montar (ya formateados) y discos vacíos a formatear
    montar, formatear, puntos = [], [], set()
    _, sin_montar, vacios = discos()
    for x in d.get('montar') or []:
        uuid, punto = str(x.get('uuid', '')), str(x.get('punto', '')).strip().rstrip('/')
        if uuid not in {y['uuid'] for y in sin_montar}:
            raise Error('Un disco elegido para montar ya no está o ya está montado. Recarga la página.')
        montar.append('%s:%s' % (uuid, punto)); puntos.add(punto)
    for x in d.get('formatear') or []:
        ide, punto = str(x.get('id', '')), str(x.get('punto', '')).strip().rstrip('/')
        if ide not in {y['id'] for y in vacios}:
            raise Error('Un disco elegido para formatear ya no está vacío o no está. Recarga la página.')
        formatear.append('%s:%s' % (ide, punto)); puntos.add(punto)
    if (montar or formatear) and contenedor:
        raise Error('En un contenedor LXC los discos se montan desde el host de Proxmox.')
    if len(puntos) != len(montar) + len(formatear):
        raise Error('Cada disco tiene que montarse en una carpeta distinta.')
    for pt in puntos:
        if not ruta_ok(pt) or pt in ('/mnt', '/media', '/home', '/srv') or os.path.ismount(pt):
            raise Error('No se puede montar un disco en %s: elige una carpeta nueva, p. ej. /mnt/ssd-monero.' % pt)
        if any(o != pt and (o.startswith(pt + '/') or pt.startswith(o + '/')) for o in puntos):
            raise Error('Los puntos de montaje no pueden ir uno dentro de otro.')
    c['DISCOS'], c['FORMATEAR'], c['DATA_DISCO_UUID'] = ','.join(montar), ','.join(formatear), ''

    r = comprobar(bases, '')
    for k, nombre in (('bitcoin', 'BITCOIN_DIR'), ('electrs', 'ELECTRS_DIR'), ('monero', 'MONERO_DIR')):
        dk = r['cadenas'][k]['dir']
        c[nombre] = '' if dk == os.path.join(c['DATA_DIR'], ESTANDAR[k]) else dk
    dirs = [x['dir'] for x in r['cadenas'].values()]
    if len(set(dirs)) != len(dirs) or any(a != b and a.startswith(b + '/') for a in dirs for b in dirs):
        raise Error('Bitcoin, electrs y Monero necesitan cada uno su propia carpeta (una no puede ir dentro de otra).')

    modo = d.get('bloques_modo', 'datos')
    c['BITCOIN_BLOCKSDIR'] = ''
    for k in ('NAS_TIPO', 'NAS_SERVIDOR', 'NAS_RECURSO', 'NAS_PUNTO', 'NAS_USUARIO', 'NAS_DOMINIO'):
        c[k] = ''
    secretos = {}
    if modo == 'carpeta':
        b = str(d.get('BITCOIN_BLOCKSDIR', '')).strip().rstrip('/')
        if not ruta_ok(b):
            raise Error('La carpeta de los bloques tiene que ser una ruta absoluta sin espacios.')
        if any(b == x or b.startswith(x + '/') or x.startswith(b + '/') for x in dirs):
            raise Error('La carpeta de los bloques tiene que ser otra, fuera de las carpetas de las cadenas.')
        c['BITCOIN_BLOCKSDIR'] = b
    elif modo == 'nas':
        if contenedor:
            raise Error('En un contenedor LXC el NAS se monta en el host de Proxmox (crear-lxc.sh --bloques) y aquí se elige como carpeta.')
        tipo = d.get('NAS_TIPO')
        if tipo not in ('nfs', 'smb'):
            raise Error('Elige NFS o SMB para el NAS.')
        serv = str(d.get('NAS_SERVIDOR', '')).strip()
        if not host_ok(serv):
            raise Error('El servidor del NAS tiene que ser una IP o un nombre (p. ej. 192.168.1.20 o nas.lan).')
        rec = str(d.get('NAS_RECURSO', '')).strip().strip('/') if tipo == 'smb' else str(d.get('NAS_RECURSO', '')).strip().rstrip('/')
        if tipo == 'nfs' and not ruta_ok(rec):
            raise Error('La carpeta exportada por NFS tiene que ser una ruta absoluta sin espacios (p. ej. /volume1/bitcoin).')
        if tipo == 'smb' and not re.match(r'^[A-Za-z0-9._$-]+(/[A-Za-z0-9._-]+)*$', rec):
            raise Error('La carpeta compartida SMB tiene que ser un nombre sin espacios (p. ej. bitcoin o datos/bitcoin).')
        punto = str(d.get('NAS_PUNTO', '')).strip().rstrip('/') or '/mnt/nas-nodo'
        if not ruta_ok(punto) or punto in puntos or any(punto == x or x.startswith(punto + '/') or punto.startswith(x + '/') for x in dirs):
            raise Error('El punto de montaje del NAS tiene que ser una ruta propia, fuera de las carpetas de las cadenas.')
        sub = str(d.get('NAS_CARPETA', '')).strip().strip('/') or 'bitcoin-bloques'
        if not re.match(r'^[A-Za-z0-9._-]+$', sub):
            raise Error('La subcarpeta de los bloques en el NAS tiene que ser un nombre sin espacios ni barras.')
        c.update(NAS_TIPO=tipo, NAS_SERVIDOR=serv, NAS_RECURSO=rec, NAS_PUNTO=punto, BITCOIN_BLOCKSDIR=punto + '/' + sub)
        if tipo == 'smb':
            usu = str(d.get('NAS_USUARIO', '')).strip()
            if not re.match(r'^[A-Za-z0-9._@-]{1,64}$', usu):
                raise Error('Pon el usuario del NAS (letras, números, . _ @ -).')
            dom = str(d.get('NAS_DOMINIO', '')).strip()
            if dom and not re.match(r'^[A-Za-z0-9.-]{1,64}$', dom):
                raise Error('El dominio del NAS solo puede tener letras, números, puntos y guiones.')
            c.update(NAS_USUARIO=usu, NAS_DOMINIO=dom)
            clave = d.get('NAS_CLAVE')
            if clave:
                if not isinstance(clave, str) or len(clave) > 256 or '\n' in clave or '\r' in clave:
                    raise Error('La contraseña del NAS no es válida.')
                secretos['NAS_SMB_PASS'] = clave
            elif not leer_conf(SECRETOS).get('NAS_SMB_PASS'):
                raise Error('Pon la contraseña del usuario del NAS.')
    elif modo != 'datos':
        raise Error('Opción de bloques desconocida.')

    nombre = str(d.get('NODE_NAME', '')).strip()
    if not host_ok(nombre):
        raise Error('El nombre del nodo tiene que ser un nombre DNS (p. ej. nodo.lan) o una IP.')
    c['NODE_NAME'] = nombre
    lan = str(d.get('LAN_IP', '')).strip()
    if lan:
        try:
            ipaddress.IPv4Address(lan)
        except ValueError:
            raise Error('La IP del nodo no es una IPv4 válida (o déjala vacía para detectarla).')
    c['LAN_IP'] = lan
    allow = re.sub(r'\s+', '', str(d.get('ALLOW_IPS', '')))
    if not allow or not all(ip_o_red_ok(x) for x in allow.split(',')):
        raise Error('Las redes sin contraseña para Monero tienen que ser IPs o redes separadas por comas (p. ej. 192.168.0.0/16).')
    c['ALLOW_IPS'] = allow
    sans = re.sub(r'\s+', '', str(d.get('EXTRA_SANS', '')))
    if sans and not all(host_ok(x) for x in sans.split(',')):
        raise Error('Los nombres extra del certificado tienen que ser nombres o IPs separados por comas.')
    c['EXTRA_SANS'] = sans

    for k in COMPONENTES:
        c[k] = booleano(d.get(k))
    if c['INSTALL_BITCOIN'] == '0':
        c['INSTALL_ELECTRS'] = '0'
    if c['INSTALL_ELECTRS'] == '0':
        c['INSTALL_MEMPOOL'] = '0'
    if c['INSTALL_MONERO'] == '0':
        c['INSTALL_I2P'] = c['INSTALL_MONERO_RPC_PROXY'] = c['INSTALL_XMR_EXPLORER'] = '0'
    if c['INSTALL_BITCOIN'] == '0' and c['INSTALL_MONERO'] == '0':
        raise Error('Activa al menos Bitcoin o Monero.')

    c['BITCOIN_TOR_ONLY'] = booleano(d.get('BITCOIN_TOR_ONLY'))
    c['BITCOIN_PRIVATEBROADCAST'] = booleano(d.get('BITCOIN_PRIVATEBROADCAST')) if c['BITCOIN_TOR_ONLY'] == '1' else '0'
    c['BITCOIN_TXINDEX'] = booleano(d.get('BITCOIN_TXINDEX'))
    try:
        cache = int(d.get('BITCOIN_DBCACHE'))
    except (TypeError, ValueError):
        cache = 0
    if not 256 <= cache <= 32768:
        raise Error('La memoria de Bitcoin (dbcache) tiene que estar entre 256 y 32768 MB.')
    c['BITCOIN_DBCACHE'] = str(cache)
    c['MONERO_PRUNE'] = booleano(d.get('MONERO_PRUNE'))
    if d.get('XMR_SYNC') not in ('tor', 'internet'):
        raise Error('Elige por dónde sincroniza Monero.')
    c['XMR_SYNC'] = d['XMR_SYNC']
    tx = d.get('XMR_TX')
    if tx not in ('tor', 'i2p', 'tor+i2p') or (tx != 'tor' and c['INSTALL_I2P'] == '0'):
        raise Error('Elige por dónde salen las transacciones de Monero (I2P necesita instalar I2P).')
    c['XMR_TX'] = tx
    try:
        puerto = int(d.get('XMR_EXPLORER_PORT'))
    except (TypeError, ValueError):
        puerto = 0
    if not 1024 <= puerto <= 65535 or puerto in (8080, 8090, 8332, 8333, 8334, 18080, 18081, 18083, 18089, 50001, 50002):
        raise Error('El puerto del explorador de Monero tiene que estar entre 1024 y 65535 y no usarlo otro servicio del nodo.')
    c['XMR_EXPLORER_PORT'] = str(puerto)

    clave = d.get('ADMIN_CLAVE') or ''
    if clave and (not isinstance(clave, str) or not 12 <= len(clave) <= 1024):
        raise Error('La contraseña de la página de admin tiene que tener al menos 12 caracteres.')
    return c, secretos, {'admin': clave, 'direcciones_nuevas': bool(d.get('direcciones_nuevas'))}


# ---------------------------------------------------------------------------------------------
# Seguimiento de la instalación (--seguir)
def paso_activo(paso, v):
    si = lambda k: v.get(k, '1') == '1'
    return {
        'i2p': si('INSTALL_I2P') and si('INSTALL_MONERO'),
        'bitcoin': si('INSTALL_BITCOIN'),
        'knots': v.get('INSTALL_KNOTS', '0') == '1',
        'electrs': si('INSTALL_ELECTRS') and si('INSTALL_BITCOIN'),
        'mempool': si('INSTALL_MEMPOOL') and si('INSTALL_ELECTRS') and si('INSTALL_BITCOIN'),
        'monero': si('INSTALL_MONERO'),
        'rpcproxy': si('INSTALL_MONERO_RPC_PROXY') and si('INSTALL_MONERO'),
        'explorador': si('INSTALL_XMR_EXPLORER') and si('INSTALL_MONERO'),
        'panel': si('INSTALL_PANEL'),
    }.get(paso, True)


def progreso(cfg, desde):
    d = cfg['seguir']
    pasos, inicios = [], {}
    try:
        with open(os.path.join(d, 'progreso'), encoding='utf-8') as f:
            for l in f:
                p = l.split()
                if p[:1] == ['pasos']:
                    pasos = p[1:]
                elif p[:1] == ['paso'] and len(p) == 3:
                    inicios[p[2]] = int(p[1])
    except (OSError, ValueError):
        pass
    fin = None
    try:
        with open(os.path.join(d, 'fin')) as f:
            fin = int(f.read().strip() or 1)
    except (OSError, ValueError):
        pass
    if fin is None and cfg['padre'] and not vivo(cfg['padre']):
        fin = -1   # install.sh ha desaparecido sin terminar (terminal cerrada, Ctrl+C…)
    vals = leer_conf(cfg['ejemplo'], cfg['conf'])
    trozo, total = b'', 0
    try:
        with open(os.path.join(d, 'registro'), 'rb') as f:
            f.seek(0, 2)
            total = f.tell()
            desde = max(0, min(desde, total))
            if total - desde > 262144:      # como mucho 256 KB por petición (lo último)
                desde = total - 262144
            f.seek(desde)
            trozo = f.read(total - desde)
    except OSError:
        pass
    return {
        'pasos': [{'id': p, 'inicio': inicios.get(p), 'activo': paso_activo(p, vals)} for p in pasos],
        'ahora': int(time.time()), 'comienzo': cfg['comienzo'], 'fin': fin,
        'registro': trozo.decode('utf-8', 'replace'), 'desde': desde, 'hasta': total,
        'nombre': vals.get('NODE_NAME', ''), 'puerto_xmr': vals.get('XMR_EXPLORER_PORT', '8081'),
        'ip': vals.get('LAN_IP') or cfg['ip'], 'puerto_panel': vals.get('PANEL_PORT') or '8090',
    }


def vivo(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def vigilar(cfg):
    """Con --seguir: al acabar la instalación la página sigue 15 minutos más y luego se cierra."""
    fin_visto = None
    while True:
        time.sleep(5)
        hecho = os.path.exists(os.path.join(cfg['seguir'], 'fin')) or (cfg['padre'] and not vivo(cfg['padre']))
        if not cfg['hecho'] and cfg['padre'] and not vivo(cfg['padre']):
            return cfg['parar'](3)
        if hecho and cfg['hecho']:
            fin_visto = fin_visto or time.time()
            if time.time() - fin_visto > 900:
                return cfg['parar'](0)


# ---------------------------------------------------------------------------------------------
class Servidor(http.server.ThreadingHTTPServer):
    daemon_threads = True


def crear_manejador(cfg):
    class Manejador(http.server.BaseHTTPRequestHandler):
        server_version = 'nodo-configurar'
        sys_version = ''

        def log_message(self, *a):
            pass

        def enviar(self, codigo, cuerpo, tipo='application/json', extra=None):
            datos = cuerpo if isinstance(cuerpo, bytes) else json.dumps(cuerpo, ensure_ascii=False).encode()
            self.send_response(codigo)
            self.send_header('Content-Type', tipo + '; charset=utf-8' if not tipo.startswith('image') else tipo)
            self.send_header('Content-Length', str(len(datos)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Frame-Options', 'DENY')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self'")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(datos)

        def autorizado(self):
            for parte in (self.headers.get('Cookie') or '').split(';'):
                k, _, v = parte.strip().partition('=')
                if k == 'nodo_config' and secrets.compare_digest(v, cfg['codigo']):
                    return True
            return False

        def do_GET(self):
            ruta, _, consulta = self.path.partition('?')
            if ruta == '/' and consulta.startswith('c='):
                if secrets.compare_digest(consulta[2:], cfg['codigo']):
                    return self.enviar(303, b'', 'text/plain', {
                        'Location': '/', 'Set-Cookie': 'nodo_config=%s; HttpOnly; SameSite=Strict; Path=/' % cfg['codigo']})
                time.sleep(1)
            if not self.autorizado():
                return self.enviar(403, '<!doctype html><meta charset="utf-8"><title>nodo-cripto</title><body style="font:15px system-ui;'
                                   'padding:40px">Abre el enlace completo que sale en la terminal (con <code>?c=…</code>).'.encode(), 'text/html')
            if ruta == '/':
                with open(os.path.join(AQUI, 'index.html'), 'rb') as f:
                    return self.enviar(200, f.read(), 'text/html')
            if ruta == '/favicon.svg':
                with open(os.path.join(cfg['repo'], 'apps', 'panel', 'favicon.svg'), 'rb') as f:
                    return self.enviar(200, f.read(), 'image/svg+xml')
            if ruta == '/api/estado':
                return self.enviar(200, estado(cfg))
            if ruta == '/api/progreso' and cfg['seguir']:
                m = re.match(r'^desde=(\d{1,15})$', consulta)
                return self.enviar(200, progreso(cfg, int(m.group(1)) if m else 0))
            self.enviar(404, {'error': 'no existe'})

        def do_POST(self):
            if not self.autorizado():
                return self.enviar(403, {'error': 'sin permiso'})
            if self.headers.get('X-Nodo-Config') != '1':
                return self.enviar(403, {'error': 'petición no válida'})
            try:
                n = int(self.headers.get('Content-Length') or 0)
                if n > 65536:
                    raise Error('demasiado grande')
                d = json.loads(self.rfile.read(n) or b'{}')
                if not isinstance(d, dict):
                    raise Error('petición no válida')
                if self.path == '/api/comprobar':
                    bases = d.get('bases') or {}
                    bases = {k: str(bases.get(k, '')).strip().rstrip('/') for k in ESTANDAR}
                    bloques = str(d.get('bloques', '')).strip().rstrip('/')
                    if not all(ruta_ok(v) for v in bases.values()) or (bloques and not ruta_ok(bloques)):
                        raise Error('Pon rutas absolutas sin espacios.')
                    return self.enviar(200, comprobar(bases, bloques))
                if self.path == '/api/nas':
                    serv = str(d.get('servidor', '')).strip()
                    if d.get('tipo') not in ('nfs', 'smb') or not host_ok(serv):
                        raise Error('Pon el tipo y el servidor del NAS.')
                    return self.enviar(200, probar_nas(d['tipo'], serv))
                if self.path == '/api/guardar':
                    with cfg['cerrojo']:
                        if cfg['hecho']:
                            raise Error('Ya está guardado.')
                        cambios, secretos_, extra = validar(d, cfg['contenedor'])
                        base = cfg['conf'] if os.path.exists(cfg['conf']) else cfg['ejemplo']
                        escribir_conf(base, cfg['conf'], cambios)
                        for k, v in secretos_.items():
                            guardar_secreto(k, v)
                        if cambios['NAS_TIPO'] != 'smb':
                            guardar_secreto('NAS_SMB_PASS', '')
                        if extra['admin']:
                            fd = os.open(ADMIN_HASH + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                            with os.fdopen(fd, 'w') as f:
                                f.write(hash_admin(extra['admin']) + '\n')
                            os.replace(ADMIN_HASH + '.tmp', ADMIN_HASH)
                        if extra['direcciones_nuevas']:
                            os.makedirs(os.path.dirname(MARCA_DIRECCIONES), exist_ok=True)
                            with open(MARCA_DIRECCIONES, 'w') as f:
                                f.write(cambios['DATA_DIR'] + '\n')
                        elif os.path.exists(MARCA_DIRECCIONES):
                            os.remove(MARCA_DIRECCIONES)
                        cfg['hecho'] = True
                        if cfg['seguir']:
                            cfg['comienzo'] = int(time.time())
                            open(os.path.join(cfg['seguir'], 'guardado'), 'w').close()
                    self.enviar(200, {'ok': True, 'seguir': bool(cfg['seguir'])})
                    if not cfg['seguir']:
                        threading.Timer(1.0, cfg['parar'], args=(0,)).start()
                    else:
                        print('    Configuración guardada: la instalación se ve también en la página.', flush=True)
                    return None
                if self.path == '/api/cancelar':
                    if cfg['hecho']:
                        raise Error('La instalación ya ha empezado: para cortarla, Ctrl+C en la terminal.')
                    self.enviar(200, {'ok': True})
                    threading.Timer(0.5, cfg['parar'], args=(3,)).start()
                    return None
                return self.enviar(404, {'error': 'no existe'})
            except Error as e:
                return self.enviar(400, {'error': str(e)})
            except (ValueError, OSError) as e:
                return self.enviar(400, {'error': 'No se pudo: %s' % e})

    return Manejador


def estado(cfg):
    vals = leer_conf(cfg['ejemplo'], cfg['conf'])
    montados, sin_montar, vacios = discos()
    unidades = os.path.join(HOME, '.config', 'systemd', 'user')
    return {
        'valores': {k: v for k, v in vals.items() if not k.endswith(('_SHA256', '_COMMIT', '_VERSION', '_SRC'))},
        'nuevo': not os.path.exists(cfg['conf']),
        'instalado': any(os.path.exists(os.path.join(unidades, u)) for u in ('bitcoind.service', 'monerod.service')),
        'contenedor': cfg['contenedor'],
        'usuario': os.environ.get('USER') or str(os.getuid()),
        'maquina': socket.gethostname(),
        'lan_ip': cfg['ip'],
        'ram_mb': ram_mb(),
        'nucleos': os.cpu_count(),
        'montados': montados,
        'sin_montar': [] if cfg['contenedor'] else sin_montar,
        'vacios': [] if cfg['contenedor'] else vacios,
        'admin': os.path.exists(ADMIN_HASH),
        'nas_clave': bool(leer_conf(SECRETOS).get('NAS_SMB_PASS')),
        'seguir': bool(cfg['seguir']),
        'instalando': bool(cfg['seguir']) and cfg['hecho'],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--repo', required=True)
    ap.add_argument('--ip', default='')
    ap.add_argument('--puerto', type=int, default=8099)
    ap.add_argument('--seguir', default='', help='carpeta de estado de install.sh: la página enseña la instalación')
    ap.add_argument('--padre', type=int, default=0, help='pid de install.sh')
    ap.add_argument('--ya', action='store_true', help='nodo.conf ya existe: sin formulario, solo el progreso')
    a = ap.parse_args()

    if os.geteuid() == 0:
        sys.exit('Ejecútalo con tu usuario normal, no como root.')
    escucha = a.ip or '127.0.0.1'
    cfg = {
        'repo': a.repo, 'ip': a.ip, 'codigo': secrets.token_urlsafe(18),
        'conf': os.path.join(a.repo, 'nodo.conf'), 'ejemplo': os.path.join(a.repo, 'nodo.conf.example'),
        'contenedor': en_contenedor(), 'hecho': False, 'cerrojo': threading.Lock(), 'salida': 1,
        'seguir': a.seguir, 'padre': a.padre, 'comienzo': 0,
    }
    if a.ya and a.seguir:
        cfg['hecho'], cfg['comienzo'] = True, int(time.time())
    try:
        srv = Servidor((escucha, a.puerto), crear_manejador(cfg))
    except OSError as e:
        sys.exit('No se pudo abrir el puerto %d en %s: %s' % (a.puerto, escucha, e.strerror or e))

    def parar(codigo):
        cfg['salida'] = codigo
        srv.shutdown()
    cfg['parar'] = parar
    if cfg['seguir']:
        # Si se cierra la terminal, la página sigue viva para decir que la instalación se ha cortado
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        threading.Thread(target=vigilar, args=(cfg,), daemon=True).start()

    url = 'http://%s:%d/?c=%s' % (escucha, a.puerto, cfg['codigo'])
    print('\n    Abre esta dirección en el navegador de un ordenador de tu red local:\n\n        %s\n' % url)
    if a.ya and a.seguir:
        print('    (ahí se ve la instalación en vivo; el código solo vale para esta sesión)\n', flush=True)
    else:
        print('    (el código solo vale para esta sesión; Ctrl+C para cancelar)\n', flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        cfg['salida'] = 3
    srv.server_close()
    sys.exit(cfg['salida'])


if __name__ == '__main__':
    main()
