// Idioma del panel: español (por defecto) o inglés. Lo comparten todas las páginas.
// - El idioma se guarda en el navegador (localStorage "nodo-lang"); la primera vez se toma del navegador.
// - Los textos se escriben en español y se traducen buscándolos en un diccionario español → inglés:
//     I18N.add({ 'Texto en español': 'English text', 'Bloque {n}': 'Block {n}' })   (cada página añade el suyo)
//     t('Bloque {n}', { n: 5 })        → texto traducido, con {variables} sustituidas
//     <b data-i18n>Texto</b>           → su contenido (HTML) se traduce al cargar y al cambiar de idioma
//     <input data-i18n-attr="placeholder,title" …> → esos atributos se traducen
//   Si una frase no está en el diccionario se queda en español.
// - <select class="lang-sel"> en la cabecera: se rellena solo con ES / EN.
// - Al cambiar de idioma se lanza el evento "langchange" en window: la página vuelve a pintar lo dinámico.
(function () {
  const KEY = 'nodo-lang';
  let lang;
  try { lang = localStorage.getItem(KEY); } catch { lang = null; }
  if (lang !== 'es' && lang !== 'en') lang = /^es\b/i.test(navigator.language || 'es') ? 'es' : 'en';
  const EN = {};
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

  function t(s, vars) {
    let r = lang === 'en' ? (EN[s] ?? EN[norm(s)] ?? s) : s;
    if (vars) r = r.replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
    return r;
  }

  function apply(root = document) {
    document.documentElement.lang = lang;
    root.querySelectorAll('[data-i18n]').forEach((el) => {
      if (el.dataset.i18nEs === undefined) el.dataset.i18nEs = el.innerHTML;
      el.innerHTML = t(norm(el.dataset.i18nEs));
    });
    root.querySelectorAll('[data-i18n-attr]').forEach((el) => {
      for (const a of el.dataset.i18nAttr.split(',').map((x) => x.trim()).filter(Boolean)) {
        const k = `i18nEs${a.replace(/(^|-)(\w)/g, (m, d, c) => c.toUpperCase())}`;
        if (el.dataset[k] === undefined) el.dataset[k] = el.getAttribute(a) || '';
        el.setAttribute(a, t(el.dataset[k]));
      }
    });
    document.querySelectorAll('select.lang-sel').forEach((sel) => {
      if (!sel.options.length) {
        sel.innerHTML = '<option value="es">ES</option><option value="en">EN</option>';
        sel.title = 'Idioma / Language';
        sel.setAttribute('aria-label', 'Idioma / Language');
        sel.addEventListener('change', () => set(sel.value));
      }
      sel.value = lang;
    });
  }

  function set(l) {
    if (l !== 'es' && l !== 'en' || l === lang) return;
    lang = l;
    try { localStorage.setItem(KEY, l); } catch { /* sin almacenamiento: solo esta página */ }
    apply();
    window.dispatchEvent(new Event('langchange'));
  }

  // Textos comunes (cabecera y navegación)
  Object.assign(EN, {
    'Panel de nodos': 'Node panel',
    'Estado': 'Status', 'Precios': 'Prices', 'Logs': 'Logs', 'Herramientas': 'Tools', 'Admin': 'Admin',
    'Explorador XMR ↗': 'XMR explorer ↗',
    'Explorador de Bitcoin (mempool)': 'Bitcoin explorer (mempool)',
    'Explorador de bloques de Monero': 'Monero block explorer',
    'Cargando…': 'Loading…',
  });

  window.I18N = {
    get lang() { return lang; },
    get locale() { return lang === 'en' ? 'en-GB' : 'es-ES'; },
    add(dict) { for (const [k, v] of Object.entries(dict)) EN[norm(k)] = v; },
    t, apply, set,
  };
  window.t = t;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => apply());
  else apply();
})();
