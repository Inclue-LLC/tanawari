'use strict';

/** 汎用ユーティリティ */
const U = (() => {
  const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  /** 全角数字・カンマ混じりも数値化する */
  const num = (v, def = 0) => {
    if (v === null || v === undefined) return def;
    const s = String(v)
      .replace(/[０-９．－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[,，\s円¥￥]/g, '');
    if (s === '') return def;
    const n = Number(s);
    return Number.isFinite(n) ? n : def;
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return '#' + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
  }

  /** 文字列（カテゴリ名など）から安定した淡色を作る */
  function colorFor(str) {
    let h = 7;
    for (const ch of String(str || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return hslToHex(h % 360, 55, 78);
  }

  const isColor = (c) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(c || '').trim());

  /** 背景色に対して読みやすい文字色 */
  function textColor(hex) {
    let h = String(hex || '').replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length !== 6) return '#222';
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return (r * 299 + g * 587 + b * 114) / 1000 > 140 ? '#1d2129' : '#fff';
  }

  function parseCSV(text) {
    text = text.replace(/^﻿/, '');
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
        } else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((v) => v.trim() !== ''));
  }

  /** Excel で文字化けしないよう BOM 付き UTF-8 で出力 */
  function toCSV(rows) {
    return '﻿' + rows.map((r) => r.map((v) => {
      const s = String(v ?? '');
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(',')).join('\r\n');
  }

  /** UTF-8 として読めなければ Shift_JIS（Excel 標準の CSV）として読む */
  function decodeText(buf) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return new TextDecoder('shift_jis').decode(buf);
    }
  }

  function download(name, content, type = 'text/plain') {
    const blob = content instanceof Blob ? content : new Blob([content], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /** ファイル選択ダイアログ。選ばれたファイルの配列を返す（キャンセル時は空配列） */
  function pickFiles(accept, multiple = false) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.multiple = multiple;
      input.onchange = () => resolve([...input.files]);
      input.addEventListener('cancel', () => resolve([]));
      input.click();
    });
  }

  /** "2026/1/5" などを "2026-01-05" に揃える */
  function normDate(s) {
    const m = String(s || '').trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : String(s || '').trim();
  }

  /** CSS の url("...") に安全に埋め込めるよう、引用符・括弧・空白などをパーセントエンコード */
  const cssUrl = (u) => String(u || '').replace(/["'()\\\s<>]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));

  const fmt = (n) => Number(n || 0).toLocaleString('ja-JP', { maximumFractionDigits: 1 });
  const stamp = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  };
  const dateTime = (t) => (t ? new Date(t).toLocaleString('ja-JP') : '');
  const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'tanawari';

  return {
    uid, esc, num, clamp, colorFor, isColor, textColor, parseCSV, toCSV, decodeText,
    download, pickFiles, normDate, cssUrl, fmt, stamp, dateTime, safeName,
  };
})();
