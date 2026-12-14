// The browser/frame adapter is the only module in client/ that builds HTML frame markup.
// Native clients never evaluate browser globals at module load.

export interface VisualFrameTheme {
  colorScheme: 'light' | 'dark';
  surface0: string;
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
}

function escapeHtmlText(text: string): string {
  return text.replace(/[&<>"]/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;',
  );
}

export function buildVisualFrameHtml(
  theme: VisualFrameTheme,
  title: string,
  expanded = false,
): string {
  const safeTheme = JSON.stringify(theme);
  const safeTitle = escapeHtmlText(title || 'Visual');
  const safeExpanded = expanded ? 'true' : 'false';

  return `<!doctype html><html lang="en" style="color-scheme:${theme.colorScheme}"><head><meta charset="utf-8"><meta name="color-scheme" content="${theme.colorScheme}"><title>${safeTitle}</title><style>
:root {
  color-scheme: ${theme.colorScheme};
  --surface0: ${theme.surface0};
  --surface1: ${theme.surface1};
  --surface2: ${theme.surface2};
  --border: ${theme.border};
  --foreground: ${theme.foreground};
  --muted: ${theme.foregroundMuted};
  --accent: ${theme.accent};
  --scrollbar-thumb: ${theme.border};
  --scrollbar-track: transparent;
  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}
@supports not (scrollbar-color: auto) {
  html, body, #viewport { scrollbar-width: auto; }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 999px; }
  ::-webkit-scrollbar-track { background: transparent; }
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  ${expanded ? 'height: 100%;' : 'min-height: 100%;'}
  background: var(--surface0);
  color: var(--foreground);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}
body {
  display: flex;
  flex-direction: column;
  ${expanded ? 'overflow: hidden;' : 'overflow-x: auto; overflow-y: hidden;'}
}
#viewport {
  width: 100%;
  ${expanded ? 'flex: 1; height: 100%; overflow: auto;' : 'overflow-x: auto; overflow-y: visible;'}
  display: flex;
  align-items: ${expanded ? 'center' : 'flex-start'};
  justify-content: center;
  padding: ${expanded ? '20px' : '16px'};
  touch-action: pan-x pan-y;
}
figure#stage {
  margin: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 40px;
}
#content {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  transform-origin: top center;
}
#content.format-latex {
  overflow-x: auto;
  padding: 6px 4px;
}
#content.format-latex .katex-display {
  margin: 0.25em 0;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 2px 0;
}
#content.format-latex .katex {
  color: var(--foreground);
  font-size: 1.15em;
}
#content:not(.format-latex) svg {
  max-width: 100%;
  height: auto;
  display: block;
}
#content:not(.format-latex).zoomed svg {
  max-width: none;
}
#infographic-mount {
  width: 100%;
  min-height: 120px;
  display: flex;
  align-items: center;
  justify-content: center;
}
#infographic-mount svg {
  width: 100%;
  height: auto;
  display: block;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
#status {
  color: var(--muted);
  font-size: 13px;
  padding: 18px 8px;
  text-align: center;
}
#error {
  display: none;
  width: 100%;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--surface1);
  border: 1px solid var(--border);
  color: var(--foreground);
  font-size: 13px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}
</style></head><body><div id="viewport"><figure id="stage"><figcaption id="caption" class="sr-only">${safeTitle}</figcaption><div id="status"></div><div id="error" role="alert"></div><div id="content"></div></figure></div><script>
(function(){
  var theme = ${safeTheme};
  var expanded = ${safeExpanded};
  var viewport = document.getElementById('viewport');
  var contentEl = document.getElementById('content');
  var captionEl = document.getElementById('caption');
  var statusEl = document.getElementById('status');
  var errorEl = document.getElementById('error');

  var loadedEngines = {};
  var incomingRuntimes = {};
  var currentPayload = null;
  var currentScale = 1;
  var renderSeq = 0;
  var activeInfographic = null;
  var lastHeight = 0;
  var baseSvgWidth = 0;
  var baseSvgHeight = 0;

  function post(msg) {
    try { window.parent.postMessage(msg, '*'); } catch (_e) {}
  }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function concatChunks(chunks) {
    var total = 0;
    for (var i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < chunks.length; j++) {
      out.set(chunks[j], off);
      off += chunks[j].byteLength;
    }
    return out;
  }

  function decodeRuntimeBytes(bytes, encoding) {
    if (encoding !== 'gzip') {
      return Promise.resolve(new TextDecoder('utf-8').decode(bytes));
    }
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('NO_DECOMPRESSION_STREAM'));
    }
    var ds = new DecompressionStream('gzip');
    var stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Response(stream).text();
  }

  function applyThemeVars(t) {
    theme = t || theme;
    var root = document.documentElement;
    root.style.colorScheme = theme.colorScheme;
    root.style.setProperty('--surface0', theme.surface0);
    root.style.setProperty('--surface1', theme.surface1);
    root.style.setProperty('--surface2', theme.surface2);
    root.style.setProperty('--border', theme.border);
    root.style.setProperty('--foreground', theme.foreground);
    root.style.setProperty('--muted', theme.foregroundMuted);
    root.style.setProperty('--accent', theme.accent);
    root.style.setProperty('--scrollbar-thumb', theme.border);
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', theme.colorScheme);
  }

  function reportHeight() {
    if (expanded) return;
    var h = Math.ceil(document.getElementById('viewport').scrollHeight);
    if (h < 60) h = 60;
    if (Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      post({ type: 'height', height: h });
    }
  }

  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function() { reportHeight(); });
    ro.observe(document.getElementById('stage'));
  }

  function showError(msg) {
    statusEl.textContent = '';
    errorEl.textContent = String(msg || 'Render error');
    errorEl.style.display = 'block';
    contentEl.textContent = '';
    reportHeight();
    post({ type: 'render-error', message: String(msg || 'Render error') });
  }

  function clearError() {
    errorEl.style.display = 'none';
    errorEl.textContent = '';
  }

  var BLOCKED_TAGS = {
    script:1, iframe:1, object:1, embed:1, applet:1, foreignobject:1,
    audio:1, video:1, link:1, meta:1, base:1, form:1, input:1,
    button:1, textarea:1, select:1
  };
  var SAFE_IMG_DATA = /^data:image\\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\\s]+$/i;

  function sanitizeCss(css) {
    return String(css || '')
      .replace(/@import\\b[^;]*(;|$)/gi, '')
      .replace(/expression\\s*\\([^)]*\\)/gi, '')
      .replace(/(?:javascript|vbscript)\\s*:/gi, '')
      .replace(/behavior\\s*:[^;]*(;|$)/gi, '')
      .replace(/-moz-binding\\s*:[^;]*(;|$)/gi, '')
      .replace(/url\\(\\s*(['"]?)\\s*(?!#)([^)]+)\\1\\s*\\)/gi, '');
  }

  function sanitizeSvgNode(root) {
    var stack = [root];
    while (stack.length) {
      var node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      var tag = (node.localName || node.tagName || '').toLowerCase();
      if (BLOCKED_TAGS[tag]) {
        if (node.parentNode) node.parentNode.removeChild(node);
        continue;
      }
      if (tag === 'animate' || tag === 'set') {
        var an = (node.getAttribute('attributeName') || '').toLowerCase();
        if (an === 'href' || an === 'xlink:href' || an.indexOf('on') === 0) {
          if (node.parentNode) node.parentNode.removeChild(node);
          continue;
        }
      }
      if (tag === 'style') {
        node.textContent = sanitizeCss(node.textContent || '');
      }
      var attrs = Array.prototype.slice.call(node.attributes || []);
      for (var i = 0; i < attrs.length; i++) {
        var a = attrs[i];
        var name = a.name.toLowerCase();
        var val = (a.value || '').trim();
        if (name.indexOf('on') === 0) {
          node.removeAttribute(a.name);
        } else if (name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction') {
          if (!(val.charAt(0) === '#' || SAFE_IMG_DATA.test(val))) {
            node.removeAttribute(a.name);
          }
        } else if (name === 'style') {
          node.setAttribute('style', sanitizeCss(val));
        }
      }
      var children = Array.prototype.slice.call(node.childNodes || []);
      for (var c = 0; c < children.length; c++) {
        if (children[c].nodeType === 8) node.removeChild(children[c]);
        else if (children[c].nodeType === 1) stack.push(children[c]);
      }
    }
    return root;
  }

  function parseAndSanitizeSvg(svgText, accessibleLabel) {
    var normalized = String(svgText || '').trim().replace(/^<svg\\b([^>]*)>/i, function(full, attrs) {
      if (/\\bxmlns\\s*=/i.test(attrs)) return full;
      return '<svg xmlns="http://www.w3.org/2000/svg"' + attrs + '>';
    });
    var parser = new DOMParser();
    var doc = parser.parseFromString(normalized, 'image/svg+xml');
    var parseErr = doc.querySelector('parsererror');
    var svg = doc.documentElement;
    if (parseErr || !svg || (svg.localName || '').toLowerCase() !== 'svg') {
      throw new Error('Malformed SVG markup');
    }
    sanitizeSvgNode(svg);
    if (!svg.getAttribute('viewBox')) {
      var w = parseFloat(svg.getAttribute('width') || '');
      var h = parseFloat(svg.getAttribute('height') || '');
      if (isFinite(w) && isFinite(h) && w > 0 && h > 0) {
        svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      }
    }
    svg.setAttribute('role', 'img');
    if (accessibleLabel && !svg.getAttribute('aria-label')) {
      svg.setAttribute('aria-label', accessibleLabel);
    }
    return document.importNode(svg, true);
  }

  function sanitizeKatexFragment(html) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(html, 'text/html');
    var stack = Array.prototype.slice.call(doc.body.childNodes || []);
    while (stack.length) {
      var node = stack.pop();
      if (!node) continue;
      if (node.nodeType === 8) {
        if (node.parentNode) node.parentNode.removeChild(node);
        continue;
      }
      if (node.nodeType !== 1) continue;
      var tag = (node.localName || node.tagName || '').toLowerCase();
      if (BLOCKED_TAGS[tag]) {
        if (node.parentNode) node.parentNode.removeChild(node);
        continue;
      }
      var attrs = Array.prototype.slice.call(node.attributes || []);
      for (var i = 0; i < attrs.length; i++) {
        var name = attrs[i].name.toLowerCase();
        var val = (attrs[i].value || '').trim();
        if (name.indexOf('on') === 0) {
          node.removeAttribute(attrs[i].name);
        } else if ((name === 'href' || name === 'xlink:href' || name === 'src') && /^\\s*(?:javascript|vbscript):/i.test(val)) {
          node.removeAttribute(attrs[i].name);
        } else if (name === 'style') {
          node.setAttribute('style', sanitizeCss(val));
        }
      }
      var kids = Array.prototype.slice.call(node.childNodes || []);
      for (var k = 0; k < kids.length; k++) stack.push(kids[k]);
    }
    var frag = document.createDocumentFragment();
    for (var child = doc.body.firstChild; child; child = child.nextSibling) {
      frag.appendChild(document.importNode(child, true));
    }
    return frag;
  }

  // Offline crisp vector icon library for AntV Infographic (zero network requests, zero CSP noise).
  var OFFLINE_ICONS = {
    check: '<path d="M20 6L9 17l-5-5"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/>',
    bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    chart: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/>',
    bulb: '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    sparkle: '<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z"/>',
    default: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>'
  };

  function pickOfflineIconSvg(name) {
    var key = String(name || '').toLowerCase();
    var body = OFFLINE_ICONS.default;
    var aliases = [
      ['check', /check|done|ok|success|verify|tick/],
      ['star', /star|award|trophy|medal|top|best/],
      ['rocket', /rocket|launch|deploy|fast|boost|ship/],
      ['bolt', /bolt|zap|flash|power|energy|speed/],
      ['chart', /chart|graph|trend|bar|metric|analytics|growth|pie/],
      ['shield', /shield|lock|secure|security|protect|guard|key/],
      ['code', /code|terminal|dev|api|script|bug|git/],
      ['cloud', /cloud|server|network|sync|upload|download/],
      ['database', /data|db|storage|sql|cache|table/],
      ['users', /user|team|people|group|person|account|customer/],
      ['clock', /clock|time|schedule|history|calendar|date|hour/],
      ['target', /target|goal|aim|focus|flag|milestone/],
      ['globe', /globe|web|world|earth|global|internet|lang/],
      ['layers', /layer|stack|arch|module|block|cube|box/],
      ['cpu', /cpu|chip|ai|bot|brain|model|compute|engine/],
      ['bulb', /bulb|idea|tip|light|think|plan|design/],
      ['settings', /setting|cog|gear|config|tool|wrench|build/],
      ['book', /book|doc|file|note|page|read|learn|guide/],
      ['search', /search|find|magnif|inspect|query|eye/],
      ['alert', /alert|warn|error|danger|bell|info/],
      ['sparkle', /spark|magic|auto|smart|gen/]
    ];
    for (var i = 0; i < aliases.length; i++) {
      if (aliases[i][1].test(key)) { body = OFFLINE_ICONS[aliases[i][0]]; break; }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
  }

  function registerInfographicOfflineIcons() {
    var api = window.AntVInfographic;
    if (!api) return;
    if (typeof api.getFonts === 'function' && typeof api.registerFont === 'function') {
      try {
        var fonts = api.getFonts() || [];
        for (var i = 0; i < fonts.length; i++) {
          var rawFamily = String(fonts[i].fontFamily || '').replace(/^["']|["']$/g, '');
          if (fonts[i] && typeof fonts[i] === 'object') {
            fonts[i].fontWeight = {};
            fonts[i].baseUrl = '';
          }
          api.registerFont({
            fontFamily: rawFamily,
            name: fonts[i].name || rawFamily,
            baseUrl: '',
            fontWeight: {}
          });
        }
      } catch (_e) {}
    }
    if (typeof api.setDefaultFont === 'function') {
      try {
        api.setDefaultFont('system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif');
      } catch (_e) {}
    }
    if (typeof api.registerResourceLoader !== 'function' || typeof api.loadSVGResource !== 'function') return;
    api.registerResourceLoader(function(cfg) {
      var data = cfg && cfg.data ? String(cfg.data) : '';
      if (data.trim().indexOf('<svg') === 0 || data.trim().indexOf('<symbol') === 0) {
        return api.loadSVGResource(data);
      }
      return api.loadSVGResource(pickOfflineIconSvg(data));
    });
  }

  function measureBaseSvg() {
    var svg = contentEl.querySelector('svg');
    baseSvgWidth = 0;
    baseSvgHeight = 0;
    if (!svg) return;
    var vb = svg.viewBox && svg.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      baseSvgWidth = vb.width;
      baseSvgHeight = vb.height;
    } else {
      var r = svg.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        baseSvgWidth = r.width;
        baseSvgHeight = r.height;
      }
    }
  }

  function applyZoom(scale) {
    currentScale = Math.max(0.5, Math.min(3, Number(scale) || 1));
    var svg = contentEl.querySelector('svg');
    if (currentPayload && currentPayload.format === 'latex') {
      contentEl.style.fontSize = Math.round(currentScale * 100) + '%';
      contentEl.classList.remove('zoomed');
    } else if (svg && svg.style && baseSvgWidth > 0) {
      var avail = Math.max(240, viewport.clientWidth - 32);
      if (Math.abs(currentScale - 1) < 0.01) {
        contentEl.classList.remove('zoomed');
        svg.style.maxWidth = '100%';
        if (currentPayload && currentPayload.format === 'svg') {
          var naturalW = Math.min(baseSvgWidth, avail);
          svg.style.width = Math.round(naturalW) + 'px';
          svg.style.height = 'auto';
        } else {
          svg.style.width = '';
          svg.style.height = '';
        }
      } else {
        contentEl.classList.add('zoomed');
        var targetBase = Math.min(baseSvgWidth, avail);
        var w = Math.round(targetBase * currentScale);
        svg.style.maxWidth = 'none';
        svg.style.width = w + 'px';
        if (baseSvgHeight > 0) {
          svg.style.height = Math.round(w * (baseSvgHeight / baseSvgWidth)) + 'px';
        }
      }
    }
    reportHeight();
  }

  function serializeRenderedSvg() {
    var svg = contentEl.querySelector('svg');
    if (!svg) return null;
    try {
      var clone = svg.cloneNode(true);
      if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      var text = new XMLSerializer().serializeToString(clone);
      return text.length <= 1500000 ? text : null;
    } catch (_e) {
      return null;
    }
  }

  function prepareInfographicInput(rawContent) {
    var trimmed = String(rawContent || '').trim();
    var isDark = theme.colorScheme === 'dark';
    var bgHex = theme.surface0 || (isDark ? '#17191c' : '#ffffff');
    if (trimmed.charAt(0) === '{') {
      try {
        var obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object') {
          if (!obj.theme) obj.theme = isDark ? 'dark' : 'light';
          obj.themeConfig = Object.assign(
            { colorBg: bgHex },
            isDark ? { base: { text: { fill: theme.foreground } } } : {},
            obj.themeConfig || {}
          );
          return obj;
        }
      } catch (_e) {
        // Fall through to DSL parser.
      }
    }
    // Check if the DSL already contains an explicit top-level theme block.
    if (/(?:^|\\n)[ \\t]*theme\\b/.test(trimmed)) {
      return trimmed;
    }
    return trimmed + '\\ntheme ' + (isDark ? 'dark' : 'light') + '\\n  colorBg ' + bgHex;
  }

  function destroyInfographic() {
    if (activeInfographic) {
      try { activeInfographic.destroy(); } catch (_e) {}
      activeInfographic = null;
    }
  }

  async function renderCurrent() {
    if (!currentPayload) return;
    var seq = ++renderSeq;
    var payload = currentPayload;
    clearError();
    destroyInfographic();
    contentEl.className = 'format-' + payload.format;
    contentEl.style.fontSize = '';
    captionEl.textContent = payload.title || payload.format;

    if (payload.format === 'svg') {
      statusEl.textContent = '';
      try {
        var svgNode = parseAndSanitizeSvg(payload.content || '', payload.title || 'SVG graphic');
        contentEl.textContent = '';
        contentEl.appendChild(svgNode);
        measureBaseSvg();
        applyZoom(currentScale);
        post({ type: 'rendered', hasSvg: true, svg: serializeRenderedSvg() });
        reportHeight();
      } catch (err) {
        showError(err && err.message ? err.message : String(err));
      }
      return;
    }

    if (payload.format === 'latex') {
      if (!loadedEngines['katex-css']) {
        statusEl.textContent = '';
        return;
      }
      statusEl.textContent = '';
      try {
        var frag = sanitizeKatexFragment(payload.renderedHtml || '');
        contentEl.textContent = '';
        contentEl.appendChild(frag);
        applyZoom(currentScale);
        post({ type: 'rendered', hasSvg: false });
        reportHeight();
      } catch (err) {
        showError(err && err.message ? err.message : String(err));
      }
      return;
    }

    if (payload.format === 'mermaid') {
      if (!loadedEngines.mermaid || !window.mermaid) return;
      statusEl.textContent = '';
      try {
        var isDark = theme.colorScheme === 'dark';
        window.mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          theme: isDark ? 'dark' : 'default',
          themeVariables: {
            darkMode: isDark,
            background: 'transparent',
            mainBkg: theme.surface1,
            primaryColor: theme.surface2,
            primaryTextColor: theme.foreground,
            primaryBorderColor: theme.border,
            lineColor: theme.foregroundMuted,
            secondaryColor: theme.surface1,
            tertiaryColor: theme.surface0,
            textColor: theme.foreground,
            fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
          }
        });
        var renderId = 'mmd-' + seq;
        var res = await window.mermaid.render(renderId, payload.content || '');
        if (seq !== renderSeq) return;
        var svgNode = parseAndSanitizeSvg(res && res.svg ? res.svg : '', payload.title || 'Mermaid diagram');
        contentEl.textContent = '';
        contentEl.appendChild(svgNode);
        measureBaseSvg();
        applyZoom(currentScale);
        post({ type: 'rendered', hasSvg: true, svg: serializeRenderedSvg() });
        reportHeight();
      } catch (err) {
        if (seq !== renderSeq) return;
        var orphan = document.getElementById('d' + 'mmd-' + seq);
        if (orphan && orphan.parentNode) orphan.parentNode.removeChild(orphan);
        console.error('[ai-visuals mermaid]', err);
        showError(err && err.message ? err.message : String(err));
      }
      return;
    }

    if (payload.format === 'infographic') {
      if (!loadedEngines.infographic || !window.AntVInfographic) return;
      statusEl.textContent = '';
      try {
        contentEl.textContent = '';
        var mount = document.createElement('div');
        mount.id = 'infographic-mount';
        contentEl.appendChild(mount);

        var prepared = prepareInfographicInput(payload.content || '');
        var instance = new window.AntVInfographic.Infographic({
          container: mount,
          width: '100%',
          padding: 12,
          editable: false
        });
        activeInfographic = instance;
        await new Promise(function(resolve) {
          var settled = false;
          var done = function() {
            if (settled) return;
            settled = true;
            resolve();
          };
          if (typeof instance.on === 'function') {
            instance.on('rendered', done);
            instance.on('error', done);
          }
          instance.render(prepared);
          setTimeout(done, 1500);
        });
        await new Promise(function(resolve) {
          requestAnimationFrame(resolve);
        });
        if (seq !== renderSeq) return;

        var svg = mount.querySelector('svg');
        if (!svg) {
          throw new Error('Infographic produced no SVG output. Check the AntV Infographic DSL syntax.');
        }
        if (svg.style && svg.style.visibility === 'hidden') {
          svg.style.visibility = 'visible';
        }
        svg.setAttribute('role', 'img');
        if (payload.title && !svg.getAttribute('aria-label')) {
          svg.setAttribute('aria-label', payload.title);
        }
        measureBaseSvg();
        applyZoom(currentScale);
        post({ type: 'rendered', hasSvg: true, svg: serializeRenderedSvg() });
        reportHeight();
      } catch (err) {
        if (seq !== renderSeq) return;
        destroyInfographic();
        console.error('[ai-visuals infographic]', err);
        showError(err && err.message ? err.message : String(err));
      }
    }
  }

  window.addEventListener('message', function(ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'theme') {
      applyThemeVars(msg.theme);
      if (currentPayload && (currentPayload.format === 'mermaid' || currentPayload.format === 'infographic')) {
        void renderCurrent();
      }
      return;
    }

    if (msg.type === 'zoom') {
      applyZoom(msg.scale);
      return;
    }

    if (msg.type === 'render') {
      currentPayload = {
        format: msg.format,
        content: msg.content,
        renderedHtml: msg.renderedHtml,
        title: msg.title
      };
      void renderCurrent();
      return;
    }

    if (msg.type === 'runtime-start') {
      incomingRuntimes[msg.engine] = { encoding: msg.encoding || 'gzip', chunks: [] };
      return;
    }

    if (msg.type === 'runtime-chunk') {
      var entry = incomingRuntimes[msg.engine];
      if (entry) entry.chunks.push(b64ToBytes(msg.data));
      return;
    }

    if (msg.type === 'runtime-end') {
      var job = incomingRuntimes[msg.engine];
      delete incomingRuntimes[msg.engine];
      if (!job) return;
      var combined = concatChunks(job.chunks);
      decodeRuntimeBytes(combined, job.encoding)
        .then(function(text) {
          if (msg.engine === 'katex-css') {
            var existing = document.getElementById('katex-css');
            if (!existing) {
              var style = document.createElement('style');
              style.id = 'katex-css';
              style.textContent = text;
              document.head.appendChild(style);
            }
            loadedEngines['katex-css'] = true;
          } else if (msg.engine === 'mermaid') {
            if (!window.mermaid) {
              var s1 = document.createElement('script');
              s1.textContent = text;
              document.head.appendChild(s1);
            }
            loadedEngines.mermaid = true;
          } else if (msg.engine === 'infographic') {
            if (!window.AntVInfographic) {
              var s2 = document.createElement('script');
              s2.textContent = text;
              document.head.appendChild(s2);
            }
            registerInfographicOfflineIcons();
            loadedEngines.infographic = true;
          }
          post({ type: 'runtime-ready', engine: msg.engine });
          void renderCurrent();
        })
        .catch(function(err) {
          if (err && err.message === 'NO_DECOMPRESSION_STREAM' && job.encoding === 'gzip') {
            post({ type: 'need-utf8-runtime', engine: msg.engine });
            return;
          }
          showError(err && err.message ? err.message : String(err));
        });
    }
  });

  post({ type: 'frame-ready' });
})();
</script></body></html>`;
}
