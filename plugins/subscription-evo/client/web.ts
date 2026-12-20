// This document runs only inside Paseo's sandbox on web and native.
// All labels and colors arrive through the HtmlFrame bridge.
export const usageChartHtml = `<!doctype html>
<html>
  <head>
    <style>
      * {
        box-sizing: border-box;
      }
      html,
      body {
        margin: 0;
        font-family: system-ui, sans-serif;
        color: var(--fg);
        background: var(--bg);
        font-variant-numeric: tabular-nums;
      }
      svg {
        display: block;
        width: 100%;
      }
      text {
        fill: var(--muted);
        font-size: inherit;
      }
      #legend {
        display: flex;
        justify-content: center;
        gap: 6px 18px;
        flex-wrap: wrap;
        padding-top: 10px;
        color: var(--muted);
      }
      .key {
        display: flex;
        align-items: center;
        gap: 6px;
        overflow-wrap: anywhere;
      }
      .dot {
        width: 9px;
        height: 9px;
        border-radius: 2px;
        flex: none;
      }
      .slot {
        cursor: crosshair;
        outline: none;
      }
      .slot:is(:hover, :focus-visible, .selected) .highlight {
        fill: var(--hover);
      }
      .slot:focus-visible .highlight {
        stroke: var(--fg);
      }
      #tip {
        position: fixed;
        pointer-events: none;
        background: var(--bg);
        color: var(--muted);
        padding: 9px 12px;
        border: 1px solid var(--border);
        border-radius: 8px;
        box-shadow: 0 3px 12px #0001;
        line-height: 1.55;
        max-width: 90%;
        overflow-wrap: anywhere;
      }
      .line {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 18px;
      }
      #tip .key {
        overflow: hidden;
        white-space: nowrap;
        min-width: 0;
        max-width: 120px;
      }
      #tip .key div:last-child {
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #tip .line > div:last-child {
        white-space: nowrap;
      }
      .parts {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
        margin: 4px 0;
        padding: 4px 0;
        border-block: 1px solid var(--border);
      }
      .parts div div:last-child {
        color: var(--fg);
      }
    </style>
  </head>
  <body>
    <div id="chart"></div>
    <div id="legend"></div>
    <div id="tip" hidden></div>
    <script>
      (function () {
        const chart = document.getElementById('chart'),
          legend = document.getElementById('legend'),
          tip = document.getElementById('tip');
        const ns = 'http://www.w3.org/2000/svg';
        function el(parent, tag, attrs, text) {
          const child =
            tag === 'div' ? document.createElement(tag) : document.createElementNS(ns, tag);
          for (const [key, val] of Object.entries(attrs)) child.setAttribute(key, String(val));
          if (text !== undefined) child.textContent = text;
          parent.appendChild(child);
          return child;
        }
        function key(parent, name, color) {
          const wrap = el(parent, 'div', { class: 'key' });
          el(wrap, 'div', { class: 'dot' }).style.backgroundColor = color;
          el(wrap, 'div', {}, name);
        }
        function line(label, amount, color) {
          const row = el(tip, 'div', { class: 'line' });
          if (color) key(row, label, color);
          else el(row, 'div', {}, label);
          el(row, 'div', {}, amount).style.color = 'var(--fg)';
        }
        let data, selected;
        function hide() {
          tip.hidden = true;
          selected?.classList.remove('selected');
          selected = null;
        }
        function render() {
          if (!data || !chart.clientWidth) return;
          hide();
          const { series, providers, colors, font, zh, cost } = data;
          const style = document.body.style;
          document.documentElement.lang = zh ? 'zh-CN' : 'en';
          style.fontSize = font + 'px';
          style.setProperty('--bg', colors.surface0);
          style.setProperty('--fg', colors.foreground);
          style.setProperty('--hover', colors.surface2);
          style.setProperty('--muted', colors.foregroundMuted);
          style.setProperty('--border', colors.border);
          chart.replaceChildren();
          legend.replaceChildren();
          const palette = [
            colors.accent,
            colors.statusWarning,
            colors.foregroundMuted,
            colors.statusDanger,
            colors.foreground,
          ];
          const color = (i) => palette[i % palette.length];
          const amount = (p) => (cost ? p.costUsd : p.tokens);
          const max = Math.max(...series.map(amount));
          if (!(max > 0)) return;
          const unit = Math.pow(10, Math.floor(Math.log10(max / 4)));
          const tick = Math.max(
            cost ? 0.000001 : 1,
            ([1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((v) => v * unit >= max / 4) ?? 10) *
              unit,
          );
          const interval = cost ? tick : Math.ceil(tick);
          const scale = interval * 4;
          const axis = (n) => {
            if (!n) return '0';
            const [base, suffix] = [
              [1e9, 'B'],
              [1e6, 'M'],
              [1e3, 'K'],
              [1, ''],
            ].find((pair) => pair[0] <= n) || [1, ''];
            const scaled = Number((n / base).toFixed(6));
            return cost
              ? '$' +
                  (base === 1 && Number(scaled.toFixed(2)) === scaled
                    ? scaled.toFixed(2)
                    : scaled) +
                  suffix
              : scaled + suffix;
          };
          const W = chart.clientWidth,
            H = W < 520 ? 148 : 184,
            top = font + 1;
          const labels = Array.from({ length: 5 }, (_, i) => axis(interval * i));
          const left = Math.ceil(Math.max(...labels.map((s) => s.length)) * font * 0.63) + 10;
          const right = font + 3,
            step = (W - left - right) / series.length;
          const width = Math.min(42, step * 0.68);
          const svg = el(chart, 'svg', {
            height: top + H + font * 2.5,
            role: 'group',
            'aria-label': cost ? (zh ? '预估费用' : 'Estimated cost') : 'Tokens',
          });
          labels.forEach((label, i) => {
            const y = top + H * (1 - i / 4);
            el(svg, 'line', {
              x1: left,
              x2: W - right,
              y1: y,
              y2: y,
              stroke: colors.border,
              'stroke-dasharray': i ? '4 4' : 'none',
            });
            el(svg, 'text', { x: left - 9, y: y + font * 0.33, 'text-anchor': 'end' }, label);
          });
          const skip = Math.max(1, Math.ceil((series[0].label.length * font * 0.62 + 9) / step));
          const every =
            series.length === 24 ? [1, 2, 3, 4, 6, 8, 12, 24].find((v) => v >= skip) || 24 : skip;
          const last = series.length - 1;
          series.forEach((pt, i) => {
            const x = left + (i + 0.5) * step;
            const group = el(svg, 'g', {
              class: 'slot',
              tabindex: i === 0 ? 0 : -1,
              role: 'button',
              'aria-label': [pt.label, pt.totalLabel + ' tokens', pt.costLabel].join(zh ? '，' : ', '),
            });
            el(group, 'rect', {
              class: 'highlight',
              x: x - step / 2,
              y: top,
              width: step,
              height: H,
              fill: 'transparent',
              rx: 3,
            });
            let y = top + H;
            providers.forEach((name, j) => {
              const entry = pt.segments[j];
              if (!entry || !(entry.amount > 0)) return;
              const h = (entry.amount / scale) * H;
              y -= h;
              el(group, 'rect', {
                x: x - width / 2,
                y,
                width,
                height: h,
                fill: color(j),
                'pointer-events': 'none',
              });
            });
            if (i % every === 0 || (i === last && i % every >= skip)) {
              const margin = pt.label.length * font * 0.32;
              el(
                group,
                'text',
                {
                  x: Math.min(W - margin - 1, x),
                  y: top + H + font * 1.85,
                  'text-anchor': 'middle',
                },
                pt.label,
              );
            }
            function show() {
              hide();
              selected = group;
              group.classList.add('selected');
              tip.replaceChildren();
              const heading = el(tip, 'div', {}, pt.label);
              heading.style.cssText = 'color:var(--fg);font-weight:600;margin-bottom:3px';
              line('Tokens', pt.totalLabel);
              line(zh ? '预估费用' : 'Est. cost', pt.costLabel);
              if (pt.tokens) {
                if (pt.writes) line(zh ? '缓存写入' : 'Cache writes', pt.writes);
                const parts = el(tip, 'div', { class: 'parts' });
                const labels = zh ? ['未缓存', '缓存读取', '输出'] : ['Input', 'Cache reads', 'Output'];
                [pt.input, pt.cached, pt.output].forEach((n, i) => {
                  const part = el(parts, 'div', {});
                  el(part, 'div', {}, labels[i]);
                  el(part, 'div', {}, n);
                });
              }
              providers.forEach((name, j) => {
                const entry = pt.segments[j];
                if (entry && entry.amount > 0) line(name, entry.label, color(j));
              });
              tip.style.left = '0';
              tip.hidden = false;
              if (tip.offsetHeight > window.innerHeight) tip.querySelector('.parts')?.remove();
              tip.style.left =
                Math.max(
                  0,
                  Math.min(
                    W - tip.offsetWidth,
                    x + tip.offsetWidth + 12 > W ? x - tip.offsetWidth - 12 : x + 12,
                  ),
                ) + 'px';
              tip.style.top = Math.max(0, (H + top - tip.offsetHeight) / 2) + 'px';
            }
            group.addEventListener('pointerenter', (ev) => {
              if (ev.pointerType === 'mouse') show();
            });
            group.addEventListener('pointerleave', (ev) => {
              if (ev.pointerType === 'mouse') hide();
            });
            group.addEventListener('click', (ev) => {
              if (ev.pointerType === 'touch' && selected === group) hide();
              else show();
            });
            group.addEventListener('focus', () => {
              svg.querySelector('.slot[tabindex="0"]')?.setAttribute('tabindex', '-1');
              group.setAttribute('tabindex', '0');
              if (group.matches(':focus-visible')) show();
            });
            group.addEventListener('blur', hide);
            group.addEventListener('keydown', (ev) => {
              if (ev.key === 'Escape') return hide();
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                show();
                return;
              }
              const next =
                ev.key === 'ArrowRight'
                  ? group.nextElementSibling
                  : ev.key === 'ArrowLeft'
                    ? group.previousElementSibling
                    : null;
              if (!next?.classList.contains('slot')) return;
              ev.preventDefault();
              next.focus();
            });
          });
          providers.forEach((name, i) => key(legend, name, color(i)));
        }
        window.addEventListener('message', (event) => {
          if (event.source !== window.parent || event.data?.type !== 'chart') return;
          data = event.data;
          requestAnimationFrame(render);
        });
        let previousWidth = window.innerWidth;
        window.addEventListener('resize', () => {
          if (previousWidth !== window.innerWidth) {
            previousWidth = window.innerWidth;
            requestAnimationFrame(render);
          }
        });
        window.parent.postMessage({ type: 'frame-ready' }, '*');
      })();
    </script>
  </body>
</html>`;
