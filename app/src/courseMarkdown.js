import { t as tr } from './i18n.js';
import { escapeHtml } from './html.js';

export function safeImageSrc(src) {
  const value = String(src || '').trim();
  if (!/^courses\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp)$/i.test(value)) return '';
  if (value.includes('..')) return '';
  return value;
}

function safeLinkHref(href) {
  const value = String(href || '').trim();
  if (/^https?:\/\//i.test(value)) return value;
  if (/^[A-Za-z0-9_./#?=&%-]+$/.test(value) && !value.startsWith('//')) return value;
  return '';
}

function inline(raw) {
  let s = escapeHtml(String(raw ?? ''));
  s = s.replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
    const safe = safeLinkHref(href);
    if (!safe) return label;
    const attrs = /^https?:\/\//i.test(safe) ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${escapeHtml(safe)}"${attrs}>${label}</a>`;
  });
  return s;
}

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

function alignOf(cell) {
  const value = cell.trim();
  if (/^:-+:$/.test(value)) return 'center';
  if (/^-+:$/.test(value)) return 'right';
  return '';
}

function renderTable(lines, start) {
  const headers = splitRow(lines[start]);
  const aligns = splitRow(lines[start + 1]).map(alignOf);
  const rows = [];
  let i = start + 2;
  while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
    rows.push(splitRow(lines[i]));
    i++;
  }
  const th = headers.map((cell, idx) => {
    const style = aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '';
    return `<th${style}>${inline(cell)}</th>`;
  }).join('');
  const body = rows.map(row => {
    const cells = headers.map((_, idx) => {
      const style = aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '';
      return `<td${style}>${inline(row[idx] || '')}</td>`;
    }).join('');
    return `<tr>${cells}</tr>`;
  }).join('');
  return {
    html: `<div class="course-table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`,
    next: i,
  };
}

export function renderMarkdown(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim();
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      out.push(`<pre><code${cls}>${escapeHtml(buf.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = Math.min(5, heading[1].length + 1);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*---+\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    const image = /^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line);
    if (image) {
      const src = safeImageSrc(image[2]);
      if (src) {
        out.push(`<figure class="course-figure"><img src="${escapeHtml(src)}" alt="${escapeHtml(image[1])}"><figcaption>${escapeHtml(image[1])}</figcaption></figure>`);
      } else {
        out.push(`<p class="course-muted">${escapeHtml(tr('course.imageUnavailable', { src: image[1] }))}</p>`);
      }
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${buf.map(item => `<p>${inline(item)}</p>`).join('')}</blockquote>`);
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const item = lines[i].replace(/^\s*[-*]\s+/, '');
        i++;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(item);
        if (task) {
          const checked = task[1].toLowerCase() === 'x' ? ' checked' : '';
          items.push(`<li class="task-item"><input type="checkbox" disabled${checked}><span>${inline(task[2])}</span></li>`);
        } else {
          items.push(`<li>${inline(item)}</li>`);
        }
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length &&
        /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const table = renderTable(lines, i);
      out.push(table.html);
      i = table.next;
      continue;
    }

    const para = [];
    while (i < lines.length && lines[i].trim() &&
           !/^```/.test(lines[i].trim()) &&
           !/^(#{1,4})\s+/.test(lines[i]) &&
           !/^\s*>\s?/.test(lines[i]) &&
           !/^\s*[-*]\s+/.test(lines[i]) &&
           !/^\s*\d+\.\s+/.test(lines[i]) &&
           !/^\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(lines[i]) &&
           !/^\s*---+\s*$/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) out.push(`<p>${para.map(item => inline(item)).join('<br>')}</p>`);
    else i++;
  }
  return out.join('\n');
}
