'use strict';

(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const { esc, fmt } = U;
  const G = Store.GEO;

  // ---------- UI 状態（履歴に残さない） ----------
  const PREF_KEY = 'tanawari.ui';
  const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } })();
  const ui = {
    scale: U.clamp(U.num(prefs.scale, 0.4), 0.1, 1.5),
    view: prefs.view === 'table' ? 'table' : 'chart',
    selection: null, // { type: 'item' | 'part' | 'panel', id }
    highlight: null, // productId
    search: '',
    filterTitle: '',
    filterKind: '',
    unplaced: false,
  };
  const savePrefs = () => {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ scale: ui.scale, view: ui.view })); } catch { /* 保存できない環境では無視 */ }
  };

  let started = false;
  /** { type: 'product', productId } | { type: 'item', itemId } | { type: 'newpart', partType } | { type: 'part', partId, grab } */
  let drag = null;
  let editingProductId = null;
  let uploading = 0;
  let cloudStatus = { pending: 0, error: null };

  const el = {
    pgSelect: $('#pg-select'), canvas: $('#canvas'), table: $('#table-view'),
    inspector: $('#inspector'), palette: $('#parts-palette'), productList: $('#product-list'), search: $('#product-search'),
    filterTitle: $('#filter-title'), filterKind: $('#filter-kind'), unplaced: $('#filter-unplaced'),
    status: $('#statusbar'), zoom: $('#zoom'), indicator: $('#drop-indicator'), toast: $('#toast'),
    productDialog: $('#product-dialog'), productForm: $('#product-form'),
    pgDialog: $('#pg-dialog'), pgForm: $('#pg-form'), printTitle: $('#print-title'),
    auth: $('#auth-screen'), userBox: $('#user-box'), memo: $('#memo-pop'),
  };

  // ---------- 参照 ----------
  const plan = () => Store.current();
  const productMap = () => new Map(Store.products.map((p) => [p.id, p]));
  const eachPart = (pg, fn) => pg.panels.forEach((panel, pi) => panel.parts.forEach((part, ki) => fn(part, panel, pi, ki)));
  const eachItem = (pg, fn) => eachPart(pg, (part, panel) => part.items.forEach((it) => fn(it, part, panel)));

  function locateItem(pg, id) {
    let r = null;
    if (pg) eachPart(pg, (part, panel, pi, ki) => {
      const index = part.items.findIndex((i) => i.id === id);
      if (index >= 0 && !r) r = { panel, part, pi, ki, index, item: part.items[index] };
    });
    return r;
  }
  function locatePart(pg, id) {
    let r = null;
    if (pg) eachPart(pg, (part, panel, pi, ki) => { if (part.id === id && !r) r = { panel, part, pi, ki }; });
    return r;
  }
  function locatePanel(pg, id) {
    const pi = pg ? pg.panels.findIndex((p) => p.id === id) : -1;
    return pi >= 0 ? { panel: pg.panels[pi], pi } : null;
  }
  /** 選択中のものが属するパネル */
  function selectedPanel(pg) {
    const s = ui.selection;
    if (!pg || !s) return null;
    if (s.type === 'panel') return locatePanel(pg, s.id);
    const l = s.type === 'part' ? locatePart(pg, s.id) : locateItem(pg, s.id);
    return l ? { panel: l.panel, pi: l.pi } : null;
  }

  // ---------- 寸法・計算（mm。y は床から上向き） ----------
  const isHook = (part) => part.type === 'hook';
  const thick = (part) => (isHook(part) ? G.BAR_T : G.SHELF_T);
  const partName = (part) => (isHook(part) ? 'フックバー' : '棚板');
  const yMin = (part) => G.BASE + thick(part);
  const yMax = (panel) => panel.height - G.TOP;
  const clampY = (panel, part, y) => U.clamp(Store.snap(y), yMin(part), yMax(panel));
  const stackOf = (it, part) => (isHook(part) ? 1 : it.stack);
  const partUsed = (part, map) => part.items.reduce((a, it) => a + (map.get(it.productId)?.width || 60) * it.facings, 0);
  /** 1 フェイスあたりの奥行方向の数（フックバーは掛け数、棚板は奥行の列数） */
  function depthCount(p, part) {
    if (!p || !(p.depth > 0)) return 1;
    return Math.max(1, Math.floor((isHook(part) ? part.length : part.depth) / p.depth));
  }
  const qty = (it, p, part) => it.facings * stackOf(it, part) * depthCount(p, part);
  const colorOf = (p) => U.colorFor(p.title || p.kind || p.name);

  /**
   * 段に並ぶ商品の位置（mm）。商品は入力された寸法の枠で配置する。
   * 棚板：板の上面に置き、上へ積む。フックバー：バーの下に吊るす。
   */
  function layout(part, map) {
    let end = 0;
    return part.items.map((it, index) => {
      const p = map.get(it.productId);
      const cw = p ? p.width : 60;
      const ch = p ? p.height : 100;
      const rows = stackOf(it, part);
      const w = cw * it.facings;
      const h = ch * rows;
      const bottom = isHook(part) ? part.y - G.BAR_T - h : part.y;
      const x = it.x ?? end; // 位置が未設定（以前のデータ）なら前の商品の右隣
      end = x + w;
      return { it, p, index, x, w, h, cw, ch, cols: it.facings, rows, bottom, top: bottom + h };
    });
  }
  const overlaps = (a1, a2, b1, b2) => a1 < b2 && b1 < a2;
  const X_STEP = 5; // 商品の左右位置の単位（mm）
  const snapX = (x) => Math.round(x / X_STEP) * X_STEP;
  /** 位置が未設定の商品にも位置を書き込み、左から順に並べ替える */
  function fixPositions(part, map) {
    layout(part, map).forEach((L) => { L.it.x = Math.round(L.x); });
    part.items.sort((a, b) => a.x - b.x);
  }

  function analyze(pg, map) {
    const warnings = [];
    const bad = new Set(); // 問題のある part / item の id
    const r = { warnings, bad, parts: 0, faces: 0, used: 0, cap: 0, amount: 0, units: 0, sku: new Set() };
    if (!pg) return { ...r, sku: 0, usage: 0 };
    const warn = (type, id, msg) => { warnings.push({ type, id, msg }); bad.add(id); };
    pg.panels.forEach((panel, pi) => {
      const lays = panel.parts.map((part) => layout(part, map));
      const top = yMax(panel);
      panel.parts.forEach((part, ki) => {
        r.parts++;
        const where = `パネル${pi + 1} ${partName(part)}（${fmt(part.y)}mm）`;
        if (part.y > top || part.y < yMin(part)) warn('part', part.id, `${where}：パネルの範囲外です`);
        panel.parts.forEach((other, kj) => {
          if (kj > ki && overlaps(part.y - thick(part), part.y, other.y - thick(other), other.y)) {
            warn('part', part.id, `${where}：${partName(other)}（${fmt(other.y)}mm）と重なっています`);
          }
        });
        const used = partUsed(part, map);
        r.used += Math.min(used, panel.width);
        r.cap += panel.width;
        if (used > panel.width) warn('part', part.id, `${where}：商品の幅の合計が ${fmt(used - panel.width)}mm 超えています`);
        lays[ki].forEach((L) => {
          const { it, p } = L;
          r.faces += it.facings;
          if (!p) { warn('item', it.id, `${where}：商品マスタにない商品があります`); return; }
          r.sku.add(p.id);
          const q = qty(it, p, part);
          r.units += q;
          r.amount += q * p.price;
          let hit = '';
          const near = lays[ki].find((M) => M.index < L.index && overlaps(L.x, L.x + L.w, M.x, M.x + M.w));
          if (L.x + L.w > panel.width) hit = `パネルの幅から ${fmt(L.x + L.w - panel.width)}mm はみ出しています`;
          else if (near) hit = `隣の「${near.p ? near.p.name : '不明な商品'}」と重なっています`;
          else if (L.top > top) hit = 'パネルの上端を超えています';
          else if (L.bottom < 0) hit = '床に当たります';
          else {
            panel.parts.forEach((other, kj) => {
              if (hit || kj === ki) return;
              if (overlaps(L.bottom, L.top, other.y - thick(other), other.y)) {
                hit = `${partName(other)}（${fmt(other.y)}mm）に当たっています`;
                return;
              }
              const m = lays[kj].find((M) => overlaps(L.x, L.x + L.w, M.x, M.x + M.w) && overlaps(L.bottom, L.top, M.bottom, M.top));
              if (m) hit = `「${m.p ? m.p.name : '不明な商品'}」と重なっています`;
            });
          }
          if (hit) warn('item', it.id, `${where}：「${p.name}」が${hit}`);
          if (isHook(part) && p.depth > part.length) warn('item', it.id, `${where}：「${p.name}」がフックの長さより厚いです`);
          if (!isHook(part) && p.depth > part.depth) warn('item', it.id, `${where}：「${p.name}」の奥行が棚板より深いです`);
        });
      });
    });
    return { ...r, sku: r.sku.size, usage: r.cap ? r.used / r.cap : 0 };
  }

  // ---------- トースト ----------
  let toastTimer = null;
  function toast(msg, kind = '', ms = 3400) {
    el.toast.textContent = msg;
    el.toast.className = `toast ${kind}`;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms);
  }

  // ---------- 描画 ----------
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued || !started) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  function validateSelection(pg) {
    const s = ui.selection;
    if (s) {
      const ok = (s.type === 'item' && locateItem(pg, s.id))
        || (s.type === 'part' && locatePart(pg, s.id))
        || (s.type === 'panel' && locatePanel(pg, s.id));
      if (!ok) ui.selection = null;
    }
    if (ui.highlight && !Store.products.some((p) => p.id === ui.highlight)) ui.highlight = null;
  }

  function render() {
    const pg = plan();
    const map = productMap();
    validateSelection(pg);
    const stats = analyze(pg, map);
    renderHeader(pg);
    renderProducts(pg);
    if (!pg) renderEmpty();
    else if (ui.view === 'chart') renderChart(pg, map, stats);
    else renderTable(pg, map, stats);
    renderInspector(pg, map, stats);
    renderStatus(pg, stats);
  }

  function renderHeader(pg) {
    const list = Store.sortedPlanograms();
    el.pgSelect.innerHTML = list.length
      ? list.map((p) => `<option value="${esc(p.id)}" ${pg && p.id === pg.id ? 'selected' : ''}>${esc(p.name)}${p.store ? `（${esc(p.store)}）` : ''}</option>`).join('')
      : '<option value="">（棚割がありません）</option>';
    $$('[data-pg-field]').forEach((f) => {
      f.disabled = !pg;
      if (document.activeElement !== f) f.value = pg ? pg[f.dataset.pgField] : '';
    });
    $('#btn-memo').classList.toggle('has-memo', !!pg?.note);
    $('#btn-memo').disabled = !pg;
    $('#pg-meta').textContent = pg ? `最終更新 ${U.dateTime(pg.updatedAt)}${pg.updatedBy ? `（${pg.updatedBy}）` : ''}` : '';
    $('#btn-undo').disabled = !Store.canUndo();
    $('#btn-redo').disabled = !Store.canRedo();
    $('#tab-chart').classList.toggle('active', ui.view === 'chart');
    $('#tab-table').classList.toggle('active', ui.view === 'table');
    $$('[data-action="pg-duplicate"], [data-action="pg-delete"], [data-action="export-json"], [data-action="export-table-csv"]')
      .forEach((b) => { b.disabled = !pg; });
    el.canvas.hidden = !!pg && ui.view !== 'chart';
    el.table.hidden = !pg || ui.view !== 'table';
    el.zoom.value = ui.scale;
    el.printTitle.textContent = pg ? `${pg.name}${pg.store ? ' ／ ' + pg.store : ''}　（${U.dateTime(pg.updatedAt)} 更新）` : '';
    document.title = pg ? `${pg.name} - 棚割作成ツール` : '棚割作成ツール';
  }

  function renderEmpty() {
    el.canvas.innerHTML = `<div class="empty-state">
      <h3>棚割がまだありません</h3>
      <p>「＋ 新規」でパネル什器の棚割を作成するか、サンプルデータで操作を試してください。</p>
      <div class="btn-row-inline">
        <button data-action="pg-new" class="primary">新規作成</button>
        <button data-action="load-sample">サンプルデータを追加</button>
      </div>
    </div>`;
  }

  /** 商品 1 件（フェイス × 積み段）。各マスは入力寸法の枠で、画像は縦横比を保ったまま枠内に収める */
  function itemHTML(L, part, panel, s, stats) {
    const { it, p } = L;
    const sel = ui.selection || {};
    const src = p ? Images.url(p.image) : '';
    const hook = isHook(part);
    const cls = [
      'item', hook ? 'hang' : 'stand',
      sel.type === 'item' && sel.id === it.id ? 'selected' : '',
      stats.bad.has(it.id) ? 'bad' : '',
      L.x + L.w > panel.width ? 'overflow' : '',
      !p ? 'missing' : '',
      src ? 'has-image' : '',
      ui.highlight && p && ui.highlight === p.id ? 'highlight' : '',
      ui.highlight && (!p || ui.highlight !== p.id) ? 'dim' : '',
    ].filter(Boolean).join(' ');
    const title = p
      ? `${p.name}\n${[p.title, p.character, p.kind, p.sales].filter(Boolean).join(' ／ ')}\nJAN: ${p.jan || '-'}　${fmt(p.price)}円　W${p.width}×H${p.height}×D${p.depth}mm\n`
        + (hook
          ? `${it.facings}フェイス × 掛け数${depthCount(p, part)} = ${qty(it, p, part)}個`
          : `${it.facings}フェイス × ${it.stack}段積み × 奥${depthCount(p, part)}列 = ${qty(it, p, part)}個`)
      : '商品マスタにない商品';
    const color = p ? colorOf(p) : '#bbb';
    const style = `left:${(G.POST + L.x) * s}px;top:${(panel.height - L.top) * s}px;`
      + `grid-template-columns:repeat(${L.cols},${L.cw * s}px);grid-auto-rows:${L.ch * s}px;--c:${color};`
      + (src ? `--img:url("${U.cssUrl(src)}");` : `--fg:${U.textColor(color)};`);
    const cells = '<span class="cell"></span>'.repeat(L.cols * L.rows);
    const badge = it.facings > 1 || L.rows > 1 ? `<span class="item-f">${it.facings}F${L.rows > 1 ? `×${L.rows}` : ''}</span>` : '';
    // 商品名は画像の下（棚板の商品は棚板の下）
    const nameTop = (panel.height - (hook ? L.bottom : part.y - G.SHELF_T)) * s + 2;
    const name = `<div class="item-name ${cls.includes('dim') ? 'dim' : ''}" data-item="${esc(it.id)}" style="left:${(G.POST + L.x) * s}px;top:${nameTop}px;width:${L.w * s}px">${esc(p ? p.name : '不明な商品')}</div>`;
    return `<div class="${cls}" draggable="true" data-item="${esc(it.id)}" title="${esc(title)}" style="${esc(style)}">${cells}${badge}</div>${name}`;
  }

  function panelHTML(panel, pi, map, stats) {
    const s = ui.scale;
    const sel = ui.selection || {};
    const W = (panel.width + G.POST * 2) * s;
    const H = panel.height * s;
    const parts = panel.parts.map((part) => {
      const top = (panel.height - part.y) * s;
      const used = partUsed(part, map);
      const over = used - panel.width;
      const selected = sel.type === 'part' && sel.id === part.id;
      const cls = ['part', part.type, selected ? 'selected' : '', stats.bad.has(part.id) ? 'bad' : ''].filter(Boolean).join(' ');
      return `<div class="${cls}" draggable="true" data-part="${esc(part.id)}" title="${partName(part)}　床から ${fmt(part.y)}mm（ドラッグで上下に移動）"
          style="top:${top}px;left:${G.POST * s - 3}px;width:${panel.width * s + 6}px;height:${Math.max(thick(part) * s, 4)}px"></div>
        <div class="part-tag ${over > 0 ? 'over' : ''} ${selected ? 'selected' : ''}" data-part="${esc(part.id)}" style="top:${top}px">${fmt(part.y)}${over > 0 ? `<b>+${fmt(over)}</b>` : ''}</div>
        ${layout(part, map).map((L) => itemHTML(L, part, panel, s, stats)).join('')}`;
    }).join('');
    const selected = sel.type === 'panel' && sel.id === panel.id;
    const hole = Math.max(G.PITCH * s, 4);
    return `<div class="panel ${selected ? 'selected' : ''}" data-panel="${esc(panel.id)}">
      <div class="panel-head" data-panel-head="${esc(panel.id)}" title="クリックでパネルのサイズを変更">
        <b>パネル${pi + 1}</b> <span class="pname-text">${esc(panel.name)}</span><small>W${fmt(panel.width)}×H${fmt(panel.height)}</small>
        <button class="icon-btn" data-action="panel-image" data-panel-id="${esc(panel.id)}" title="このパネルを画像（PNG）で保存">⬇ 画像</button>
      </div>
      <div class="panel-body" data-panel-body="${esc(panel.id)}" style="width:${W}px;height:${H}px;--hole:${hole}px;--post:${G.POST * s}px;--top:${G.TOP * s}px;--base:${G.BASE * s}px">
        <div class="pf-board"></div>
        <div class="pf-post left"></div><div class="pf-post right"></div>
        <div class="pf-top"></div>
        <div class="pf-foot"><i></i><i></i></div>
        ${parts}
      </div>
    </div>`;
  }

  function renderChart(pg, map, stats) {
    const panels = pg.panels.map((panel, pi) => panelHTML(panel, pi, map, stats)).join('');
    el.canvas.innerHTML = `<div class="panels">${panels}<button class="add-panel" data-action="panel-add-end" title="右にパネルを追加">＋<br>パネル</button></div><div class="floor"></div>`;
  }

  function renderTable(pg, map, stats) {
    const rows = [];
    const byProduct = new Map();
    const byChara = new Map();
    eachPart(pg, (part, panel, pi, ki) => part.items.forEach((it, ii) => {
      const p = map.get(it.productId);
      const q = qty(it, p, part);
      rows.push({ pi, ki, ii, it, p, q, part });
      if (!p) return;
      const a = byProduct.get(p.id) || { p, faces: 0, units: 0, places: 0 };
      a.faces += it.facings; a.units += q; a.places += 1;
      byProduct.set(p.id, a);
      const key = `${p.title}\u0000${p.character}`;
      const c = byChara.get(key) || { title: p.title, character: p.character, faces: 0, units: 0, amount: 0, sku: new Set() };
      c.faces += it.facings; c.units += q; c.amount += q * p.price; c.sku.add(p.id);
      byChara.set(key, c);
    }));
    const body = rows.map(({ pi, ki, ii, it, p, q, part }) => `<tr data-select-item="${esc(it.id)}">
        <td>${pi + 1}</td><td>${ki + 1}</td><td>${partName(part)}</td><td class="num">${fmt(part.y)}</td><td>${ii + 1}</td>
        <td class="mono">${esc(p?.jan || '')}</td><td>${p ? esc(p.name) : '<em>不明な商品</em>'}</td>
        <td>${esc(p?.title || '')}</td><td>${esc(p?.character || '')}</td><td>${esc(p?.kind || '')}</td>
        <td class="num">${it.facings}</td><td class="num">${stackOf(it, part)}</td><td class="num">${fmt(q)}</td>
        <td class="num">${fmt(p?.price)}</td><td class="num">${fmt(q * (p?.price || 0))}</td>
      </tr>`).join('');
    const totalFaces = stats.faces || 1;
    const charaRows = [...byChara.values()].sort((a, b) => a.title.localeCompare(b.title, 'ja') || b.faces - a.faces).map((c) => `<tr>
        <td>${esc(c.title || '（作品未設定）')}</td><td>${esc(c.character || '（集合・ランダム等）')}</td>
        <td class="num">${c.sku.size}</td><td class="num">${c.faces}</td>
        <td class="share"><span class="bar" style="width:${(c.faces / totalFaces) * 100}%;background:${U.colorFor(c.title || c.character)}"></span>${((c.faces / totalFaces) * 100).toFixed(1)}%</td>
        <td class="num">${fmt(c.units)}</td><td class="num">${fmt(c.amount)}</td>
      </tr>`).join('');
    const prodRows = [...byProduct.values()].sort((a, b) => b.faces - a.faces).map((a) => `<tr>
        <td class="mono">${esc(a.p.jan)}</td><td>${esc(a.p.name)}</td><td>${esc(a.p.title)}</td><td>${esc(a.p.character)}</td><td>${esc(a.p.kind)}</td>
        <td class="num">${a.places}</td><td class="num">${a.faces}</td><td class="num">${fmt(a.units)}</td><td class="num">${fmt(a.units * a.p.price)}</td>
      </tr>`).join('');
    el.table.innerHTML = `
      <h3>作品・キャラクター別の構成</h3>
      ${charaRows ? `<table class="grid">
        <thead><tr><th>作品</th><th>キャラクター</th><th>SKU</th><th>フェイス</th><th class="share">フェイス構成比</th><th>陳列量</th><th>陳列金額</th></tr></thead>
        <tbody>${charaRows}</tbody></table>` : '<p class="empty">まだ商品が配置されていません。</p>'}
      <h3>配置一覧 <small>（段は上から、位置は左から。行クリックで棚割図の該当商品を選択）</small></h3>
      ${rows.length ? `<table class="grid">
        <thead><tr><th>パネル</th><th>段</th><th>種類</th><th>高さmm</th><th>位置</th><th>JAN</th><th>商品名</th><th>作品</th><th>キャラ</th><th>種別</th><th>フェイス</th><th>積段</th><th>陳列量</th><th>売価</th><th>陳列金額</th></tr></thead>
        <tbody class="clickable">${body}</tbody>
        <tfoot><tr><td colspan="10">合計</td><td class="num">${stats.faces}</td><td></td><td class="num">${fmt(stats.units)}</td><td></td><td class="num">${fmt(stats.amount)}</td></tr></tfoot>
      </table>` : '<p class="empty">-</p>'}
      <h3>商品別集計</h3>
      ${prodRows ? `<table class="grid">
        <thead><tr><th>JAN</th><th>商品名</th><th>作品</th><th>キャラ</th><th>種別</th><th>配置箇所</th><th>フェイス計</th><th>陳列量計</th><th>陳列金額</th></tr></thead>
        <tbody>${prodRows}</tbody></table>` : '<p class="empty">-</p>'}`;
  }

  function stepper(field, value, { min = 1, max = 99, step = 1 } = {}) {
    return `<div class="stepper">
      <button data-action="step" data-field="${field}" data-delta="${-step}" tabindex="-1">−</button>
      <input type="number" data-field="${field}" min="${min}" max="${max}" step="${step}" value="${value}">
      <button data-action="step" data-field="${field}" data-delta="${step}" tabindex="-1">＋</button>
    </div>`;
  }

  function inspectorItem(pg, map) {
    const { item: it, part, panel, pi, index } = locateItem(pg, ui.selection.id);
    const p = map.get(it.productId);
    const hook = isHook(part);
    const img = p ? Images.url(p.image) : '';
    const k = panel.parts.indexOf(part);
    return `<h3>配置商品 <small>パネル${pi + 1} ${partName(part)}（${fmt(part.y)}mm） ${index + 1}番目</small></h3>
      ${p ? `<div class="pcard">
        ${img ? `<img class="pcard-img" src="${esc(img)}" alt="">` : `<span class="pcard-img" style="background:${colorOf(p)}"></span>`}
        <div><div class="pname">${esc(p.name)}</div>
        <div class="psub">${esc([p.title, p.character].filter(Boolean).join(' ／ ') || '-')}<br>
        ${esc([p.kind, p.sales].filter(Boolean).join('・'))}　${fmt(p.price)}円<br>
        W${fmt(p.width)} × H${fmt(p.height)} × D${fmt(p.depth)} mm</div></div>
      </div>` : '<p class="warn">商品マスタにない商品です。</p>'}
      <label class="field">左端からの位置 (mm)${stepper('item.x', Math.round(layout(part, map).find((L) => L.it === it).x), { min: 0, max: panel.width, step: 10 })}</label>
      <label class="field">フェイス数（横に並べる数）${stepper('item.facings', it.facings)}</label>
      ${hook ? '' : `<label class="field">積み段数（上に重ねる数）${stepper('item.stack', it.stack)}</label>`}
      ${p ? `<dl class="kv">
        <dt>占有</dt><dd>幅 ${fmt(p.width * it.facings)} × 高さ ${fmt(p.height * stackOf(it, part))} mm</dd>
        ${hook
          ? `<dt>掛け数</dt><dd>${depthCount(p, part)} 個／フック（${fmt(part.length)} ÷ 厚さ ${fmt(p.depth)}）</dd>`
          : `<dt>奥行の列数</dt><dd>${depthCount(p, part)} 列（${fmt(part.depth)} ÷ ${fmt(p.depth)}）</dd>`}
        <dt>陳列量</dt><dd>${fmt(qty(it, p, part))} 個 ／ ${fmt(qty(it, p, part) * p.price)} 円</dd>
      </dl>` : ''}
      <div class="btn-row">
        <button data-action="item-move" data-dx="-10" title="← キー（Shift で 50mm）">◀ 10mm</button>
        <button data-action="item-move" data-dx="10" title="→ キー（Shift で 50mm）">10mm ▶</button>
      </div>
      <div class="btn-row">
        <button data-action="item-move" data-dy="-1" title="↑ キー" ${k > 0 ? '' : 'disabled'}>▲ 上の段へ</button>
        <button data-action="item-move" data-dy="1" title="↓ キー" ${k < panel.parts.length - 1 ? '' : 'disabled'}>▼ 下の段へ</button>
      </div>
      <div class="btn-col">
        ${p ? '<button data-action="item-edit-product">商品マスタを編集</button>' : ''}
        <button data-action="item-delete" class="danger" title="Delete キー">外す</button>
      </div>`;
  }

  function inspectorPart(pg, map) {
    const { panel, part, pi } = locatePart(pg, ui.selection.id);
    const used = partUsed(part, map);
    const pct = panel.width ? used / panel.width : 0;
    const hook = isHook(part);
    return `<h3>${partName(part)} <small>パネル${pi + 1}</small></h3>
      <label class="field">床からの高さ (mm)${stepper('part.y', part.y, { min: yMin(part), max: yMax(panel), step: G.PITCH })}</label>
      <label class="field">${hook ? 'フックの長さ (mm)' : '棚板の奥行 (mm)'}
        <input type="number" data-field="${hook ? 'part.length' : 'part.depth'}" min="${hook ? 30 : 50}" step="10" value="${hook ? part.length : part.depth}"></label>
      <div class="field">使用幅 ${fmt(used)} / ${fmt(panel.width)} mm（${Math.round(pct * 100)}%）
        <div class="meter ${pct > 1 ? 'over' : ''}"><span style="width:${Math.min(100, pct * 100)}%"></span></div>
        ${used < panel.width ? `<small>残り ${fmt(panel.width - used)} mm</small>` : used > panel.width ? `<small class="bad">${fmt(used - panel.width)} mm はみ出し</small>` : ''}
      </div>
      <div class="btn-col">
        <button data-action="part-spread" ${part.items.length ? '' : 'disabled'}>商品を等間隔に並べる</button>
        <button data-action="part-left" ${part.items.length ? '' : 'disabled'}>商品を左詰めにする</button>
        <button data-action="part-fit" ${part.items.length ? '' : 'disabled'} title="各商品の右側の空きに、入るだけフェイスを足します">空きをフェイスで埋める</button>
        <button data-action="part-clear" ${part.items.length ? '' : 'disabled'}>商品をすべて外す</button>
        <button data-action="part-type">${hook ? '棚板' : 'フックバー'}に変更</button>
        <button data-action="part-delete" class="danger" title="Delete キー">${partName(part)}を外す</button>
      </div>
      <p class="hint">ドラッグまたは <kbd>↑</kbd> <kbd>↓</kbd> キーで ${G.PITCH}mm ずつ上下に移動。</p>`;
  }

  function inspectorPanel(pg) {
    const { panel, pi } = locatePanel(pg, ui.selection.id);
    return `<h3>パネル <small>${pi + 1} / ${pg.panels.length}</small></h3>
      <label class="field">名称<input data-field="panel.name" value="${esc(panel.name)}" placeholder="例：作品名、新作コーナー"></label>
      <div class="field-grid">
        <label class="field">幅 (mm)<input type="number" data-field="panel.width" min="300" max="3000" step="10" value="${panel.width}"></label>
        <label class="field">高さ (mm)<input type="number" data-field="panel.height" min="600" max="3000" step="10" value="${panel.height}"></label>
      </div>
      <p class="hint tight">幅は棚板・フックバーを付けられる内寸、高さは床からの全高です。</p>
      <dl class="kv"><dt>パーツ</dt><dd>棚板 ${panel.parts.filter((x) => !isHook(x)).length} ／ フックバー ${panel.parts.filter(isHook).length}</dd></dl>
      <div class="btn-col">
        <button data-action="panel-add" data-pos="0">左にパネルを追加</button>
        <button data-action="panel-add" data-pos="1">右にパネルを追加</button>
        <button data-action="panel-duplicate">このパネルを複製（商品ごと）</button>
        <button data-action="panel-delete" class="danger" ${pg.panels.length > 1 ? '' : 'disabled'}>このパネルを削除</button>
      </div>`;
  }

  function inspectorNone(pg, stats) {
    if (!pg) return '<p class="hint">棚割を作成すると、ここにチェック結果が表示されます。</p>';
    return `<h3>チェック ${stats.warnings.length ? `<span class="pill bad">${stats.warnings.length}</span>` : '<span class="pill ok">問題なし</span>'}</h3>
      <ul class="warnings">${stats.warnings.map((w) => `<li data-goto-type="${w.type}" data-goto-id="${esc(w.id)}">${esc(w.msg)}</li>`).join('')}</ul>
      <h4>使い方</h4>
      <ul class="tips">
        <li>上の「棚板」「フックバー」をパネルにドラッグ</li>
        <li>右の商品を棚板・フックバーにドラッグ</li>
        <li>クリックで選択。<kbd>Delete</kbd> で外す、<kbd>+</kbd> <kbd>-</kbd> でフェイス増減</li>
        <li>パネルの見出しをクリックするとサイズ変更</li>
      </ul>`;
  }

  function renderInspector(pg, map, stats) {
    const active = document.activeElement;
    const focusField = active && el.inspector.contains(active) ? active.dataset.field : null;
    const focusValue = focusField ? active.value : null;
    const t = ui.selection?.type;
    el.inspector.innerHTML = t === 'item' ? inspectorItem(pg, map)
      : t === 'part' ? inspectorPart(pg, map)
        : t === 'panel' ? inspectorPanel(pg)
          : inspectorNone(pg, stats);
    if (focusField) {
      const f = el.inspector.querySelector(`input[data-field="${focusField}"], textarea[data-field="${focusField}"]`);
      if (f) { f.value = focusValue; f.focus(); }
    }
  }

  function renderStatus(pg, st) {
    let save;
    if (Store.backend?.name === 'cloud') {
      save = cloudStatus.error
        ? '<span class="bad" title="ネットワークや権限を確認し、ページを再読み込みしてください">⚠ クラウドへの保存に失敗しました</span>'
        : cloudStatus.pending || uploading ? '<span class="muted">保存中…</span>' : '<span class="muted">☁ 共有データに保存済み</span>';
      save += `<span class="muted">${esc(Store.user())}</span>`;
    } else {
      save = '<span class="muted">このブラウザに自動保存（ローカルモード）</span>';
    }
    el.status.innerHTML = [
      pg ? `<span>パネル ${pg.panels.length}</span>` : '',
      pg ? `<span>SKU ${st.sku}</span>` : '',
      pg ? `<span>${st.faces} フェイス</span>` : '',
      pg ? `<span>使用率 ${Math.round(st.usage * 100)}%</span>` : '',
      pg ? `<span>陳列金額 ${fmt(st.amount)} 円</span>` : '',
      pg ? (st.warnings.length
        ? `<span class="bad clickable" data-action="show-warnings">⚠ 警告 ${st.warnings.length} 件</span>`
        : '<span class="ok">✓ 問題なし</span>') : '',
      '<span class="spacer"></span>',
      save,
    ].join('');
  }

  function options(values, selected, allLabel) {
    return [`<option value="">${allLabel}</option>`,
      ...values.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(v)}</option>`)].join('');
  }
  const uniq = (arr) => [...new Set(arr.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));

  function thumb(p) {
    const src = Images.url(p.image);
    return src
      ? `<img class="thumb" src="${esc(src)}" alt="" loading="lazy" draggable="false">`
      : `<span class="thumb" style="background:${colorOf(p)}"></span>`;
  }

  function renderProducts(pg) {
    const placed = new Map();
    if (pg) eachItem(pg, (it) => placed.set(it.productId, (placed.get(it.productId) || 0) + it.facings));
    const all = Store.products;
    const titles = uniq(all.map((p) => p.title));
    const kinds = uniq(all.map((p) => p.kind));
    if (ui.filterTitle && !titles.includes(ui.filterTitle)) ui.filterTitle = '';
    if (ui.filterKind && !kinds.includes(ui.filterKind)) ui.filterKind = '';
    el.filterTitle.innerHTML = options(titles, ui.filterTitle, 'すべての作品');
    el.filterKind.innerHTML = options(kinds, ui.filterKind, 'すべての種別');
    el.unplaced.checked = ui.unplaced;
    $('#title-options').innerHTML = titles.map((c) => `<option value="${esc(c)}">`).join('');
    $('#character-options').innerHTML = uniq(all.map((p) => p.character)).map((c) => `<option value="${esc(c)}">`).join('');
    $('#kind-options').innerHTML = uniq([...Object.keys(Store.KINDS), ...kinds]).map((c) => `<option value="${esc(c)}">`).join('');
    $('#maker-options').innerHTML = uniq(all.map((p) => p.maker)).map((c) => `<option value="${esc(c)}">`).join('');

    const q = ui.search.trim().toLowerCase();
    const list = all.filter((p) => {
      if (ui.filterTitle && p.title !== ui.filterTitle) return false;
      if (ui.filterKind && p.kind !== ui.filterKind) return false;
      if (ui.unplaced && placed.has(p.id)) return false;
      if (!q) return true;
      return [p.name, p.jan, p.sku, p.maker, p.title, p.character, p.kind].some((v) => String(v).toLowerCase().includes(q));
    }).sort((a, b) => (a.title || '￿').localeCompare(b.title || '￿', 'ja')
      || (a.character || '￿').localeCompare(b.character || '￿', 'ja')
      || a.kind.localeCompare(b.kind, 'ja') || a.name.localeCompare(b.name, 'ja'));

    $('#product-count').textContent = list.length === all.length ? `${all.length}件` : `${list.length} / ${all.length}件`;
    if (!list.length) {
      el.productList.innerHTML = `<div class="empty">${all.length ? '該当する商品がありません' : '商品が登録されていません。<br>「＋ 商品追加」または「CSV 取込」から登録してください。'}</div>`;
      return;
    }
    let lastTitle = null;
    el.productList.innerHTML = list.map((p) => {
      const f = placed.get(p.id);
      const head = p.title !== lastTitle ? `<div class="group-head">${esc(p.title || '作品未設定')}</div>` : '';
      lastTitle = p.title;
      return `${head}<div class="product ${ui.highlight === p.id ? 'active' : ''}" draggable="true" data-product="${esc(p.id)}" title="${esc(p.name)}\n${esc(p.jan || 'JAN 未設定')}　W${p.width}×H${p.height}×D${p.depth}mm">
        ${thumb(p)}
        <div class="pinfo">
          <div class="pname">${esc(p.name)}</div>
          <div class="psub">${esc([p.character, p.kind, p.sales !== '通常' ? p.sales : ''].filter(Boolean).join('・') || '-')} ／ ${fmt(p.price)}円</div>
          <div class="psub">${esc(p.jan || p.sku || 'JAN 未設定')} ・ ${fmt(p.width)}×${fmt(p.height)}×${fmt(p.depth)}</div>
        </div>
        ${f ? `<span class="badge" title="この棚割での合計フェイス数">${f}F</span>` : ''}
      </div>`;
    }).join('');
  }

  // ---------- 変更操作 ----------
  const select = (selection) => { ui.selection = selection; scheduleRender(); };

  /** 左右は dx × mm だけ動かす。上下は上・下の棚板／フックバーへ同じ位置のまま移す */
  function moveItem(itemId, dx, dy) {
    Store.commit(() => {
      const loc = locateItem(plan(), itemId);
      if (!loc) return;
      const map = productMap();
      const { panel, part, item } = loc;
      fixPositions(part, map);
      const w = (map.get(item.productId)?.width || 60) * item.facings;
      if (dx) {
        item.x = U.clamp(snapX(item.x + dx), 0, Math.max(0, panel.width - w));
        part.items.sort((a, b) => a.x - b.x);
      } else if (dy) {
        const target = panel.parts[panel.parts.indexOf(part) + dy];
        if (!target) return;
        fixPositions(target, map);
        part.items.splice(part.items.indexOf(item), 1);
        target.items.push(item);
        target.items.sort((a, b) => a.x - b.x);
      }
    });
  }

  function deleteItem(itemId) {
    Store.commit(() => {
      const loc = locateItem(plan(), itemId);
      if (loc) loc.part.items.splice(loc.index, 1);
    });
    if (ui.selection?.id === itemId) ui.selection = null;
    scheduleRender();
  }

  function addPart(panelId, type, y) {
    let id;
    Store.commit(() => {
      const loc = locatePanel(plan(), panelId);
      if (!loc) return;
      const part = Store.makePart(type, 0);
      part.y = clampY(loc.panel, part, y);
      loc.panel.parts.push(part);
      Store.sortParts(loc.panel);
      id = part.id;
    });
    if (id) select({ type: 'part', id });
  }

  /** パーツを付ける高さの候補：棚板・フックバーと商品（名前の分も含む）が占めていない、いちばん広い空きの中央 */
  function freeY(panel, type) {
    const t = type === 'hook' ? G.BAR_T : G.SHELF_T;
    const map = productMap();
    const NAME = 60; // 商品名の表示分
    const used = panel.parts.map((part) => {
      const lay = layout(part, map);
      const lo = Math.min(part.y - thick(part), ...lay.map((L) => L.bottom - (isHook(part) ? NAME : 0)));
      const hi = Math.max(part.y, ...lay.map((L) => L.top));
      return [isHook(part) ? lo : Math.min(lo, part.y - thick(part) - (lay.length ? NAME : 0)), hi];
    }).sort((a, b) => a[0] - b[0]);
    let best = { gap: -Infinity, y: yMax(panel) };
    let from = G.BASE;
    for (const [lo, hi] of [...used, [yMax(panel), yMax(panel)]]) {
      if (lo - from > best.gap) best = { gap: lo - from, y: (from + lo + t) / 2 };
      from = Math.max(from, hi);
    }
    return best.y;
  }

  function movePart(partId, y) {
    Store.commit(() => {
      const loc = locatePart(plan(), partId);
      if (!loc) return;
      loc.part.y = clampY(loc.panel, loc.part, y);
      Store.sortParts(loc.panel);
    });
  }

  function deletePart(partId, ask = true) {
    const loc = locatePart(plan(), partId);
    if (!loc) return;
    if (ask && loc.part.items.length && !confirm(`この${partName(loc.part)}には商品が ${loc.part.items.length} 件あります。商品ごと外しますか？`)) return;
    Store.commit(() => {
      const l = locatePart(plan(), partId);
      if (l) l.panel.parts.splice(l.panel.parts.indexOf(l.part), 1);
    });
    if (ui.selection?.id === partId) ui.selection = null;
    scheduleRender();
  }

  const LIMITS = {
    'panel.width': [300, 3000], 'panel.height': [600, 3000], 'part.depth': [50, 1000], 'part.length': [30, 500],
    'item.facings': [1, 99], 'item.stack': [1, 99],
  };

  function setField(field, raw) {
    const sel = ui.selection;
    const pg = plan();
    if (!pg) return;
    const [scope, key] = field.split('.');
    const numeric = (cur) => {
      const [lo, hi] = LIMITS[field];
      return U.clamp(Math.round(U.num(raw, cur)), lo, hi);
    };
    if (scope === 'part' && key === 'y') {
      if (sel?.type === 'part') movePart(sel.id, U.num(raw, locatePart(pg, sel.id)?.part.y));
      return;
    }
    Store.commit(() => {
      const g = plan();
      if (scope === 'pg') {
        g[key] = key === 'name' ? (String(raw).trim() || g.name) : String(raw);
      } else if (scope === 'item' && sel?.type === 'item') {
        const loc = locateItem(g, sel.id);
        if (!loc) return;
        if (key === 'x') {
          const map = productMap();
          fixPositions(loc.part, map);
          const w = (map.get(loc.item.productId)?.width || 60) * loc.item.facings;
          loc.item.x = U.clamp(Math.round(U.num(raw, loc.item.x)), 0, Math.max(0, loc.panel.width - w));
          loc.part.items.sort((a, b) => a.x - b.x);
        } else loc.item[key] = numeric(loc.item[key]);
      } else if (scope === 'part' && sel?.type === 'part') {
        const loc = locatePart(g, sel.id);
        if (loc) loc.part[key] = numeric(loc.part[key]);
      } else if (scope === 'panel' && sel?.type === 'panel') {
        const loc = locatePanel(g, sel.id);
        if (loc) loc.panel[key] = key === 'name' ? String(raw) : numeric(loc.panel[key]);
      }
    });
    scheduleRender();
  }

  function step(field, delta) {
    const sel = ui.selection;
    const pg = plan();
    const [scope, key] = field.split('.');
    const obj = scope === 'item' && sel?.type === 'item' ? locateItem(pg, sel.id)?.item
      : scope === 'part' && sel?.type === 'part' ? locatePart(pg, sel.id)?.part : null;
    if (field === 'item.x' && obj) {
      const L = layout(locateItem(pg, sel.id).part, productMap()).find((x) => x.it === obj);
      setField(field, L.x + delta);
    } else if (obj) setField(field, obj[key] + delta);
  }

  /** 空き幅を、各商品のフェイス追加で埋める（左から順に 1 フェイスずつ） */
  /** 各商品の右側の空きに、入るだけフェイスを足す */
  function fillPart(partId) {
    Store.commit(() => {
      const loc = locatePart(plan(), partId);
      if (!loc) return;
      const map = productMap();
      const { panel, part } = loc;
      fixPositions(part, map);
      part.items.forEach((it, i) => {
        const cw = map.get(it.productId)?.width;
        if (!cw) return;
        const limit = i + 1 < part.items.length ? part.items[i + 1].x : panel.width;
        while (it.x + cw * (it.facings + 1) <= limit && it.facings < 99) it.facings++;
      });
    });
  }

  /** 等間隔に並べる（left = true なら左詰め） */
  function arrangePart(partId, left = false) {
    Store.commit(() => {
      const loc = locatePart(plan(), partId);
      if (!loc) return;
      const map = productMap();
      const { panel, part } = loc;
      fixPositions(part, map);
      const widthOf = (it) => (map.get(it.productId)?.width || 60) * it.facings;
      if (left) {
        let x = 0;
        part.items.forEach((it) => { it.x = x; x += widthOf(it); });
      } else Store.spreadItems(part, widthOf, panel.width);
    });
  }

  function clonePanel(panel, withItems = true) {
    return {
      ...structuredClone(panel),
      id: U.uid(),
      parts: panel.parts.map((p) => ({
        ...structuredClone(p), id: U.uid(), items: withItems ? p.items.map((i) => ({ ...i, id: U.uid() })) : [],
      })),
    };
  }
  const clonePlanogramParts = (pg) => ({ panels: pg.panels.map((p) => clonePanel(p)) });

  function addPanel(index, template) {
    let newId = null;
    Store.commit(() => {
      const pg = plan();
      const t = template || pg.panels[pg.panels.length - 1];
      const panel = t ? clonePanel(t, false) : Store.makePanel();
      panel.name = '';
      pg.panels.splice(index, 0, panel);
      newId = panel.id;
    });
    select({ type: 'panel', id: newId });
    requestAnimationFrame(() => $(`[data-panel="${newId}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }

  // ---------- 商品ダイアログ ----------
  const PRODUCT_FIELDS = ['name', 'title', 'character', 'kind', 'sales', 'jan', 'sku', 'maker', 'price', 'release', 'width', 'height', 'depth', 'image'];

  function setDialogImage(ref) {
    const f = el.productForm;
    f.elements.image.value = ref || '';
    const src = Images.url(ref);
    const img = $('#image-preview');
    img.hidden = !src;
    if (src) img.src = src; else img.removeAttribute('src');
    $('#image-placeholder').hidden = !!src;
    $('#image-clear').hidden = !ref;
  }

  function openProductDialog(productId = null, copyFrom = null) {
    editingProductId = productId;
    const p = productId ? Store.products.find((x) => x.id === productId) : null;
    const f = el.productForm;
    f.reset();
    const preset = Store.KINDS[ui.filterKind];
    let v = p || {
      title: ui.filterTitle, kind: ui.filterKind, sales: '通常',
      ...(preset ? { width: preset.width, height: preset.height, depth: preset.depth } : {}),
    };
    if (copyFrom) v = { ...copyFrom, jan: '', sku: '', image: '', character: '' };
    for (const k of PRODUCT_FIELDS) if (k !== 'image') f.elements[k].value = v[k] ?? (k === 'sales' ? '通常' : '');
    f.dataset.kind = v.kind || '';
    setDialogImage(v.image || '');
    $('#product-dialog-title').textContent = p ? '商品を編集' : copyFrom ? '商品を追加（複製）' : '商品を追加';
    $('#product-delete').hidden = !p;
    $('#product-copy').hidden = !p;
    $('#product-error').textContent = '';
    el.productDialog.returnValue = '';
    el.productDialog.showModal();
    (copyFrom ? f.elements.character : f.elements.name).focus();
  }

  async function handleDialogImage(file) {
    if (!file) return;
    if (file.type && !file.type.startsWith('image/')) { $('#product-error').textContent = '画像ファイルを選んでください。'; return; }
    const saveBtn = el.productForm.querySelector('button.primary');
    const placeholder = $('#image-placeholder');
    uploading++;
    saveBtn.disabled = true;
    placeholder.textContent = 'アップロード中…';
    placeholder.hidden = false;
    $('#image-preview').hidden = true;
    try {
      // 画像の縦横比で寸法は変えない（入力された寸法を優先）
      const { ref } = await Images.put(file);
      placeholder.innerHTML = '画像をドロップ<br>またはクリックして選択';
      setDialogImage(ref);
      $('#product-error').textContent = '';
    } catch (e) {
      console.error(e);
      placeholder.innerHTML = '画像をドロップ<br>またはクリックして選択';
      $('#product-error').textContent = `画像を保存できませんでした：${e.message || e}`;
      setDialogImage(el.productForm.elements.image.value);
    } finally {
      uploading--;
      saveBtn.disabled = false;
      scheduleRender();
    }
  }

  function saveProductFromForm() {
    const f = el.productForm;
    const data = Object.fromEntries(PRODUCT_FIELDS.map((k) => [k, f.elements[k].value]));
    const jan = String(data.jan || '').trim();
    if (jan && Store.products.some((p) => p.jan === jan && p.id !== editingProductId)) {
      $('#product-error').textContent = `JAN ${jan} は既に登録されています。`;
      return false;
    }
    Store.commit((st) => {
      if (editingProductId) {
        const i = st.products.findIndex((p) => p.id === editingProductId);
        if (i >= 0) st.products[i] = Store.normalizeProduct({ ...data, id: editingProductId });
      } else {
        st.products.push(Store.normalizeProduct(data));
      }
    });
    toast(editingProductId ? '商品を更新しました' : '商品を追加しました', 'ok');
    return true;
  }

  function deleteProduct(productId) {
    const p = Store.products.find((x) => x.id === productId);
    if (!p) return;
    let uses = 0;
    Store.planograms.forEach((pg) => eachItem(pg, (i) => { if (i.productId === productId) uses++; }));
    const msg = uses
      ? `「${p.name}」を削除します。\nすべての棚割から ${uses} 箇所の配置も外れます。よろしいですか？`
      : `「${p.name}」を削除します。よろしいですか？`;
    if (!confirm(msg)) return;
    Store.commit((st) => {
      st.products.splice(st.products.findIndex((x) => x.id === productId), 1);
      st.planograms.forEach((pg) => eachPart(pg, (part) => {
        if (part.items.some((i) => i.productId === productId)) part.items = part.items.filter((i) => i.productId !== productId);
      }));
    });
    toast('商品を削除しました（「元に戻す」で戻せます）');
  }

  // ---------- 画像の一括登録 ----------
  async function bulkImages() {
    const files = await U.pickFiles('image/*', true);
    if (!files.length) return;
    const norm = (s) => String(s || '').trim().toLowerCase();
    const byCode = new Map();
    for (const p of Store.products) {
      if (p.sku) byCode.set(norm(p.sku), p.id);
      if (p.jan) byCode.set(norm(p.jan), p.id);
    }
    const matched = [];
    const failed = [];
    for (const file of files) {
      const id = byCode.get(norm(file.name.replace(/\.[^.]+$/, '')));
      if (id) matched.push({ file, id }); else failed.push(file.name);
    }
    if (!matched.length) {
      toast('一致する商品がありませんでした。ファイル名を JAN コードか品番にしてください（例：4901234567890.jpg）', 'bad', 7000);
      return;
    }
    const results = {};
    uploading++;
    try {
      for (let i = 0; i < matched.length; i++) {
        const { file, id } = matched[i];
        toast(`画像を登録中… ${i + 1} / ${matched.length}`, '', 0);
        try {
          results[id] = (await Images.put(file)).ref;
        } catch (e) {
          failed.push(`${file.name}（${e.message || '保存失敗'}）`);
        }
      }
    } finally {
      uploading--;
    }
    Store.commit((st) => {
      for (const p of st.products) if (results[p.id]) p.image = results[p.id];
    });
    const n = Object.keys(results).length;
    toast(`画像を ${n} 件登録しました${failed.length ? `。登録できなかったファイル ${failed.length} 件：${failed.slice(0, 3).join('、')}${failed.length > 3 ? ' ほか' : ''}` : ''}`, failed.length ? '' : 'ok', 7000);
  }

  // ---------- 商品マスタ CSV ----------
  const CSV_COLUMNS = [
    ['jan', 'JAN'], ['sku', '品番'], ['name', '商品名'], ['title', '作品名'], ['character', 'キャラクター'],
    ['kind', '商品種別'], ['sales', '販売形態'], ['maker', 'メーカー'], ['price', '売価'], ['release', '発売日'],
    ['width', '幅'], ['height', '高さ'], ['depth', '奥行'], ['image', '画像URL'],
  ];
  const HEADER_ALIASES = {
    jan: ['jan', 'janコード', 'jancode', 'バーコード', 'コード'],
    sku: ['品番', 'sku', '商品コード', '型番', '品目コード'],
    name: ['商品名', 'name', '品名', '名称'],
    title: ['作品名', '作品', 'タイトル', 'ip', 'title', 'シリーズ'],
    character: ['キャラクター', 'キャラクター名', 'キャラ', 'character'],
    kind: ['商品種別', '種別', 'アイテム', 'カテゴリ', 'カテゴリー', 'category', 'kind', '分類'],
    sales: ['販売形態', '形態', 'sales'],
    maker: ['メーカー', 'メーカー名', 'maker', 'brand', 'ブランド'],
    price: ['売価', '価格', '単価', 'price', '税込価格', '上代'],
    release: ['発売日', 'release', '発売'],
    width: ['幅', '幅mm', 'w', 'width', '横'],
    height: ['高さ', '高さmm', 'h', 'height', '縦'],
    depth: ['奥行', '奥行き', '奥行mm', '奥行きmm', 'd', 'depth', '厚さ', '厚み'],
    image: ['画像url', '画像', 'image', 'imageurl', 'image_url'],
  };
  const normHeader = (h) => String(h).toLowerCase().replace(/[\s()（）]/g, '');

  async function importProductsCSV() {
    const [file] = await U.pickFiles('.csv,text/csv');
    if (!file) return;
    const rows = U.parseCSV(U.decodeText(await file.arrayBuffer()));
    if (rows.length < 2) { toast('CSV にデータ行がありません', 'bad'); return; }
    const header = rows[0].map(normHeader);
    const idx = {};
    for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
      const i = header.findIndex((h) => aliases.includes(h));
      if (i >= 0) idx[key] = i;
    }
    if (idx.name === undefined) { toast('「商品名」列が見つかりません。取込用テンプレートの列名を使ってください', 'bad', 6000); return; }
    let added = 0; let updated = 0; let skipped = 0;
    Store.commit((st) => {
      for (const r of rows.slice(1)) {
        const rec = {};
        for (const [k, i] of Object.entries(idx)) rec[k] = (r[i] ?? '').trim();
        if (rec.release) rec.release = U.normDate(rec.release);
        if (!rec.name) { skipped++; continue; }
        const existing = (rec.jan && st.products.find((p) => p.jan === rec.jan))
          || (!rec.jan && rec.sku && st.products.find((p) => p.sku === rec.sku));
        if (existing) {
          const merged = { ...existing };
          for (const [k, v] of Object.entries(rec)) if (v !== '') merged[k] = v;
          Object.assign(existing, Store.normalizeProduct(merged));
          updated++;
        } else {
          st.products.push(Store.normalizeProduct(rec));
          added++;
        }
      }
    });
    toast(`取込完了：追加 ${added} 件 ／ 更新 ${updated} 件${skipped ? ` ／ スキップ ${skipped} 件` : ''}`, 'ok', 5000);
  }

  function exportProductsCSV() {
    const portable = (ref) => (/^https?:/.test(ref || '') ? ref : '');
    const rows = [CSV_COLUMNS.map(([, h]) => h), ...Store.products.map((p) => CSV_COLUMNS.map(([k]) => (k === 'image' ? portable(p.image) : p[k])))];
    U.download(`商品マスタ_${U.stamp()}.csv`, U.toCSV(rows), 'text/csv');
  }

  function exportTemplateCSV() {
    const rows = [
      CSV_COLUMNS.map(([, h]) => h),
      ['4900000000000', 'ABC-001', '（例）〇〇〇 アクリルスタンド △△', '〇〇〇', '△△', 'アクリルスタンド', '通常', '〇〇商事', '1650', '2026-12-20', '90', '150', '15', ''],
      ['4900000000017', 'ABC-010', '（例）〇〇〇 トレーディング缶バッジ', '〇〇〇', '', '缶バッジ', 'ブラインド', '〇〇商事', '550', '2026-12-20', '65', '80', '20', ''],
    ];
    U.download('商品マスタ取込テンプレート.csv', U.toCSV(rows), 'text/csv');
  }

  // ---------- 棚割ファイル ----------
  async function portableProducts(list) {
    return Promise.all(list.map(async (p) => ({ ...p, image: await Images.toPortable(p.image) })));
  }

  async function exportPlanogramJSON() {
    const pg = plan();
    if (!pg) return;
    const used = new Set();
    eachItem(pg, (i) => used.add(i.productId));
    const data = {
      format: 'tanawari-planogram', version: 3, exportedAt: new Date().toISOString(),
      planogram: pg, products: await portableProducts(Store.products.filter((p) => used.has(p.id))),
    };
    U.download(`棚割_${U.safeName(pg.name)}_${U.stamp()}.json`, JSON.stringify(data), 'application/json');
  }

  async function importPlanogram(data) {
    if (data?.format !== 'tanawari-planogram' || !(data.planogram?.panels || data.planogram?.bays)) throw new Error('棚割ファイルの形式ではありません');
    toast('読み込み中…', '', 0);
    const incoming = [];
    for (const raw of data.products || []) {
      const p = Store.normalizeProduct({ ...raw, kind: raw.kind ?? raw.category });
      const existing = (p.jan && Store.products.find((x) => x.jan === p.jan)) || Store.products.find((x) => x.id === p.id);
      if (existing) { incoming.push({ from: raw.id, to: existing.id }); continue; }
      p.image = await Images.fromPortable(p.image);
      const newId = U.uid();
      incoming.push({ from: raw.id, to: newId, product: { ...p, id: newId } });
    }
    const idMap = new Map(incoming.map((x) => [x.from, x.to]));
    const added = incoming.filter((x) => x.product).length;
    let newId;
    Store.commit((st) => {
      incoming.forEach((x) => { if (x.product) st.products.push(x.product); });
      const pg = Store.normalizePlanogram(data.planogram);
      pg.id = U.uid();
      const copy = clonePlanogramParts(pg);
      eachItem(copy, (i) => { i.productId = idMap.get(i.productId) || i.productId; });
      Object.assign(pg, copy);
      if (st.planograms.some((p) => p.name === pg.name)) pg.name += '（読込）';
      st.planograms.push(pg);
      newId = pg.id;
    });
    Store.setCurrent(newId);
    ui.selection = null;
    toast(`棚割を読み込みました${added ? `（新しい商品 ${added} 件を商品マスタに追加）` : ''}`, 'ok', 5000);
  }

  async function importJSONFile(expect) {
    const [file] = await U.pickFiles('.json,application/json');
    if (!file) return;
    let data;
    try {
      data = JSON.parse(U.decodeText(await file.arrayBuffer()));
    } catch {
      toast('JSON ファイルを読み込めませんでした', 'bad');
      return;
    }
    try {
      if (data?.format === 'tanawari-backup') {
        if (expect === 'planogram') { toast('これはバックアップファイルです。「バックアップから復元」を使ってください', 'bad', 5000); return; }
        const s = data.state || data;
        if (!Array.isArray(s.products) || !Array.isArray(s.planograms)) throw new Error('バックアップの内容が不正です');
        const shared = Store.backend?.name === 'cloud' ? '\n\n※ 共有データです。全員の画面の内容が置き換わります。' : '';
        if (!confirm(`現在のデータ（棚割 ${Store.planograms.length} 件・商品 ${Store.products.length} 件）を\nバックアップの内容（棚割 ${s.planograms.length} 件・商品 ${s.products.length} 件）で置き換えます。よろしいですか？\n（直後なら「元に戻す」で戻せます）${shared}`)) return;
        toast('復元中…', '', 0);
        const products = [];
        for (const raw of s.products) {
          const p = Store.normalizeProduct({ ...raw, kind: raw.kind ?? raw.category });
          p.image = await Images.fromPortable(p.image);
          products.push(p);
        }
        Store.commit((st) => {
          st.products.splice(0, st.products.length, ...products);
          st.planograms.splice(0, st.planograms.length, ...s.planograms.map(Store.normalizePlanogram));
        });
        ui.selection = null;
        toast('バックアップから復元しました', 'ok');
      } else if (expect === 'backup') {
        toast('バックアップファイルではありません。棚割ファイルは「棚割を読み込み」を使ってください', 'bad', 5000);
      } else {
        await importPlanogram(data);
      }
    } catch (e) {
      toast(e.message || '読み込みに失敗しました', 'bad');
    }
  }

  async function backup() {
    toast('バックアップを作成中…', '', 0);
    const data = {
      format: 'tanawari-backup', version: 3, exportedAt: new Date().toISOString(),
      products: await portableProducts(Store.products), planograms: Store.planograms,
    };
    U.download(`棚割ツール_バックアップ_${U.stamp()}.json`, JSON.stringify(data), 'application/json');
    toast('バックアップを保存しました', 'ok');
  }

  function loadSample() {
    const sample = Store.sampleData();
    const byJan = new Map(Store.products.map((p) => [p.jan, p.id]));
    const idMap = new Map();
    let pgId;
    Store.commit((st) => {
      for (const p of sample.products) {
        if (byJan.has(p.jan)) { idMap.set(p.id, byJan.get(p.jan)); continue; }
        st.products.push(p);
      }
      const pg = sample.planograms[0];
      eachItem(pg, (i) => { i.productId = idMap.get(i.productId) || i.productId; });
      st.planograms.push(pg);
      pgId = pg.id;
    });
    Store.setCurrent(pgId);
    ui.selection = null;
    toast('サンプルデータを追加しました（架空の作品・キャラクターです）', 'ok', 5000);
    requestAnimationFrame(() => requestAnimationFrame(zoomFit));
  }

  function exportTableCSV() {
    const pg = plan();
    if (!pg) return;
    const map = productMap();
    const rows = [['棚割名', '店舗', 'パネル', '段(上から)', '種類', '床からの高さmm', '位置(左から)', '左端からmm', 'JAN', '品番', '商品名', '作品名', 'キャラクター', '商品種別', '販売形態',
      'フェイス', '積段', '奥行/掛け数', '陳列量', '占有幅mm', '売価', '陳列金額']];
    eachPart(pg, (part, panel, pi, ki) => layout(part, map).forEach(({ it, x }, ii) => {
      const p = map.get(it.productId);
      const q = qty(it, p, part);
      rows.push([pg.name, pg.store, pi + 1, ki + 1, partName(part), part.y, ii + 1, Math.round(x), p?.jan, p?.sku, p?.name || '不明な商品', p?.title, p?.character, p?.kind, p?.sales,
        it.facings, stackOf(it, part), depthCount(p, part), q, (p?.width || 0) * it.facings, p?.price, q * (p?.price || 0)]);
    }));
    U.download(`棚割表_${U.safeName(pg.name)}_${U.stamp()}.csv`, U.toCSV(rows), 'text/csv');
  }

  function zoomTo(scale) {
    ui.scale = U.clamp(Math.round(scale * 100) / 100, 0.1, 1.5);
    savePrefs();
    scheduleRender();
  }

  function zoomFit() {
    const pg = plan();
    if (!pg) return;
    const totalW = pg.panels.reduce((a, p) => a + p.width + G.POST * 2, 0);
    const maxH = Math.max(...pg.panels.map((p) => p.height));
    const r = el.canvas.getBoundingClientRect();
    // パネルごとの余白（高さ表示・間隔）と、見出し・床・追加ボタンの分を差し引く
    zoomTo(Math.min((r.width - 110 - pg.panels.length * 64) / totalW, (r.height - 100) / maxH));
  }

  // ---------- 画像で保存（お店に送る棚割図。パネル 1 台ごとに 1 枚） ----------
  const FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic","Meiryo","Noto Sans JP",sans-serif';

  function loadImg(src) {
    return new Promise((resolve) => {
      if (!src) { resolve(null); return; }
      const img = new Image();
      // クラウドの画像は CORS が許可されている場合のみ描画（許可がなければ画像なしで描く）
      if (/^https?:/.test(src)) img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  /** maxW に収まるように折り返す（最大 maxLines 行、あふれたら …） */
  function wrapText(ctx, text, maxW, maxLines) {
    const lines = [];
    let line = '';
    for (const ch of String(text)) {
      if (ctx.measureText(line + ch).width > maxW && line) {
        lines.push(line);
        line = ch;
        if (lines.length === maxLines) break;
      } else line += ch;
    }
    if (lines.length < maxLines && line) lines.push(line);
    else if (lines.length === maxLines && line) {
      let last = lines[maxLines - 1];
      while (last && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1);
      lines[maxLines - 1] = last + '…';
    }
    return lines;
  }

  async function panelImage(pg, panel, pi, map) {
    const k = 1; // 1mm = 1px（さらに 2 倍の解像度で出力）
    const DPR = 2;
    const M = 50;
    const headH = 96;
    const panelW = (panel.width + G.POST * 2) * k;
    const W = Math.max(panelW + M * 2 + 60, 640);
    const H = headH + panel.height * k + 40 + M;
    const ox = (W - panelW) / 2;
    const floorY = headH + panel.height * k;
    const X = (mm) => ox + (G.POST + mm) * k; // 内寸の左端からの mm → px
    const Y = (mm) => floorY - mm * k; // 床からの mm → px

    const canvas = document.createElement('canvas');
    canvas.width = W * DPR;
    canvas.height = H * DPR;
    const ctx = canvas.getContext('2d');
    ctx.scale(DPR, DPR);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);

    // 見出し
    ctx.fillStyle = '#222';
    ctx.textBaseline = 'top';
    ctx.font = `bold 24px ${FONT}`;
    ctx.fillText(wrapText(ctx, `${pg.name}　パネル${pi + 1}${panel.name ? `：${panel.name}` : ''}`, W - M * 2, 1)[0], M, 22);
    ctx.font = `14px ${FONT}`;
    ctx.fillStyle = '#555';
    ctx.fillText([pg.store, `W${fmt(panel.width)}×H${fmt(panel.height)}mm`, `${U.dateTime(pg.updatedAt)} 更新`].filter(Boolean).join('　／　'), M, 58);

    // 什器
    const top = Y(panel.height);
    ctx.fillStyle = '#f6ecda'; // 有孔ボード
    ctx.fillRect(ox + G.POST * k, top + G.TOP * k, panel.width * k, (panel.height - G.TOP - G.BASE) * k);
    ctx.fillStyle = 'rgba(150,120,80,.3)';
    for (let y = G.BASE + G.PITCH; y < panel.height - G.TOP; y += G.PITCH) {
      for (let x = G.PITCH / 2; x < panel.width; x += G.PITCH) {
        ctx.beginPath(); ctx.arc(X(x), Y(y), 1.6, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.fillStyle = '#fff';
    ctx.strokeStyle = '#c3c8ce';
    ctx.lineWidth = 1;
    for (const x of [ox, ox + (G.POST + panel.width) * k]) {
      ctx.fillRect(x, top, G.POST * k, panel.height * k - G.BASE * k);
      ctx.strokeRect(x + 0.5, top + 0.5, G.POST * k - 1, panel.height * k - G.BASE * k - 1);
    }
    ctx.fillRect(ox, top, panelW, G.TOP * k);
    ctx.strokeRect(ox + 0.5, top + 0.5, panelW - 1, G.TOP * k - 1);
    ctx.fillStyle = '#fff';
    ctx.fillRect(ox, Y(G.BASE), panelW, G.BASE * k * 0.45);
    ctx.strokeRect(ox + 0.5, Y(G.BASE) + 0.5, panelW - 1, G.BASE * k * 0.45);
    ctx.fillStyle = '#9aa0a8';
    for (const cx of [ox + 40 * k, ox + panelW - 40 * k]) {
      ctx.beginPath(); ctx.arc(cx, floorY - 16 * k, 15 * k, 0, Math.PI * 2); ctx.fill();
    }
    ctx.strokeStyle = '#777';
    ctx.beginPath(); ctx.moveTo(M / 2, floorY + 0.5); ctx.lineTo(W - M / 2, floorY + 0.5); ctx.stroke();

    // 商品の画像を先に読み込む
    const lays = panel.parts.map((part) => layout(part, map));
    const imgs = new Map();
    await Promise.all([...new Set(lays.flat().map((L) => L.p?.image).filter(Boolean))]
      .map(async (ref) => imgs.set(ref, await loadImg(Images.url(ref)))));

    let missing = 0;
    const names = [];
    panel.parts.forEach((part, ki) => {
      const hook = isHook(part);
      // 棚板・フックバー
      ctx.fillStyle = hook ? '#e3e7eb' : '#f1e0c0';
      ctx.fillRect(ox + G.POST * k - 3, Y(part.y), panel.width * k + 6, thick(part) * k);
      ctx.strokeStyle = hook ? '#aab1b9' : '#cfb488';
      ctx.strokeRect(ox + G.POST * k - 2.5, Y(part.y) + 0.5, panel.width * k + 5, thick(part) * k - 1);
      lays[ki].forEach((L) => {
        const img = L.p ? imgs.get(L.p.image) : null;
        if (L.p?.image && !img) missing++;
        const color = L.p ? colorOf(L.p) : '#bbb';
        for (let r = 0; r < L.rows; r++) {
          for (let c = 0; c < L.cols; c++) {
            const cx = X(L.x + c * L.cw);
            const cy = Y(L.bottom + (r + 1) * L.ch);
            const cw = L.cw * k;
            const ch = L.ch * k;
            if (hook) { // フック
              ctx.strokeStyle = '#8a9098'; ctx.lineWidth = 2;
              ctx.beginPath(); ctx.moveTo(cx + cw / 2, Y(part.y - G.BAR_T)); ctx.lineTo(cx + cw / 2, cy + 6); ctx.stroke();
              ctx.lineWidth = 1;
            }
            if (img) { // 縦横比を保ったまま、入力寸法の枠に収める
              const sc = Math.min(cw / img.naturalWidth, ch / img.naturalHeight);
              const iw = img.naturalWidth * sc;
              const ih = img.naturalHeight * sc;
              ctx.drawImage(img, cx + (cw - iw) / 2, hook ? cy : cy + ch - ih, iw, ih);
            } else {
              ctx.fillStyle = color;
              ctx.fillRect(cx, cy, cw, ch);
            }
            ctx.strokeStyle = 'rgba(0,0,0,.25)';
            ctx.strokeRect(cx + 0.5, cy + 0.5, cw - 1, ch - 1);
          }
        }
        // 商品名（画像の下）
        const below = hook ? Y(L.bottom) : Y(part.y - G.SHELF_T);
        names.push({ x: X(L.x), y: below + 3, w: L.w * k, text: (L.p ? L.p.name : '不明な商品') + (L.it.facings > 1 ? `（${L.it.facings}F）` : '') });
      });
    });
    // 名前は最後に描き、白地を敷いて読みやすくする
    ctx.font = `12px ${FONT}`;
    ctx.textBaseline = 'top';
    for (const n of names) {
      const lines = wrapText(ctx, n.text, Math.max(n.w - 4, 30), 2);
      const tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
      ctx.fillStyle = 'rgba(255,255,255,.9)';
      ctx.fillRect(n.x + (n.w - tw) / 2 - 3, n.y - 1, tw + 6, lines.length * 15 + 2);
      ctx.fillStyle = '#111';
      lines.forEach((l, i) => ctx.fillText(l, n.x + (n.w - ctx.measureText(l).width) / 2, n.y + i * 15));
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    return { blob, missing };
  }

  /** panelId を省略すると、全パネルを 1 台ずつ別の画像で保存 */
  async function exportImages(panelId) {
    const pg = plan();
    if (!pg) return;
    const map = productMap();
    const targets = pg.panels.map((panel, pi) => ({ panel, pi })).filter((x) => !panelId || x.panel.id === panelId);
    toast('画像を作成中…', '', 0);
    try {
      let missing = 0;
      for (const { panel, pi } of targets) {
        const r = await panelImage(pg, panel, pi, map);
        const blob = r.blob;
        missing += r.missing;
        U.download(`${U.safeName(pg.name)}_パネル${pi + 1}${panel.name ? '_' + U.safeName(panel.name) : ''}.png`, blob);
        if (targets.length > 1) await new Promise((r) => setTimeout(r, 400)); // 連続ダウンロードの取りこぼし防止
      }
      const done = targets.length > 1 ? `パネル ${targets.length} 台分の画像を保存しました` : '画像を保存しました';
      if (missing) toast(`${done}。商品画像 ${missing} 件を描けなかったため色の枠で表示しています（クラウドの画像の場合は docs/firebase-setup.md の CORS 設定を確認してください）`, '', 9000);
      else toast(done, 'ok');
    } catch (e) {
      console.error(e);
      toast(`画像を作成できませんでした：${e.message || e}`, 'bad', 6000);
    }
  }

  // ---------- ログイン ----------
  function showAuth(message, mode = '') {
    el.auth.hidden = false;
    $('#auth-message').textContent = message;
    $('#btn-sign-in').hidden = mode !== 'signin';
    $('#btn-sign-out-denied').hidden = mode !== 'denied';
  }

  function renderUserBox(user) {
    el.userBox.hidden = false;
    el.userBox.innerHTML = `<div class="menu-label">アカウント</div>
      <div class="user-name" title="${esc(user.email)}">${esc(user.email)}</div>
      <button data-action="sign-out">ログアウト</button>`;
  }

  // ---------- アクション ----------
  const needPlan = (fn) => (...args) => { if (plan()) fn(...args); };
  const sel = () => ui.selection || {};
  const actions = {
    'pg-new': () => {
      el.pgForm.reset();
      el.pgDialog.returnValue = '';
      el.pgDialog.showModal();
    },
    'pg-duplicate': needPlan(() => {
      const src = plan();
      let id;
      Store.commit((st) => {
        const copy = { ...structuredClone(src), id: U.uid(), name: `${src.name} のコピー`, ...clonePlanogramParts(src) };
        st.planograms.push(copy);
        id = copy.id;
      });
      Store.setCurrent(id);
      ui.selection = null;
      toast('棚割を複製しました', 'ok');
    }),
    'pg-delete': needPlan(() => {
      const pg = plan();
      if (!confirm(`棚割「${pg.name}」を削除します。よろしいですか？`)) return;
      Store.commit((st) => { st.planograms.splice(st.planograms.indexOf(pg), 1); });
      ui.selection = null;
      toast('棚割を削除しました（「元に戻す」で戻せます）');
    }),
    'memo-toggle': () => {
      el.memo.hidden = !el.memo.hidden;
      if (!el.memo.hidden) $('#pg-note').focus();
    },
    undo: () => Store.undo(),
    redo: () => Store.redo(),
    'view-chart': () => { ui.view = 'chart'; savePrefs(); scheduleRender(); },
    'view-table': () => { ui.view = 'table'; savePrefs(); scheduleRender(); },
    'zoom-fit': zoomFit,
    'export-json': exportPlanogramJSON,
    'import-json': () => importJSONFile('planogram'),
    'export-table-csv': exportTableCSV,
    'export-images': needPlan(() => exportImages()),
    'panel-image': (btn) => exportImages(btn.dataset.panelId),
    print: needPlan(() => {
      if (ui.view === 'chart') zoomFit();
      setTimeout(() => window.print(), 150);
    }),
    backup,
    restore: () => importJSONFile('backup'),
    'load-sample': loadSample,
    'sign-in': async () => {
      try {
        await Cloud.signIn();
      } catch (e) {
        if (e?.code !== 'auth/popup-closed-by-user' && e?.code !== 'auth/cancelled-popup-request') {
          showAuth(`ログインできませんでした（${e.code || e.message}）`, 'signin');
        }
      }
    },
    'sign-out': async () => { await Cloud.signOut(); location.reload(); },
    'product-new': () => openProductDialog(),
    'product-copy': () => {
      const p = Store.products.find((x) => x.id === editingProductId);
      el.productDialog.close('cancel');
      if (p) openProductDialog(null, p);
    },
    'product-delete': () => {
      const id = editingProductId;
      el.productDialog.close('cancel');
      deleteProduct(id);
    },
    'image-pick': async () => { const [f] = await U.pickFiles('image/*'); handleDialogImage(f); },
    'image-clear': () => setDialogImage(''),
    'products-import': importProductsCSV,
    'products-export': exportProductsCSV,
    'products-template': exportTemplateCSV,
    'images-bulk': bulkImages,
    step: (btn) => step(btn.dataset.field, Number(btn.dataset.delta)),
    'item-move': (btn) => moveItem(sel().id, Number(btn.dataset.dx || 0), Number(btn.dataset.dy || 0)),
    'item-delete': () => deleteItem(sel().id),
    'item-edit-product': () => {
      const loc = locateItem(plan(), sel().id);
      if (loc) openProductDialog(loc.item.productId);
    },
    'part-fit': () => fillPart(sel().id),
    'part-spread': () => arrangePart(sel().id),
    'part-left': () => arrangePart(sel().id, true),
    'part-clear': () => {
      Store.commit(() => { const l = locatePart(plan(), sel().id); if (l) l.part.items = []; });
    },
    'part-type': () => {
      Store.commit(() => {
        const l = locatePart(plan(), sel().id);
        if (!l) return;
        l.part.type = isHook(l.part) ? 'shelf' : 'hook';
        l.part.y = clampY(l.panel, l.part, l.part.y);
        Store.sortParts(l.panel);
      });
    },
    'part-delete': () => deletePart(sel().id),
    'panel-add': (btn) => {
      const { panel, pi } = locatePanel(plan(), sel().id);
      addPanel(pi + Number(btn.dataset.pos), panel);
    },
    'panel-add-end': () => addPanel(plan().panels.length),
    'panel-duplicate': () => {
      let newId;
      Store.commit(() => {
        const pg = plan();
        const { panel, pi } = locatePanel(pg, sel().id);
        const c = clonePanel(panel);
        pg.panels.splice(pi + 1, 0, c);
        newId = c.id;
      });
      select({ type: 'panel', id: newId });
    },
    'panel-delete': () => {
      const { panel, pi } = locatePanel(plan(), sel().id);
      const n = panel.parts.reduce((a, s) => a + s.items.length, 0);
      if (n && !confirm(`パネル${pi + 1}には ${n} 件の商品が配置されています。削除しますか？`)) return;
      Store.commit(() => {
        const pg = plan();
        if (pg.panels.length > 1) pg.panels.splice(pi, 1);
      });
      select(null);
    },
    'show-warnings': () => { ui.selection = null; ui.view = 'chart'; scheduleRender(); },
  };

  // ---------- ドラッグ＆ドロップ ----------
  /** ポインタ位置にあるパネルと、パネル内の座標（mm） */
  function panelAt(e) {
    let best = null;
    for (const b of $$('.panel-body', el.canvas)) {
      const r = b.getBoundingClientRect();
      if (e.clientY < r.top - 60 || e.clientY > r.bottom + 60) continue;
      const dx = e.clientX < r.left ? r.left - e.clientX : e.clientX > r.right ? e.clientX - r.right : 0;
      if (dx <= 40 && (!best || dx < best.dx)) best = { b, r, dx };
    }
    const loc = best && locatePanel(plan(), best.b.dataset.panelBody);
    if (!loc) return null;
    const s = ui.scale;
    return { ...loc, r: best.r, x: (e.clientX - best.r.left) / s - G.POST, y: loc.panel.height - (e.clientY - best.r.top) / s };
  }

  /** 棚板・フックバーの落とし先 */
  function partTarget(e) {
    const at = panelAt(e);
    if (!at) return null;
    const src = drag.type === 'part' ? locatePart(plan(), drag.partId) : null;
    const type = src ? src.part.type : drag.partType;
    const t = type === 'hook' ? G.BAR_T : G.SHELF_T;
    const y = U.clamp(Store.snap(at.y + (src ? drag.grab : t / 2)), G.BASE + t, yMax(at.panel));
    return { at, y, type };
  }

  /** ドラッグ中の商品の大きさ（mm）。積み段数は棚板のときだけ */
  function dragSize(part, map) {
    const src = drag.type === 'item' ? locateItem(plan(), drag.itemId) : null;
    const p = map.get(src ? src.item.productId : drag.productId);
    const facings = src ? src.item.facings : 1;
    const rows = src && !isHook(part) ? src.item.stack : 1;
    return { w: (p ? p.width : 60) * facings, h: (p ? p.height : 100) * rows };
  }

  /** 商品の落とし先：いちばん近い棚板・フックバーと、置く位置（ドロップした場所。隣と重なるときは隣にぴったり付ける） */
  function itemTarget(e) {
    const at = panelAt(e);
    if (!at || !at.panel.parts.length) return null;
    const map = productMap();
    let best = null;
    for (const part of at.panel.parts) {
      const lay = layout(part, map);
      const zh = Math.max(120, ...lay.map((L) => L.h));
      const lo = isHook(part) ? part.y - G.BAR_T - zh : part.y - G.SHELF_T;
      const hi = isHook(part) ? part.y : part.y + zh;
      const d = at.y < lo ? lo - at.y : at.y > hi ? at.y - hi : 0;
      if (!best || d < best.d) best = { part, lay, d };
    }
    if (best.d > 250) return null;
    const { part } = best;
    const { w, h } = dragSize(part, map);
    const W = at.panel.width;
    const others = best.lay.filter((L) => !(drag.type === 'item' && L.it.id === drag.itemId));
    const free = (x) => x >= 0 && x + w <= W && !others.some((M) => overlaps(x, x + w, M.x, M.x + M.w));
    const grab = drag.type === 'item' ? drag.grab : w / 2;
    let x = U.clamp(snapX(at.x - grab), 0, Math.max(0, W - w));
    if (!free(x)) {
      const cands = others.flatMap((M) => [M.x - w, M.x + M.w]).filter(free).sort((a, b) => Math.abs(a - x) - Math.abs(b - x));
      if (cands.length && Math.abs(cands[0] - x) <= w) x = cands[0];
    }
    const bottom = isHook(part) ? part.y - G.BAR_T - h : part.y;
    return { at, part, x, w, h, lo: bottom, hi: bottom + h };
  }

  function showIndicator(box, label = '', horizontal = false, frame = false) {
    const ind = el.indicator;
    ind.classList.toggle('h', horizontal);
    ind.classList.toggle('box', frame);
    Object.assign(ind.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
    ind.firstElementChild.textContent = label;
    ind.firstElementChild.hidden = !label;
    ind.hidden = false;
  }

  function onCanvasDragOver(e) {
    if (!drag) return;
    const s = ui.scale;
    if (drag.type === 'newpart' || drag.type === 'part') {
      const t = partTarget(e);
      if (!t) { el.indicator.hidden = true; return; }
      e.preventDefault();
      e.dataTransfer.dropEffect = drag.type === 'part' ? 'move' : 'copy';
      showIndicator({ left: t.at.r.left + G.POST * s, top: t.at.r.top + (t.at.panel.height - t.y) * s - 1, width: t.at.panel.width * s, height: 3 },
        `${t.type === 'hook' ? 'フックバー' : '棚板'} ${fmt(t.y)}mm`, true);
      return;
    }
    const t = itemTarget(e);
    if (!t) { el.indicator.hidden = true; return; }
    e.preventDefault();
    e.dataTransfer.dropEffect = drag.type === 'product' ? 'copy' : 'move';
    showIndicator({ left: t.at.r.left + (G.POST + t.x) * s, top: t.at.r.top + (t.at.panel.height - t.hi) * s, width: t.w * s, height: (t.hi - t.lo) * s },
      `左から ${fmt(t.x)}mm`, false, true);
  }

  function onCanvasDrop(e) {
    if (!drag) return;
    el.indicator.hidden = true;
    const d = drag;
    if (d.type === 'newpart' || d.type === 'part') {
      const t = partTarget(e);
      if (!t) return;
      e.preventDefault();
      if (d.type === 'newpart') { addPart(t.at.panel.id, d.partType, t.y); return; }
      Store.commit(() => {
        const pg = plan();
        const src = locatePart(pg, d.partId);
        const dest = locatePanel(pg, t.at.panel.id);
        if (!src || !dest) return;
        if (src.panel !== dest.panel) {
          src.panel.parts.splice(src.panel.parts.indexOf(src.part), 1);
          dest.panel.parts.push(src.part);
        }
        src.part.y = clampY(dest.panel, src.part, t.y);
        Store.sortParts(dest.panel);
      });
      select({ type: 'part', id: d.partId });
      return;
    }
    const t = itemTarget(e);
    if (!t) return;
    e.preventDefault();
    let selectId = null;
    Store.commit(() => {
      const pg = plan();
      const map = productMap();
      const dest = locatePart(pg, t.part.id);
      if (!dest) return;
      fixPositions(dest.part, map);
      let it;
      if (d.type === 'product') {
        it = Store.makeItem(d.productId);
      } else {
        const src = locateItem(pg, d.itemId);
        if (!src) return;
        fixPositions(src.part, map);
        src.part.items.splice(src.part.items.indexOf(src.item), 1);
        it = src.item;
      }
      it.x = t.x;
      dest.part.items.push(it);
      dest.part.items.sort((a, b) => a.x - b.x);
      selectId = it.id;
    });
    if (selectId) select({ type: 'item', id: selectId });
  }

  /** パーツ一覧（左）をクリック：選択中（なければ 1 枚目）のパネルの空いている高さに付ける */
  function addPartByClick(type) {
    const pg = plan();
    if (!pg) return;
    const { panel } = selectedPanel(pg) || { panel: pg.panels[0] };
    addPart(panel.id, type, freeY(panel, type));
  }

  /** 商品をドラッグするときは、パネル上の大きさの画像だけを表示する（商品情報は出さない） */
  function setProductDragImage(e, productId) {
    const p = Store.products.find((x) => x.id === productId);
    if (!p || !e.dataTransfer.setDragImage) return;
    const ghost = $('#drag-ghost');
    const w = Math.max(16, Math.round(p.width * ui.scale));
    const h = Math.max(16, Math.round(p.height * ui.scale));
    const src = Images.url(p.image);
    Object.assign(ghost.style, {
      width: `${w}px`, height: `${h}px`, backgroundColor: src ? 'transparent' : colorOf(p),
      backgroundImage: src ? `url("${U.cssUrl(src)}")` : 'none',
    });
    e.dataTransfer.setDragImage(ghost, w / 2, h / 2);
  }

  // ---------- イベント ----------
  function bindEvents() {
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (btn && actions[btn.dataset.action] && !btn.disabled) {
        if (btn.closest('.menu')) btn.closest('.menu').open = false;
        if (btn.type === 'button' || !btn.closest('form')) e.preventDefault();
        actions[btn.dataset.action](btn);
      }
      $$('details.menu[open]').forEach((m) => { if (!m.contains(e.target)) m.open = false; });
      if (!el.memo.hidden && !e.target.closest('.memo-wrap')) el.memo.hidden = true;
    });

    el.pgSelect.addEventListener('change', () => { ui.selection = null; Store.setCurrent(el.pgSelect.value); });
    $$('[data-pg-field]').forEach((f) => {
      f.addEventListener('change', () => setField(`pg.${f.dataset.pgField}`, f.value));
      if (f.tagName === 'INPUT') f.addEventListener('keydown', (e) => { if (e.key === 'Enter') f.blur(); });
    });

    // キャンバス：選択
    el.canvas.addEventListener('click', (e) => {
      if (e.target.closest('[data-action]')) return;
      const item = e.target.closest('.item, .item-name');
      const part = e.target.closest('[data-part]');
      const panel = e.target.closest('[data-panel-head], .panel-body');
      if (item) select({ type: 'item', id: item.dataset.item });
      else if (part) select({ type: 'part', id: part.dataset.part });
      else if (panel) select({ type: 'panel', id: panel.closest('.panel').dataset.panel });
      else { ui.highlight = null; select(null); }
    });
    el.canvas.addEventListener('dblclick', (e) => {
      const item = e.target.closest('.item');
      if (!item) return;
      const loc = locateItem(plan(), item.dataset.item);
      if (loc && productMap().has(loc.item.productId)) openProductDialog(loc.item.productId);
    });
    el.canvas.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomTo(ui.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    el.table.addEventListener('click', (e) => {
      const tr = e.target.closest('[data-select-item]');
      if (tr) { ui.view = 'chart'; savePrefs(); select({ type: 'item', id: tr.dataset.selectItem }); }
    });

    // 左：パーツ一覧と設定
    el.palette.addEventListener('dragstart', (e) => {
      const card = e.target.closest('[data-new-part]');
      if (!card) return;
      drag = { type: 'newpart', partType: card.dataset.newPart };
      e.dataTransfer.setData('text/plain', card.dataset.newPart);
      e.dataTransfer.effectAllowed = 'copy';
    });
    el.palette.addEventListener('click', (e) => {
      const card = e.target.closest('[data-new-part]');
      if (card) addPartByClick(card.dataset.newPart);
    });
    el.palette.addEventListener('dragover', (e) => {
      if (drag?.type === 'part') { e.preventDefault(); el.palette.classList.add('trash'); }
    });
    el.palette.addEventListener('dragleave', () => el.palette.classList.remove('trash'));
    el.palette.addEventListener('drop', (e) => {
      el.palette.classList.remove('trash');
      if (drag?.type !== 'part') return;
      e.preventDefault();
      const id = drag.partId;
      drag = null;
      deletePart(id);
    });
    el.inspector.addEventListener('change', (e) => {
      const f = e.target.dataset.field;
      if (f && !e.target.matches('button')) setField(f, e.target.value);
    });
    el.inspector.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('input[data-field]')) e.target.blur();
    });
    el.inspector.addEventListener('click', (e) => {
      const li = e.target.closest('[data-goto-id]');
      if (li) select({ type: li.dataset.gotoType, id: li.dataset.gotoId });
    });

    // 右：商品リスト
    el.search.addEventListener('input', () => { ui.search = el.search.value; scheduleRender(); });
    el.filterTitle.addEventListener('change', () => { ui.filterTitle = el.filterTitle.value; scheduleRender(); });
    el.filterKind.addEventListener('change', () => { ui.filterKind = el.filterKind.value; scheduleRender(); });
    el.unplaced.addEventListener('change', () => { ui.unplaced = el.unplaced.checked; scheduleRender(); });
    el.productList.addEventListener('click', (e) => {
      const row = e.target.closest('.product');
      if (!row) return;
      ui.highlight = ui.highlight === row.dataset.product ? null : row.dataset.product;
      scheduleRender();
    });
    el.productList.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.product');
      if (row) openProductDialog(row.dataset.product);
    });
    el.productList.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.product');
      if (!row) return;
      drag = { type: 'product', productId: row.dataset.product };
      e.dataTransfer.setData('text/plain', row.dataset.product);
      setProductDragImage(e, row.dataset.product);
      e.dataTransfer.effectAllowed = 'copy';
    });
    // 商品リストへドロップ ＝ 外す
    el.productList.addEventListener('dragover', (e) => {
      if (drag?.type === 'item') { e.preventDefault(); el.productList.classList.add('trash'); }
    });
    el.productList.addEventListener('dragleave', () => el.productList.classList.remove('trash'));
    el.productList.addEventListener('drop', (e) => {
      el.productList.classList.remove('trash');
      if (drag?.type !== 'item') return;
      e.preventDefault();
      deleteItem(drag.itemId);
      drag = null;
    });

    // 中央：パネル
    el.canvas.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.item');
      const part = e.target.closest('[data-part]');
      if (item) {
        const at = panelAt(e);
        const loc = locateItem(plan(), item.dataset.item);
        const L = loc && layout(loc.part, productMap()).find((x) => x.it === loc.item);
        drag = { type: 'item', itemId: item.dataset.item, grab: at && L ? at.x - L.x : 0 };
        e.dataTransfer.setData('text/plain', item.dataset.item);
        e.dataTransfer.effectAllowed = 'move';
        requestAnimationFrame(() => item.classList.add('dragging'));
      } else if (part) {
        const loc = locatePart(plan(), part.dataset.part);
        const at = panelAt(e);
        drag = { type: 'part', partId: part.dataset.part, grab: loc && at ? loc.part.y - at.y : 0 };
        e.dataTransfer.setData('text/plain', part.dataset.part);
        e.dataTransfer.effectAllowed = 'move';
        ui.selection = { type: 'part', id: part.dataset.part };
        requestAnimationFrame(() => $$(`[data-part="${part.dataset.part}"]`).forEach((x) => x.classList.add('dragging')));
      }
    });
    el.canvas.addEventListener('dragover', onCanvasDragOver);
    el.canvas.addEventListener('dragleave', (e) => {
      if (!el.canvas.contains(e.relatedTarget)) el.indicator.hidden = true;
    });
    el.canvas.addEventListener('drop', (e) => { onCanvasDrop(e); drag = null; });
    document.addEventListener('dragend', () => {
      drag = null;
      el.indicator.hidden = true;
      $$('.dragging').forEach((x) => x.classList.remove('dragging'));
      $$('.trash').forEach((x) => x.classList.remove('trash'));
    });

    el.zoom.addEventListener('input', () => zoomTo(Number(el.zoom.value)));

    // 商品ダイアログ
    const drop = $('#image-drop');
    drop.addEventListener('click', () => actions['image-pick']());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); actions['image-pick'](); } });
    drop.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); drop.classList.add('over'); } });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      handleDialogImage(e.dataTransfer.files[0]);
    });
    el.productDialog.addEventListener('paste', (e) => {
      const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
      if (file) { e.preventDefault(); handleDialogImage(file); }
    });
    el.productForm.elements.kind.addEventListener('change', () => {
      const f = el.productForm.elements;
      const prev = Store.KINDS[el.productForm.dataset.kind];
      const next = Store.KINDS[f.kind.value];
      el.productForm.dataset.kind = f.kind.value;
      if (!next) return;
      for (const k of ['width', 'height', 'depth']) {
        const cur = U.num(f[k].value, 0);
        if (!cur || (prev && cur === prev[k])) f[k].value = next[k];
      }
    });
    el.productDialog.addEventListener('close', () => {
      if (el.productDialog.returnValue === 'ok' && !saveProductFromForm()) {
        el.productDialog.returnValue = '';
        el.productDialog.showModal();
      }
    });

    // 新規作成ダイアログ
    el.pgDialog.addEventListener('close', () => {
      if (el.pgDialog.returnValue !== 'ok') return;
      const d = Object.fromEntries(new FormData(el.pgForm).entries());
      const opts = {
        name: String(d.name).trim() || '新しい棚割',
        store: String(d.store || '').trim(),
        panels: U.clamp(Math.round(U.num(d.panels, 1)), 1, 30),
        width: U.clamp(Math.round(U.num(d.width, 900)), 300, 3000),
        height: U.clamp(Math.round(U.num(d.height, 1500)), 600, 3000),
      };
      let id;
      Store.commit((st) => {
        const pg = Store.makePlanogram(opts);
        st.planograms.push(pg);
        id = pg.id;
      });
      Store.setCurrent(id);
      ui.selection = null;
      toast('棚割を作成しました。左の棚板・フックバーをパネルにドラッグしてください', 'ok', 5000);
      requestAnimationFrame(() => requestAnimationFrame(zoomFit));
    });

    // キーボード
    document.addEventListener('keydown', (e) => {
      const typing = e.target.closest('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]');
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) Store.redo(); else Store.undo(); return; }
      if (mod && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); Store.redo(); return; }
      if (typing || mod || !started) return;
      if (e.key === 'Escape') { ui.selection = null; ui.highlight = null; el.memo.hidden = true; scheduleRender(); return; }
      const s = ui.selection;
      let keys = {};
      if (s?.type === 'item') {
        keys = {
          Delete: () => deleteItem(s.id),
          Backspace: () => deleteItem(s.id),
          '+': () => step('item.facings', 1),
          ';': () => step('item.facings', 1),
          '-': () => step('item.facings', -1),
          ArrowLeft: () => moveItem(s.id, e.shiftKey ? -50 : -10, 0),
          ArrowRight: () => moveItem(s.id, e.shiftKey ? 50 : 10, 0),
          ArrowUp: () => moveItem(s.id, 0, -1),
          ArrowDown: () => moveItem(s.id, 0, 1),
        };
      } else if (s?.type === 'part') {
        keys = {
          Delete: () => deletePart(s.id),
          Backspace: () => deletePart(s.id),
          ArrowUp: () => step('part.y', G.PITCH),
          ArrowDown: () => step('part.y', -G.PITCH),
        };
      }
      if (keys[e.key]) { e.preventDefault(); keys[e.key](); }
    });

    window.addEventListener('storage', (e) => {
      if (e.key === Store.LOCAL_KEY && Store.backend?.name === 'local') toast('別のタブでデータが更新されました。再読み込みすると反映されます。', '', 6000);
    });
    window.addEventListener('beforeunload', (e) => {
      if (uploading || cloudStatus.pending) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  // ---------- 起動 ----------
  function onStoreChange(info) {
    if (info?.remote) {
      const pg = plan();
      if (pg && info.remote.includes('g:' + pg.id) && pg.updatedBy && pg.updatedBy !== Store.user()) {
        toast(`${pg.updatedBy} さんがこの棚割を更新しました`, '', 4000);
      }
    }
    scheduleRender();
  }

  async function startWith(backend) {
    await Store.start(backend);
    started = true;
    render();
    const refs = Store.products.map((p) => p.image);
    Images.preload(refs);
    if (backend.name === 'local') Images.cleanup(refs);
  }

  async function boot() {
    bindEvents();
    Store.subscribe(onStoreChange);
    Images.onLoad(scheduleRender);

    if (!Cloud.enabled) {
      await startWith(Store.LocalBackend);
      return;
    }

    showAuth('接続しています…');
    try {
      await Cloud.init();
    } catch (e) {
      console.error(e);
      showAuth('Firebase に接続できませんでした。ネットワークと js/config.js の設定を確認してください。');
      return;
    }
    Images.setUploader(Cloud.uploadImage);
    Cloud.onStatus((s) => { cloudStatus = s; scheduleRender(); });
    let starting = false;
    const allowed = Cloud.domains.map((d) => '@' + d).join('、');
    Cloud.onAuth(async (user) => {
      if (!user) {
        if (starting) { location.reload(); return; }
        showAuth(`社内の Google アカウント${allowed ? `（${allowed}）` : ''}でログインしてください。`, 'signin');
        return;
      }
      if (!Cloud.isAllowed(user)) {
        showAuth(`${user.email} ではこのツールを利用できません。${allowed} のアカウントでログインしてください。`, 'denied');
        return;
      }
      if (starting) return;
      starting = true;
      showAuth('データを読み込んでいます…');
      try {
        await startWith(Cloud.backend(user));
        el.auth.hidden = true;
        renderUserBox(user);
      } catch (e) {
        console.error(e);
        starting = false;
        showAuth(`データを読み込めませんでした（${e.code || e.message}）。アクセス権を管理者に確認してください。`, 'denied');
      }
    });
    if (Cloud.emulator) window.__tanawari = { Cloud, Store };
  }

  boot();
})();
