#!/usr/bin/env python3
"""Asistente web de la primera instalación de nodo-cripto.

Lo arranca ./install.sh cuando no hay nodo.conf (o con ./install.sh configurar). Sirve una página en
la red local, protegida con un código de un solo uso que se muestra en la terminal, donde se elige:
dónde están las cadenas (y si se reutilizan las ya sincronizadas), los bloques de Bitcoin en otra
carpeta o en un NAS (NFS/SMB), la red, qué instalar y las opciones de Bitcoin y Monero.

Al guardar escribe nodo.conf (y, si se piden, la contraseña del NAS en ~/.nodo-secretos y la de la
página de admin en ~/.nodo-admin), y termina con código 0 para que install.sh siga. No monta ni
instala nada: eso lo hace install.sh después. Solo usa la biblioteca estándar de Python.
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


def discos():
    """Sistemas de archivos montados (para elegir carpeta) y particiones sin montar (para montarlas)."""
    montados, sin_montar = [], []
    try:
        datos = json.loads(comando(['lsblk', '-J', '-b', '-o', 'NAME,PATH,SIZE,FSTYPE,LABEL,UUID,MOUNTPOINTS,MODEL,TYPE']) or '{}')
    except ValueError:
        datos = {}

    def recorrer(dev, modelo):
        modelo = dev.get('model') or modelo
        mps = [m for m in (dev.get('mountpoints') or []) if m]
        fs = dev.get('fstype') or ''
        if fs and fs not in ('swap', 'LVM2_member', 'crypto_LUKS', 'linux_raid_member', 'zfs_member'):
            info = {'dispositivo': dev.get('path'), 'tamano_gb': round(int(dev.get('size') or 0) / 1e9),
                    'fs': fs, 'etiqueta': dev.get('label') or '', 'uuid': dev.get('uuid') or '', 'modelo': (modelo or '').strip()}
            if mps:
                for m in mps:
                    if m.startswith(('/boot', '[SWAP]')):
                        continue
                    montados.append(dict(info, punto=m, libre_gb=libre_gb(m)))
            elif fs in ('ext4', 'xfs', 'btrfs') and info['uuid']:
                sin_montar.append(info)
        for h in dev.get('children') or []:
            recorrer(h, modelo)

    for d in datos.get('blockdevices') or []:
        recorrer(d, '')
    # Puntos de montaje que lsblk no ve (NAS, montajes de un LXC…)
    vistos = {m['punto'] for m in montados}
    for l in comando(['findmnt', '-rn', '-o', 'TARGET,SOURCE,FSTYPE', '--real']).splitlines():
        p = l.split(' ')
        if len(p) >= 3 and p[0] not in vistos and p[0].startswith(('/mnt', '/media', '/srv', '/data', '/home')):
            montados.append({'punto': p[0].replace('\\x20', ' '), 'dispositivo': p[1], 'fs': p[2], 'libre_gb': libre_gb(p[0]),
                             'tamano_gb': None, 'etiqueta': '', 'uuid': '', 'modelo': ''})
    return montados, sin_montar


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


def comprobar_ruta(ruta, bloques=''):
    """Qué hay en la carpeta de datos (y en la de bloques, si es otra): cadenas, espacio, dueño, tipo de disco."""
    uid = os.getuid()
    r = {'ruta': ruta, 'existe': os.path.isdir(ruta), 'avisos': [], 'cadenas': {}}
    if not r['existe']:
        padre = ruta
        while padre != '/' and not os.path.isdir(padre):
            padre = os.path.dirname(padre)
        r['libre_gb'] = libre_gb(padre)
        r['montaje'] = False
        r['avisos'].append('La carpeta no existe: se creará al instalar (en el disco de %s).' % padre)
        return r
    r['montaje'] = os.path.ismount(ruta)
    r['fs'] = comando(['findmnt', '-no', 'FSTYPE', '-T', ruta]).strip()
    r['libre_gb'] = libre_gb(ruta)
    r['escribible'] = os.access(ruta, os.W_OK)
    if r['fs'] in FS_RED:
        r['avisos'].append('Esta carpeta está en un disco de red (%s): las bases de datos de Bitcoin, electrs y Monero '
                           'pueden corromperse o ir muy lentas ahí. Usa un disco local y deja en el NAS solo los bloques.' % r['fs'])
    if not r['montaje']:
        r['avisos'].append('No es un punto de montaje: las cadenas irán al disco del sistema.')

    ajenas = []

    def dueno(p):
        try:
            if os.stat(p).st_uid != uid:
                ajenas.append(os.path.relpath(p, ruta))
        except OSError:
            pass

    c = r['cadenas']
    btc = os.path.join(ruta, 'Bitcoin')
    if os.path.isdir(os.path.join(btc, 'chainstate')):
        conf = leer_claves(os.path.join(btc, 'bitcoin.conf'), ('blocksdir', 'txindex'))
        dir_bloques = bloques or conf.get('blocksdir') or btc
        blk = os.path.join(dir_bloques, 'blocks')
        n = 0
        try:
            n = sum(1 for e in os.scandir(blk) if e.name.startswith('blk') and e.name.endswith('.dat'))
        except OSError:
            pass
        c['bitcoin'] = {
            'chainstate_gb': round(tamano(os.path.join(btc, 'chainstate')) / 1e9, 1),
            'bloques_archivos': n, 'bloques_dir': dir_bloques if dir_bloques != btc else '',
            'blocksdir_conf': conf.get('blocksdir', ''),
            'txindex': os.path.isdir(os.path.join(btc, 'indexes', 'txindex')),
            'actualizado': fecha(os.path.join(btc, 'chainstate')),
            'onion': os.path.exists(os.path.join(btc, 'onion_v3_private_key')),
        }
        if n == 0:
            r['avisos'].append('Hay chainstate de Bitcoin pero no encuentro sus bloques en %s. Sin ellos Bitcoin no arranca: '
                               'elige abajo dónde están.' % blk)
        dueno(btc)
    edb = os.path.join(ruta, 'electrs-db')
    if os.path.isdir(edb) and os.listdir(edb):
        c['electrs'] = {'gb': round(tamano(edb) / 1e9, 1), 'actualizado': fecha(edb)}
        dueno(edb)
    mdb = os.path.join(ruta, 'Monero', 'lmdb', 'data.mdb')
    if os.path.isfile(mdb):
        conf = leer_claves(os.path.join(ruta, 'Monero', 'bitmonero.conf'), ('prune-blockchain',))
        podada = conf.get('prune-blockchain')
        c['monero'] = {'gb': round(os.path.getsize(mdb) / 1e9, 1), 'actualizado': fecha(mdb),
                       'podada': None if podada is None else podada == '1',
                       'pares': os.path.exists(os.path.join(ruta, 'Monero', 'p2pstate.bin'))}
        dueno(os.path.join(ruta, 'Monero'))
    if ajenas:
        r['avisos'].append('Estas carpetas son de otro usuario: %s. Al instalar se cambiará su dueño a %s '
                           '(en un contenedor LXC, cámbialo desde el host).' % (', '.join(ajenas), os.environ.get('USER', 'tu usuario')))
    r['ajenas'] = ajenas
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
        raise Error('La carpeta de datos tiene que ser una ruta absoluta sin espacios (p. ej. /mnt/Blockchain).')
    c['DATA_DIR'] = data

    uuid = str(d.get('DATA_DISCO_UUID', '')).strip()
    if uuid:
        if contenedor:
            raise Error('En un contenedor LXC el disco se monta desde el host de Proxmox.')
        if not re.match(r'^[A-Fa-f0-9-]{8,36}$', uuid) or uuid not in {x['uuid'] for x in discos()[1]}:
            raise Error('El disco elegido para montar ya no está o ya está montado. Recarga la página.')
    c['DATA_DISCO_UUID'] = uuid

    modo = d.get('bloques_modo', 'datos')
    c['BITCOIN_BLOCKSDIR'] = ''
    for k in ('NAS_TIPO', 'NAS_SERVIDOR', 'NAS_RECURSO', 'NAS_PUNTO', 'NAS_USUARIO', 'NAS_DOMINIO'):
        c[k] = ''
    secretos = {}
    if modo == 'carpeta':
        b = str(d.get('BITCOIN_BLOCKSDIR', '')).strip().rstrip('/')
        if not ruta_ok(b):
            raise Error('La carpeta de los bloques tiene que ser una ruta absoluta sin espacios.')
        if b == data or b.startswith(data + '/Bitcoin'):
            raise Error('Si los bloques van en la carpeta de datos, elige «En la carpeta de datos».')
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
        if not ruta_ok(punto) or punto == data or punto.startswith(data + '/') or data.startswith(punto + '/'):
            raise Error('El punto de montaje del NAS tiene que ser una ruta propia, fuera de la carpeta de datos.')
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
                    ruta = str(d.get('ruta', '')).strip().rstrip('/')
                    bloques = str(d.get('bloques', '')).strip().rstrip('/')
                    if not ruta_ok(ruta) or (bloques and not ruta_ok(bloques)):
                        raise Error('Pon una ruta absoluta sin espacios.')
                    return self.enviar(200, comprobar_ruta(ruta, bloques))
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
                    self.enviar(200, {'ok': True})
                    threading.Timer(1.0, cfg['parar'], args=(0,)).start()
                    return None
                if self.path == '/api/cancelar':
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
    montados, sin_montar = discos()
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
        'admin': os.path.exists(ADMIN_HASH),
        'nas_clave': bool(leer_conf(SECRETOS).get('NAS_SMB_PASS')),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--repo', required=True)
    ap.add_argument('--ip', default='')
    ap.add_argument('--puerto', type=int, default=8099)
    a = ap.parse_args()

    if os.geteuid() == 0:
        sys.exit('Ejecútalo con tu usuario normal, no como root.')
    escucha = a.ip or '127.0.0.1'
    cfg = {
        'repo': a.repo, 'ip': a.ip, 'codigo': secrets.token_urlsafe(18),
        'conf': os.path.join(a.repo, 'nodo.conf'), 'ejemplo': os.path.join(a.repo, 'nodo.conf.example'),
        'contenedor': en_contenedor(), 'hecho': False, 'cerrojo': threading.Lock(), 'salida': 1,
    }
    try:
        srv = Servidor((escucha, a.puerto), crear_manejador(cfg))
    except OSError as e:
        sys.exit('No se pudo abrir el puerto %d en %s: %s' % (a.puerto, escucha, e.strerror or e))

    def parar(codigo):
        cfg['salida'] = codigo
        srv.shutdown()
    cfg['parar'] = parar

    url = 'http://%s:%d/?c=%s' % (escucha, a.puerto, cfg['codigo'])
    print('\n    Abre esta dirección en el navegador de un ordenador de tu red local:\n\n        %s\n' % url)
    print('    (el código solo vale para esta sesión; Ctrl+C para cancelar)\n', flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        cfg['salida'] = 3
    srv.server_close()
    sys.exit(cfg['salida'])


if __name__ == '__main__':
    main()
