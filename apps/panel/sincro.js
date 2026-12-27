// Barras de sincronización de los nodos, para la página de estado y la de admin.
//   SINCRO.btc(clave, nodo, alturaRef)   Bitcoin Core o Knots (getblockchaininfo del panel)
//   SINCRO.xmr(clave, monero)            Monero (get_info)
//   SINCRO.eth(clave, reth, nimbus)      Ethereum (estado del agente del LXC)
//   SINCRO.html(s)                       la barra con su texto
// Cada función devuelve { estado: ok|sync|espera|mal, fase, texto, pct, resta } o null si no hay datos.
// «resta» (segundos) se calcula con la velocidad de los últimos minutos, en el navegador.
(() => {
  if (window.I18N) I18N.add({
    'Sincronizado': 'Synced', 'Buscando conexiones…': 'Looking for peers…', 'Buscando nodos…': 'Looking for nodes…',
    'Cabeceras': 'Headers', 'Bloques': 'Blocks', 'Comprobando cabeceras': 'Checking headers', '{h} de {t}': '{h} of {t}', 'bloque {b} de {h}': 'block {b} of {h}', 'Etapa {s}': 'Stage {s}', 'quedan ~{t}': '~{t} left', 'calculando el tiempo…': 'estimating time…', 'aún sin estimación del tiempo': 'no time estimate yet',
    'Esperando a Nimbus (la capa de consenso)…': 'Waiting for Nimbus (the consensus layer)…', 'descargando las cabeceras (hacia atrás); el porcentaje sale al terminar esta etapa': 'downloading headers (backwards); the percentage shows when this stage ends',
    'cabeceras: bajando hacia atrás, van por el bloque {b} (desde el {t})': 'headers: going backwards, at block {b} (from {t})',
    'todas las cabeceras descargadas ({t}); guardándolas en disco antes de la etapa Bodies': 'all headers downloaded ({t}); writing them to disk before the Bodies stage',
    'Nimbus: faltan {n} slots': 'Nimbus: {n} slots behind', 'Nimbus sin conexión con Reth': 'Nimbus not connected to Reth',
    'Reth no contesta': 'Reth is not responding', 'sin datos': 'no data', '{d} d {h} h': '{d} d {h} h', '{h} h {m} min': '{h} h {m} min', '{m} min': '{m} min',
  });
  const tr = (s, v) => (window.t ? t(s, v) : s.replace(/\{(\w+)\}/g, (_, k) => v[k]));
  const num = (n) => n == null ? '—' : Number(n).toLocaleString(window.I18N ? I18N.locale : undefined);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Velocidad: muestras de los últimos 20 min de cada nodo y fase
  const hist = {};
  function resta(clave, pct) {
    const now = Date.now(), h = (hist[clave] = hist[clave] || []);
    if (!h.length || now - h[h.length - 1].t > 4000) h.push({ t: now, p: pct });
    while (h.length > 2 && now - h[0].t > 20 * 60 * 1000) h.shift();
    const a = h[0];
    // Por debajo del 2 % no se estima: al principio (bloques de 2009–2011, casi sin transacciones) el
    // porcentaje, que cuenta transacciones, apenas se mueve y el cálculo sale de cientos de días
    if (pct < 2 || h.length < 3 || now - a.t < 90 * 1000 || pct <= a.p) return null;
    return Math.round((100 - pct) / ((pct - a.p) / (now - a.t)) / 1000);
  }
  function durTxt(s) {
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.max(1, Math.round((s % 3600) / 60));
    return d ? tr('{d} d {h} h', { d, h }) : h ? tr('{h} h {m} min', { h, m }) : tr('{m} min', { m });
  }
  const pc = (x) => Math.max(0, Math.min(100, x));

  function btc(clave, n, ref) {
    if (!n || n.error || n.blocks == null) return null;
    const alto = Math.max(n.headers || 0, ref || 0, n.peerHeight || 0, n.presync || 0);
    // Al llegar un bloque nuevo, las cabeceras van uno o dos por delante unos segundos: sigue contando como al día
    if (!n.ibd && n.blocks >= n.headers - 2 && n.headers >= alto - 2) return { estado: 'ok', texto: tr('Sincronizado'), pct: 100 };
    if (n.peers && n.peers.total === 0) return { estado: 'espera', texto: tr('Buscando conexiones…'), pct: pc((n.progress || 0) * 100) };
    // 1ª pasada de las cabeceras: solo se comprueba su trabajo, aún no se guardan (headers sigue en 0)
    if (n.presync > n.headers && n.headers < alto - 6) {
      const p = pc(n.presync / alto * 100);
      return { estado: 'sync', fase: tr('Comprobando cabeceras'), texto: tr('{h} de {t}', { h: num(n.presync), t: num(alto) }), pct: p, resta: resta(`${clave}:p`, p) };
    }
    if (n.headers < alto - 6) {
      const p = pc(n.headers / alto * 100);
      return { estado: 'sync', fase: tr('Cabeceras'), texto: tr('{h} de {t}', { h: num(n.headers), t: num(alto) }), pct: p, resta: resta(`${clave}:h`, p) };
    }
    const p = pc((n.progress || 0) * 100);
    return { estado: 'sync', fase: tr('Bloques'), texto: tr('bloque {b} de {h}', { b: num(n.blocks), h: num(n.headers) }), pct: p, resta: resta(`${clave}:b`, p) };
  }

  function xmr(clave, x) {
    if (!x || x.error || x.height == null) return null;
    const meta = Math.max(x.target || 0, x.height);
    if (x.synchronized && x.height >= meta - 1) return { estado: 'ok', texto: tr('Sincronizado'), pct: 100 };
    if (!x.target || (x.out === 0 && x.in === 0)) return { estado: 'espera', texto: tr('Buscando nodos…'), pct: meta ? pc(x.height / meta * 100) : 0 };
    const p = pc(x.height / meta * 100);
    return { estado: 'sync', fase: tr('Bloques'), texto: tr('bloque {b} de {h}', { b: num(x.height), h: num(meta) }), pct: p, resta: resta(`${clave}:b`, p) };
  }

  // Orden en que Reth ejecuta sus etapas (eth_syncing las da por orden alfabético)
  const ORDEN_RETH = ['Era', 'Headers', 'Bodies', 'SenderRecovery', 'Execution', 'PruneSenderRecovery', 'MerkleUnwind', 'AccountHashing',
    'StorageHashing', 'MerkleExecute', 'TransactionLookup', 'IndexStorageHistory', 'IndexAccountHistory', 'Prune', 'Finish'];
  const pos = (nm) => { const i = ORDEN_RETH.indexOf(nm); return i < 0 ? 99 : i; };

  function eth(clave, r, n) {
    if (!r) return null;
    if (r.error) return { estado: 'mal', texto: tr('Reth no contesta'), pct: 0 };
    const s = r.syncing;
    if (s && Array.isArray(s.stages)) s.stages = [...s.stages].sort((a, b) => pos(a && a.name) - pos(b && b.name));
    // Reth no siempre da el bloque objetivo (highestBlock = 0): cuando la etapa Headers ha terminado, su altura lo es
    if (s && !s.highest && Array.isArray(s.stages)) {
      const h = s.stages.find((x) => x && x.name === 'Headers');
      if (h && h.block > 0) s.highest = h.block;
    }
    if (!s) {
      if (n && n.elOffline) return { estado: 'espera', texto: tr('Nimbus sin conexión con Reth'), pct: 100 };
      if (n && n.isSyncing && n.syncDistance > 0) return { estado: 'sync', texto: tr('Nimbus: faltan {n} slots', { n: num(n.syncDistance) }), pct: 99 };
      return { estado: 'ok', texto: tr('Sincronizado'), pct: 100 };
    }
    if (!s.highest) {
      // Sin objetivo todavía: o Nimbus aún no está al día, o Reth está bajando las cabeceras (lo hace hacia
      // atrás, desde el último bloque, y hasta terminar esa etapa no dice su objetivo ni su avance)
      // (la etapa Era solo importa archivos ERA si se activa con --era.enable, que aquí no se usa)
      const cur0 = (s.stages || []).find((x) => x && x.name && x.name !== 'Era' && !x.block);
      // El agente del LXC saca del log de Reth hasta dónde ha bajado (cabeceras: { tope, hasta })
      const cab = r.cabeceras;
      if (cab && cab.tope && cab.hasta != null && (!cur0 || cur0.name === 'Headers')) {
        const p = pc((cab.tope - cab.hasta) / cab.tope * 100);
        if (cab.hasta <= 1) return { estado: 'sync', fase: tr('Etapa {s}', { s: 'Headers' }), texto: tr('todas las cabeceras descargadas ({t}); guardándolas en disco antes de la etapa Bodies', { t: num(cab.tope) }), pct: 100 };
        return { estado: 'sync', fase: tr('Etapa {s}', { s: 'Headers' }), texto: tr('cabeceras: bajando hacia atrás, van por el bloque {b} (desde el {t})', { b: num(cab.hasta), t: num(cab.tope) }), pct: p, resta: resta(`${clave}:cab`, p) };
      }
      if (n && !n.error && !n.isSyncing && cur0) return { estado: 'sync', fase: tr('Etapa {s}', { s: cur0.name }), texto: tr('descargando las cabeceras (hacia atrás); el porcentaje sale al terminar esta etapa'), pct: 0 };
      return { estado: 'espera', texto: tr('Esperando a Nimbus (la capa de consenso)…'), pct: 0 };
    }
    // Reth sincroniza por etapas (cabeceras, cuerpos, ejecución…): el avance es la media de todas
    // La etapa Era (importar archivos ERA) no se usa aquí: ni cuenta para el avance ni es «la etapa actual»
    const st = (s.stages || []).filter((x) => x && x.name && x.name !== 'Era');
    const p = pc(st.length ? st.reduce((a, x) => a + Math.min(1, (x.block || 0) / s.highest), 0) / st.length * 100 : (s.current || 0) / s.highest * 100);
    const cur = st.find((x) => (x.block || 0) < s.highest);
    return { estado: 'sync', fase: cur ? tr('Etapa {s}', { s: cur.name }) : tr('Bloques'),
      texto: tr('bloque {b} de {h}', cur ? { b: num(cur.block), h: num(s.highest) } : { b: num(s.current), h: num(s.highest) }),
      pct: p, resta: resta(`${clave}:eth`, p) };
  }

  function html(s) {
    if (!s) return `<div class="sincro"><div class="sl"><span>${esc(tr('sin datos'))}</span></div></div>`;
    const der = s.estado === 'ok' ? '' : `${s.pct.toFixed(s.pct < 1 ? 3 : s.pct < 10 ? 2 : 1)} %${s.estado === 'sync' && s.pct < 99.95 ? ` · ${esc(s.resta ? tr('quedan ~{t}', { t: durTxt(s.resta) }) : tr(s.pct < 2 ? 'aún sin estimación del tiempo' : 'calculando el tiempo…'))}` : ''}`;
    return `<div class="sincro ${s.estado}"><div class="sl"><span>${s.fase ? `<b>${esc(s.fase)}</b> · ` : ''}${esc(s.texto)}</span><span class="sr">${der}</span></div>
      <div class="sb"><i style="width:${s.pct.toFixed(2)}%"></i></div></div>`;
  }

  // Estilo propio (las dos páginas tienen sus colores en variables CSS)
  const css = document.createElement('style');
  css.textContent = `.sincro{margin:6px 0 2px;font-size:12.5px}.sincro .sl{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;color:var(--muted,#8b94a3)}
.sincro .sl b{color:var(--text,#e6e9ee);font-weight:600}.sincro .sr{font-variant-numeric:tabular-nums;white-space:nowrap}
.sincro .sb{height:7px;border-radius:4px;background:var(--line,#262d38);overflow:hidden;margin-top:5px}
.sincro .sb i{display:block;height:100%;border-radius:4px;background:var(--info,#58a6ff);transition:width .8s ease}
.sincro.ok .sb i{background:var(--ok,#3fb950)}.sincro.espera .sb i{background:var(--warn,#d29922)}.sincro.mal .sb i{background:var(--bad,#f85149)}
.sincro.sync .sb i{background-image:linear-gradient(90deg,transparent,rgb(255 255 255/.18),transparent);background-size:60px 100%;background-repeat:no-repeat;animation:sincro 1.6s linear infinite}
@keyframes sincro{from{background-position:-60px 0}to{background-position:calc(100% + 60px) 0}}
@media (prefers-reduced-motion:reduce){.sincro .sb i{animation:none;transition:none}}`;
  document.head.appendChild(css);

  // ---------- Icono de Nym en la cabecera: verde si el nodo sale a internet por un nodo de salida de Nym ----------
  if (window.I18N) I18N.add({
    'Conectado por Nym': 'Connected via Nym', 'IP de salida': 'Exit IP', 'Nodo': 'Node', 'Red': 'Network', 'Rendimiento': 'Performance',
    'Comprobado {t}': 'Checked {t}', 'hace {n} min': '{n} min ago', 'ahora mismo': 'just now',
    'Knots por internet y Monero si sincroniza por internet salen con la IP del nodo; Ethereum, con la de su LXC. Tor va por dentro.': 'Knots over the internet and Monero when syncing over the internet use the node\'s IP; Ethereum uses its LXC\'s. Tor runs inside it.',
    'Nym: no todo sale por Nym': 'Nym: not everything goes through Nym', 'Nodo (este LXC)': 'Node (this LXC)', 'Ethereum (LXC aparte)': 'Ethereum (separate LXC)',
    'comprobando su IP de salida…': 'checking its exit IP…', 'no se ha podido comprobar': 'could not check', 'NO sale por Nym': 'NOT going through Nym', 'Proveedor': 'Provider',
  });
  const bandera = (cc) => /^[A-Z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc].map((c) => 0x1F1E6 + c.charCodeAt(0) - 65)) : '';
  function nym(el, n) {
    if (!el) return;
    const e = n && n.eth;   // LXC de Ethereum (si está)
    if (!n || (!n.usa && !(e && e.usa))) { el.hidden = true; el.innerHTML = ''; return; }
    const pais = (cc) => { try { return cc ? new Intl.DisplayNames([window.I18N ? I18N.locale : 'es-ES'], { type: 'region' }).of(cc) : ''; } catch { return cc || ''; } };
    const fila = (k, v) => v == null || v === '' ? '' : `<span>${esc(tr(k))}</span><span>${esc(v)}</span>`;
    const bloque = (titulo, x) => {
      if (!x) return '';
      if (x.pendiente) return `<span class="nymico-s">${esc(titulo)}</span><span class="nymico-p">${esc(tr('comprobando su IP de salida…'))}${x.ip ? ` · ${esc(x.ip)}` : ''}</span>`;
      if (x.error) return `<span class="nymico-s">${esc(titulo)}</span><span class="nymico-w">${esc(tr('no se ha podido comprobar'))}: ${esc(x.error)}</span>`;
      if (!x.usa) return `<span class="nymico-s">${esc(titulo)}</span><span class="nymico-w">${esc(tr('NO sale por Nym'))}</span>
        <span class="nymico-kv">${fila('IP de salida', x.ip)}${fila('Proveedor', x.proveedor)}</span>`;
      return `<span class="nymico-s">${esc(titulo)}</span>${x.nombre ? `<span class="nymico-n">${esc(x.nombre)}</span>` : ''}
        <span class="nymico-l">${esc(bandera(x.codigo))} ${esc([x.ciudad, pais(x.codigo)].filter(Boolean).join(', '))}</span>
        <span class="nymico-kv">${fila('IP de salida', x.ip)}${fila('Nodo', [x.id, x.host].filter((v) => v != null && v !== '').join(' · '))}${fila('Red', x.red)}${fila('Rendimiento', x.rendimiento != null ? `${x.rendimiento} %` : null)}</span>`;
    };
    const todo = n.usa && (!e || e.usa || e.pendiente);
    const min = n.comprobado ? Math.round((Date.now() / 1000 - n.comprobado) / 60) : null;
    el.hidden = false;
    el.classList.toggle('aviso', !todo);
    el.innerHTML = `<span class="nymico-b" tabindex="0" aria-label="${esc(tr(todo ? 'Conectado por Nym' : 'Nym: no todo sale por Nym'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5 4 6v6c0 4.6 3.4 8.6 8 9.5 4.6-.9 8-4.9 8-9.5V6z"/><path d="M8.5 15.5v-7l7 7v-7"/></svg>Nym</span>
      <span class="nymico-t" role="tooltip"><b>${esc(tr(todo ? 'Conectado por Nym' : 'Nym: no todo sale por Nym'))}</b>
        ${bloque(tr('Nodo (este LXC)'), n)}${e ? bloque(tr('Ethereum (LXC aparte)'), e) : ''}
        <span class="nymico-p">${esc(tr('Knots por internet y Monero si sincroniza por internet salen con la IP del nodo; Ethereum, con la de su LXC. Tor va por dentro.'))}</span>
        <span class="nymico-p">${esc(tr('Comprobado {t}', { t: min == null ? '—' : min < 1 ? tr('ahora mismo') : tr('hace {n} min', { n: min }) }))}</span></span>`;
  }
  css.textContent += `
.nymico{position:relative;display:inline-flex;align-items:center}
.nymico-b{display:inline-flex;align-items:center;gap:5px;padding:4px 9px 4px 7px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ok,#3fb950) 60%,transparent);
  background:color-mix(in srgb,var(--ok,#3fb950) 14%,transparent);color:var(--ok,#3fb950);font-size:12px;font-weight:700;cursor:default;outline:none}
.nymico-b svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.nymico.aviso .nymico-b{color:var(--warn,#d29922);border-color:color-mix(in srgb,var(--warn,#d29922) 60%,transparent);background:color-mix(in srgb,var(--warn,#d29922) 14%,transparent)}
.nymico-s{margin-top:6px;padding-top:6px;border-top:1px solid var(--line,#262d38);color:var(--muted,#8b94a3);font-size:11.5px;text-transform:uppercase;letter-spacing:.4px}
.nymico-w{color:var(--warn,#d29922);font-weight:600}
.nymico-b:focus-visible{box-shadow:0 0 0 2px color-mix(in srgb,var(--ok,#3fb950) 50%,transparent)}
.nymico-t{position:absolute;top:calc(100% + 8px);right:0;z-index:50;width:min(330px,88vw);display:none;flex-direction:column;gap:4px;padding:11px 13px;border-radius:10px;
  background:var(--panel,#161b22);border:1px solid var(--line,#262d38);box-shadow:0 12px 30px -10px rgb(0 0 0/.6);color:var(--text,#e6e9ee);font-size:12.5px;font-weight:400;text-align:left}
.nymico:hover .nymico-t,.nymico-b:focus+.nymico-t{display:flex}
.nymico-t b{color:var(--ok,#3fb950);font-size:12.5px}.nymico-n{font-size:15px;font-weight:650}.nymico-l{color:var(--muted,#8b94a3)}
.nymico-kv{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin-top:4px}.nymico-kv span:nth-child(odd){color:var(--muted,#8b94a3)}
.nymico-kv span:nth-child(even){word-break:break-all;font-variant-numeric:tabular-nums}.nymico-p{color:var(--dim,#5d6675);font-size:11.5px;margin-top:2px}`;

  window.SINCRO = { btc, xmr, eth, html, nym, durTxt };
})();
