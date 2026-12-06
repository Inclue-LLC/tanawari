'use strict';

(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const { esc, fmt } = U;

  // ---------- UI 状態（履歴に残さない） ----------
  const PREF_KEY = 'tanawari.ui';
  const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } })();
  const ui = {
    scale: U.clamp(U.num(prefs.scale, 0.35), 0.08, 1.5),
    view: prefs.view === 'table' ? 'table' : 'chart',
    colorBy: ['title', 'character', 'kind'].includes(prefs.colorBy) ? prefs.colorBy : 'title',
    showImages: prefs.showImages !== false,
    selection: null, // { type: 'item' | 'shelf' | 'bay', id }
    highlight: null, // productId
    search: '',
    filterTitle: '',
    filterKind: '',
    unplaced: false,
  };
  const savePrefs = () => {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({ scale: ui.scale, view: ui.view, colorBy: ui.colorBy, showImages: ui.showImages }));
    } catch { /* 保存できない環境では無視 */ }
  };

  let started = false;
  let drag = null; // { type: 'product', productId } | { type: 'item', itemId }
  let editingProductId = null;
  let uploading = 0;
  let cloudStatus = { pending: 0, error: null };

  const el = {
    pgSelect: $('#pg-select'), canvas: $('#canvas'), table: $('#table-view'),
    inspector: $('#inspector'), productList: $('#product-list'), search: $('#product-search'),
    filterTitle: $('#filter-title'), filterKind: $('#filter-kind'), unplaced: $('#filter-unplaced'),
    status: $('#statusbar'), zoom: $('#zoom'), zoomLabel: $('#zoom-label'), indicator: $('#drop-indicator'),
    toast: $('#toast'), colorBy: $('#color-by'), showImages: $('#show-images'),
    productDialog: $('#product-dialog'), productForm: $('#product-form'),
    pgDialog: $('#pg-dialog'), pgForm: $('#pg-form'), printTitle: $('#print-title'),
    auth: $('#auth-screen'), userBox: $('#user-box'),
  };

  // ---------- 参照・計算 ----------
  const plan = () => Store.current();
  const productMap = () => new Map(Store.products.map((p) => [p.id, p]));

  function locateItem(pg, id) {
    if (!pg) return null;
    for (let bi = 0; bi < pg.bays.length; bi++) {
      const bay = pg.bays[bi];
      for (let si = 0; si < bay.shelves.length; si++) {
        const shelf = bay.shelves[si];
        const index = shelf.items.findIndex((i) => i.id === id);
        if (index >= 0) return { bay, shelf, bi, si, index, item: shelf.items[index] };
      }
    }
    return null;
  }
  function locateShelf(pg, id) {
    if (!pg) return null;
    for (let bi = 0; bi < pg.bays.length; bi++) {
      const si = pg.bays[bi].shelves.findIndex((s) => s.id === id);
      if (si >= 0) return { bay: pg.bays[bi], shelf: pg.bays[bi].shelves[si], bi, si };
    }
    return null;
  }
  function locateBay(pg, id) {
    if (!pg) return null;
    const bi = pg.bays.findIndex((b) => b.id === id);
    return bi >= 0 ? { bay: pg.bays[bi], bi } : null;
  }

  const isHook = (shelf) => shelf.type === 'hook';
  const shelfUsed = (shelf, map) =>
    shelf.items.reduce((a, it) => a + (map.get(it.productId)?.width || 0) * it.facings, 0);
  /** 1 フェイスあたりの奥行方向の数（フックは掛け数、棚は奥行の列数） */
  function depthCount(p, bay, shelf) {
    if (!p || !(p.depth > 0)) return 1;
    return Math.max(1, Math.floor((isHook(shelf) ? shelf.hookLength : bay.depth) / p.depth));
  }
  const stackOf = (it, shelf) => (isHook(shelf) ? 1 : it.stack);
  const qty = (it, p, bay, shelf) => it.facings * stackOf(it, shelf) * depthCount(p, bay, shelf);
  const bayTotalHeight = (bay) => bay.base + bay.shelves.reduce((a, s) => a + s.height, 0);
  const groupKey = (p) => p[ui.colorBy] || p.title || p.kind || p.name;
  const colorOf = (p) => U.colorFor(groupKey(p));
  const shortLabel = (p) => [p.character, p.kind].filter(Boolean).join(' ') || p.name;
  const shelfLabel = (shelf) => (isHook(shelf) ? 'フック' : '棚');

  function analyze(pg, map) {
    const warnings = [];
    const r = { warnings, shelves: 0, faces: 0, used: 0, cap: 0, amount: 0, units: 0, sku: new Set() };
    if (!pg) return { ...r, sku: 0, usage: 0 };
    pg.bays.forEach((bay, bi) => {
      const total = bayTotalHeight(bay);
      if (total > bay.height) {
        warnings.push({ type: 'bay', id: bay.id, msg: `${bi + 1}本目：段の合計高さ ${fmt(total)}mm が什器高 ${fmt(bay.height)}mm を超えています` });
      }
      bay.shelves.forEach((sh, si) => {
        r.shelves++;
        const u = shelfUsed(sh, map);
        r.used += Math.min(u, bay.width);
        r.cap += bay.width;
        const where = `${bi + 1}本目 ${si + 1}段（${shelfLabel(sh)}）`;
        if (u > bay.width) warnings.push({ type: 'shelf', id: sh.id, msg: `${where}：幅が ${fmt(u - bay.width)}mm はみ出しています` });
        sh.items.forEach((it) => {
          r.faces += it.facings;
          const p = map.get(it.productId);
          if (!p) { warnings.push({ type: 'item', id: it.id, msg: `${where}：商品マスタにない商品があります` }); return; }
          r.sku.add(p.id);
          const q = qty(it, p, bay, sh);
          r.units += q;
          r.amount += q * p.price;
          if (p.height * stackOf(it, sh) > sh.height) warnings.push({ type: 'item', id: it.id, msg: `${where}：「${p.name}」が段の高さを超えています` });
          if (isHook(sh) && p.depth > sh.hookLength) warnings.push({ type: 'item', id: it.id, msg: `${where}：「${p.name}」がフックの長さより厚いです` });
          if (!isHook(sh) && p.depth > bay.depth) warnings.push({ type: 'item', id: it.id, msg: `${where}：「${p.name}」の奥行が棚より深いです` });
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
        || (s.type === 'shelf' && locateShelf(pg, s.id))
        || (s.type === 'bay' && locateBay(pg, s.id));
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
    else if (ui.view === 'chart') renderChart(pg, map);
    else renderTable(pg, map, stats);
    renderInspector(pg, map, stats);
    renderStatus(pg, stats);
  }

  function renderHeader(pg) {
    const list = Store.sortedPlanograms();
    el.pgSelect.innerHTML = list.length
      ? list.map((p) => `<option value="${esc(p.id)}" ${pg && p.id === pg.id ? 'selected' : ''}>${esc(p.name)}${p.store ? `（${esc(p.store)}）` : ''}</option>`).join('')
      : '<option value="">（棚割がありません）</option>';
    $('#btn-undo').disabled = !Store.canUndo();
    $('#btn-redo').disabled = !Store.canRedo();
    $('#tab-chart').classList.toggle('active', ui.view === 'chart');
    $('#tab-table').classList.toggle('active', ui.view === 'table');
    $$('[data-action="pg-duplicate"], [data-action="pg-delete"], [data-action="export-json"], [data-action="export-table-csv"]')
      .forEach((b) => { b.disabled = !pg; });
    el.canvas.hidden = !!pg && ui.view !== 'chart';
    el.table.hidden = !pg || ui.view !== 'table';
    el.zoom.value = ui.scale;
    el.zoomLabel.textContent = `1mm=${ui.scale.toFixed(2)}px`;
    el.colorBy.value = ui.colorBy;
    el.showImages.checked = ui.showImages;
    el.printTitle.textContent = pg ? `${pg.name}${pg.store ? ' ／ ' + pg.store : ''}　（${U.dateTime(pg.updatedAt)} 更新）` : '';
    document.title = pg ? `${pg.name} - 棚割作成ツール` : '棚割作成ツール';
  }

  function options(values, selected, allLabel) {
    return [`<option value="">${allLabel}</option>`,
      ...values.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(v)}</option>`)].join('');
  }
  const uniq = (arr) => [...new Set(arr.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));

  function thumb(p) {
    const src = ui.showImages ? Images.url(p.image) : '';
    return src
      ? `<img class="thumb" src="${esc(src)}" alt="" loading="lazy" draggable="false">`
      : `<span class="thumb" style="background:${colorOf(p)}"></span>`;
  }

  function renderProducts(pg) {
    const placed = new Map();
    pg?.bays.forEach((b) => b.shelves.forEach((s) => s.items.forEach((it) => {
      placed.set(it.productId, (placed.get(it.productId) || 0) + it.facings);
    })));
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

  function renderEmpty() {
    el.canvas.innerHTML = `<div class="empty-state">
      <h3>棚割がまだありません</h3>
      <p>「新規作成」で什器のひな形を選んで作成するか、サンプルデータで操作を試してください。</p>
      <div class="btn-row-inline">
        <button data-action="pg-new" class="primary">新規作成</button>
        <button data-action="load-sample">サンプルデータを追加</button>
      </div>
    </div>`;
  }

  function faceStyle(p, it, shelf, s) {
    const pw = (p ? p.width : 60) * s;
    const ph = (p ? p.height : 100) * s;
    const fullH = (p ? p.height : 100) * stackOf(it, shelf);
    const w = pw * it.facings;
    const h = Math.min(fullH, shelf.height) * s;
    let style = `width:${w}px;height:${h}px;`;
    if (!p) return style;
    const color = colorOf(p);
    const src = ui.showImages ? Images.url(p.image) : '';
    if (src) {
      style += `background-color:#fff;background-image:url("${U.cssUrl(src)}");background-size:${pw}px ${ph}px;background-repeat:repeat;background-position:left bottom;border-color:${color};`;
    } else {
      style += `color:${U.textColor(color)};background-color:${color};`
        + 'background-image:linear-gradient(to right, rgba(0,0,0,.28) 1px, transparent 1px),'
        + 'linear-gradient(to bottom, rgba(0,0,0,.18) 1px, transparent 1px);'
        + `background-size:${pw}px 100%, 100% ${ph}px;background-position:left top, left bottom;`;
    }
    return style;
  }

  function renderChart(pg, map) {
    const s = ui.scale;
    const sel = ui.selection || {};
    const bays = pg.bays.map((bay, bi) => {
      const total = bayTotalHeight(bay);
      const shelves = bay.shelves.map((sh, si) => {
        const used = shelfUsed(sh, map);
        const over = used - bay.width;
        const hook = isHook(sh);
        const items = sh.items.map((it) => {
          const p = map.get(it.productId);
          const tooTall = p && p.height * stackOf(it, sh) > sh.height;
          const withImage = p && ui.showImages && Images.url(p.image);
          const cls = [
            'item',
            sel.type === 'item' && sel.id === it.id ? 'selected' : '',
            tooTall ? 'too-tall' : '',
            !p ? 'missing' : '',
            withImage ? 'has-image' : '',
            ui.highlight && p && ui.highlight === p.id ? 'highlight' : '',
            ui.highlight && (!p || ui.highlight !== p.id) ? 'dim' : '',
          ].filter(Boolean).join(' ');
          const title = p
            ? `${p.name}\n${[p.title, p.character, p.kind, p.sales].filter(Boolean).join(' ／ ')}\nJAN: ${p.jan || '-'}　${fmt(p.price)}円\n`
              + (hook
                ? `${it.facings}フェイス × 掛け数${depthCount(p, bay, sh)} = ${qty(it, p, bay, sh)}個`
                : `${it.facings}フェイス × ${it.stack}段積み × 奥${depthCount(p, bay, sh)}列 = ${qty(it, p, bay, sh)}個`)
            : '商品マスタにない商品';
          const label = p && !withImage ? `<span class="item-label">${esc(shortLabel(p))}</span>` : '';
          const badge = it.facings > 1 || stackOf(it, sh) > 1
            ? `<span class="item-f">${it.facings}F${stackOf(it, sh) > 1 ? `×${it.stack}` : ''}</span>` : '';
          const pins = hook ? `<div class="pins" style="--pw:${(p ? p.width : 60) * s}px"></div>` : '';
          return `<div class="${cls}" draggable="true" data-item="${esc(it.id)}" title="${esc(title)}">${pins}<div class="face" style="${esc(faceStyle(p, it, sh, s))}">${label}${badge}</div></div>`;
        }).join('');
        const selected = sel.type === 'shelf' && sel.id === sh.id;
        return `<div class="shelf ${hook ? 'hook' : ''} ${over > 0 ? 'over' : ''} ${selected ? 'selected' : ''}" data-shelf="${esc(sh.id)}" style="height:${sh.height * s}px">
          <div class="shelf-items">${items}</div>
          <div class="shelf-meta">${si + 1}${hook ? 'フック' : '段'} ${fmt(used)}/${fmt(bay.width)}${over > 0 ? ` <b>+${fmt(over)}</b>` : ''}</div>
        </div>`;
      }).join('');
      const selected = sel.type === 'bay' && sel.id === bay.id;
      return `<div class="bay ${selected ? 'selected' : ''}" data-bay="${esc(bay.id)}" style="width:${bay.width * s}px">
        <div class="bay-head" data-bay-head="${esc(bay.id)}" title="クリックで什器の設定">
          <b>${bi + 1}本目</b> ${esc(bay.name)}<small>W${fmt(bay.width)}</small>
        </div>
        <div class="bay-frame ${total > bay.height ? 'over' : ''}">
          ${shelves}
          <div class="bay-base" style="height:${Math.max(bay.base * s, 4)}px"></div>
        </div>
      </div>`;
    }).join('');
    el.canvas.innerHTML = `<div class="bays">${bays}<button class="add-bay" data-action="bay-add-end" title="右端に什器を追加">＋<br>本を<br>追加</button></div>`;
  }

  function renderTable(pg, map, stats) {
    const rows = [];
    const byProduct = new Map();
    const byChara = new Map();
    pg.bays.forEach((bay, bi) => bay.shelves.forEach((sh, si) => sh.items.forEach((it, ii) => {
      const p = map.get(it.productId);
      const q = qty(it, p, bay, sh);
      rows.push({ bi, si, ii, it, p, q, sh });
      if (!p) return;
      const a = byProduct.get(p.id) || { p, faces: 0, units: 0, places: 0 };
      a.faces += it.facings; a.units += q; a.places += 1;
      byProduct.set(p.id, a);
      const key = `${p.title}\u0000${p.character}`;
      const c = byChara.get(key) || { title: p.title, character: p.character, faces: 0, units: 0, amount: 0, sku: new Set() };
      c.faces += it.facings; c.units += q; c.amount += q * p.price; c.sku.add(p.id);
      byChara.set(key, c);
    })));
    const body = rows.map(({ bi, si, ii, it, p, q, sh }) => `<tr data-select-item="${esc(it.id)}">
        <td>${bi + 1}</td><td>${si + 1}</td><td>${shelfLabel(sh)}</td><td>${ii + 1}</td>
        <td class="mono">${esc(p?.jan || '')}</td><td>${p ? esc(p.name) : '<em>不明な商品</em>'}</td>
        <td>${esc(p?.title || '')}</td><td>${esc(p?.character || '')}</td><td>${esc(p?.kind || '')}</td>
        <td class="num">${it.facings}</td><td class="num">${stackOf(it, sh)}</td><td class="num">${fmt(q)}</td>
        <td class="num">${fmt((p?.width || 0) * it.facings)}</td><td class="num">${fmt(p?.price)}</td><td class="num">${fmt(q * (p?.price || 0))}</td>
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
      <h3>配置一覧 <small>（本・段は左上から。行クリックで棚割図の該当商品を選択）</small></h3>
      ${rows.length ? `<table class="grid">
        <thead><tr><th>本</th><th>段</th><th>種類</th><th>位置</th><th>JAN</th><th>商品名</th><th>作品</th><th>キャラ</th><th>種別</th><th>フェイス</th><th>積段</th><th>陳列量</th><th>占有幅mm</th><th>売価</th><th>陳列金額</th></tr></thead>
        <tbody class="clickable">${body}</tbody>
        <tfoot><tr><td colspan="9">合計</td><td class="num">${stats.faces}</td><td></td><td class="num">${fmt(stats.units)}</td><td></td><td></td><td class="num">${fmt(stats.amount)}</td></tr></tfoot>
      </table>` : '<p class="empty">-</p>'}
      <h3>商品別集計</h3>
      ${prodRows ? `<table class="grid">
        <thead><tr><th>JAN</th><th>商品名</th><th>作品</th><th>キャラ</th><th>種別</th><th>配置箇所</th><th>フェイス計</th><th>陳列量計</th><th>陳列金額</th></tr></thead>
        <tbody>${prodRows}</tbody></table>` : '<p class="empty">-</p>'}`;
  }

  function stepper(field, value, min = 1, max = 99) {
    return `<div class="stepper">
      <button data-action="step" data-field="${field}" data-delta="-1" tabindex="-1">−</button>
      <input type="number" data-field="${field}" min="${min}" max="${max}" step="1" value="${value}">
      <button data-action="step" data-field="${field}" data-delta="1" tabindex="-1">＋</button>
    </div>`;
  }

  function inspectorItem(pg, map) {
    const { item: it, bay, shelf, bi, si, index } = locateItem(pg, ui.selection.id);
    const p = map.get(it.productId);
    const hook = isHook(shelf);
    const img = p ? Images.url(p.image) : '';
    return `<h3>配置商品 <small>${bi + 1}本目 ${si + 1}段（${shelfLabel(shelf)}） ${index + 1}番目</small></h3>
      ${p ? `<div class="pcard">
        ${img ? `<img class="pcard-img" src="${esc(img)}" alt="">` : `<span class="pcard-img" style="background:${colorOf(p)}"></span>`}
        <div><div class="pname">${esc(p.name)}</div>
        <div class="psub">${esc([p.title, p.character].filter(Boolean).join(' ／ ') || '-')}<br>
        ${esc([p.kind, p.sales].filter(Boolean).join('・'))}　${fmt(p.price)}円<br>
        JAN ${esc(p.jan || '-')}${p.sku ? `<br>品番 ${esc(p.sku)}` : ''}<br>
        W${fmt(p.width)} × H${fmt(p.height)} × D${fmt(p.depth)} mm</div></div>
      </div>` : '<p class="warn">商品マスタにない商品です。</p>'}
      <label class="field">フェイス数（横に並べる数）${stepper('item.facings', it.facings)}</label>
      ${hook ? '' : `<label class="field">積み段数（上に重ねる数）${stepper('item.stack', it.stack)}</label>`}
      ${p ? `<dl class="kv">
        <dt>占有幅</dt><dd>${fmt(p.width * it.facings)} mm</dd>
        ${hook
          ? `<dt>掛け数</dt><dd>${depthCount(p, bay, shelf)} 個／フック（${fmt(shelf.hookLength)}mm ÷ 厚さ ${fmt(p.depth)}mm）</dd>`
          : `<dt>奥行の列数</dt><dd>${depthCount(p, bay, shelf)} 列（棚奥行 ${fmt(bay.depth)}mm）</dd>`}
        <dt>陳列量</dt><dd>${fmt(qty(it, p, bay, shelf))} 個</dd>
        <dt>陳列金額</dt><dd>${fmt(qty(it, p, bay, shelf) * p.price)} 円</dd>
        <dt>高さ</dt><dd class="${p.height * stackOf(it, shelf) > shelf.height ? 'bad' : ''}">${fmt(p.height * stackOf(it, shelf))} / ${fmt(shelf.height)} mm</dd>
      </dl>` : ''}
      <div class="btn-row">
        <button data-action="item-move" data-dx="-1" title="← キー">◀ 左へ</button>
        <button data-action="item-move" data-dx="1" title="→ キー">右へ ▶</button>
      </div>
      <div class="btn-row">
        <button data-action="item-move" data-dy="-1" title="↑ キー">▲ 上の段へ</button>
        <button data-action="item-move" data-dy="1" title="↓ キー">▼ 下の段へ</button>
      </div>
      <div class="btn-col">
        ${p ? '<button data-action="item-edit-product">商品マスタを編集</button>' : ''}
        <button data-action="item-delete" class="danger" title="Delete キー">棚から外す</button>
      </div>`;
  }

  function inspectorShelf(pg, map) {
    const { bay, shelf, bi, si } = locateShelf(pg, ui.selection.id);
    const used = shelfUsed(shelf, map);
    const pct = bay.width ? used / bay.width : 0;
    const hook = isHook(shelf);
    return `<h3>段 <small>${bi + 1}本目 ${si + 1}段目（上から）</small></h3>
      <div class="field">段の種類
        <div class="segmented full">
          <button data-action="shelf-type" data-type="hook" class="${hook ? 'active' : ''}">フック（有孔ボード）</button>
          <button data-action="shelf-type" data-type="shelf" class="${hook ? '' : 'active'}">棚板</button>
        </div>
      </div>
      <div class="field-grid">
        <label class="field">有効高さ (mm)<input type="number" data-field="shelf.height" min="20" step="5" value="${shelf.height}"></label>
        ${hook ? `<label class="field">フック長さ (mm)<input type="number" data-field="shelf.hookLength" min="10" step="10" value="${shelf.hookLength}"></label>` : ''}
      </div>
      <div class="field">使用幅 ${fmt(used)} / ${fmt(bay.width)} mm（${Math.round(pct * 100)}%）
        <div class="meter ${pct > 1 ? 'over' : ''}"><span style="width:${Math.min(100, pct * 100)}%"></span></div>
        ${used < bay.width ? `<small>残り ${fmt(bay.width - used)} mm</small>` : used > bay.width ? `<small class="bad">${fmt(used - bay.width)} mm はみ出し</small>` : ''}
      </div>
      <dl class="kv"><dt>SKU</dt><dd>${new Set(shelf.items.map((i) => i.productId)).size}</dd>
        <dt>フェイス計</dt><dd>${shelf.items.reduce((a, i) => a + i.facings, 0)}</dd></dl>
      <div class="btn-col">
        <button data-action="shelf-fit" title="残り幅を各商品のフェイスに振り分けます">空きをフェイスで埋める</button>
        <button data-action="shelf-add" data-pos="0">この上に段を追加</button>
        <button data-action="shelf-add" data-pos="1">この下に段を追加</button>
        <button data-action="shelf-clear" ${shelf.items.length ? '' : 'disabled'}>商品をすべて外す</button>
        <button data-action="shelf-delete" class="danger" ${bay.shelves.length > 1 ? '' : 'disabled'}>この段を削除</button>
      </div>
      <p class="hint">段の空き部分に商品をドロップして追加できます。</p>`;
  }

  function inspectorBay(pg) {
    const { bay, bi } = locateBay(pg, ui.selection.id);
    const total = bayTotalHeight(bay);
    return `<h3>什器 <small>${bi + 1}本目</small></h3>
      <label class="field">名称・メモ<input data-field="bay.name" value="${esc(bay.name)}" placeholder="例：作品名、エンド、レジ前"></label>
      <div class="field-grid">
        <label class="field">幅 (mm)<input type="number" data-field="bay.width" min="100" step="10" value="${bay.width}"></label>
        <label class="field">高さ (mm)<input type="number" data-field="bay.height" min="300" step="10" value="${bay.height}"></label>
        <label class="field">棚奥行 (mm)<input type="number" data-field="bay.depth" min="50" step="10" value="${bay.depth}"></label>
        <label class="field">ベース高 (mm)<input type="number" data-field="bay.base" min="0" step="10" value="${bay.base}"></label>
      </div>
      <dl class="kv"><dt>段数</dt><dd>フック ${bay.shelves.filter(isHook).length} ／ 棚 ${bay.shelves.filter((x) => !isHook(x)).length}</dd>
        <dt>段の合計高さ</dt><dd class="${total > bay.height ? 'bad' : ''}">${fmt(total)} / ${fmt(bay.height)} mm</dd></dl>
      <div class="btn-col">
        <button data-action="bay-equalize">段の高さを均等にする</button>
        <button data-action="bay-shelf-add" data-type="hook">フック段を追加（最上段）</button>
        <button data-action="bay-shelf-add" data-type="shelf">棚段を追加（最下段）</button>
        <button data-action="bay-add" data-pos="0">左に什器を追加</button>
        <button data-action="bay-add" data-pos="1">右に什器を追加</button>
        <button data-action="bay-duplicate">この什器を複製（商品ごと）</button>
        <button data-action="bay-delete" class="danger" ${pg.bays.length > 1 ? '' : 'disabled'}>この什器を削除</button>
      </div>`;
  }

  function inspectorPlan(pg, stats) {
    if (!pg) return '<h3>棚割情報</h3><p class="hint">棚割を作成すると、ここに情報が表示されます。</p>';
    return `<h3>棚割情報</h3>
      <label class="field">棚割名<input data-field="pg.name" value="${esc(pg.name)}"></label>
      <label class="field">店舗・売場<input data-field="pg.store" value="${esc(pg.store)}"></label>
      <label class="field">メモ<textarea data-field="pg.note" rows="3" placeholder="実施期間、展開する新商品、変更理由など">${esc(pg.note)}</textarea></label>
      <dl class="kv"><dt>最終更新</dt><dd>${U.dateTime(pg.updatedAt)}</dd>
        ${pg.updatedBy ? `<dt>更新者</dt><dd>${esc(pg.updatedBy)}</dd>` : ''}
        <dt>陳列量</dt><dd>${fmt(stats.units)} 個</dd><dt>陳列金額</dt><dd>${fmt(stats.amount)} 円</dd></dl>
      <h4>チェック結果 ${stats.warnings.length ? `<span class="pill bad">${stats.warnings.length}</span>` : '<span class="pill ok">問題なし</span>'}</h4>
      <ul class="warnings">${stats.warnings.map((w) => `<li data-goto-type="${w.type}" data-goto-id="${esc(w.id)}">${esc(w.msg)}</li>`).join('')}</ul>
      <h4>操作のヒント</h4>
      <ul class="tips">
        <li>左の商品を段にドラッグして配置。配置した商品はドラッグで並べ替え・段移動</li>
        <li>商品を選択して <kbd>+</kbd> <kbd>-</kbd> でフェイス増減、矢印キーで移動、<kbd>Delete</kbd> で外す</li>
        <li>段をクリックするとフック／棚の切り替えや高さ、本の見出しで什器の寸法を変更</li>
        <li>フックの陳列量は「フェイス × フック長さ ÷ 商品の厚さ」で計算</li>
        <li><kbd>Ctrl</kbd>+<kbd>Z</kbd> 元に戻す ／ <kbd>Ctrl</kbd>+<kbd>Y</kbd> やり直し</li>
      </ul>`;
  }

  function renderInspector(pg, map, stats) {
    const active = document.activeElement;
    const focusField = active && el.inspector.contains(active) ? active.dataset.field : null;
    const focusValue = focusField ? active.value : null;
    const t = ui.selection?.type;
    el.inspector.innerHTML = t === 'item' ? inspectorItem(pg, map)
      : t === 'shelf' ? inspectorShelf(pg, map)
        : t === 'bay' ? inspectorBay(pg)
          : inspectorPlan(pg, stats);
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
      pg ? `<span>${pg.bays.length} 本</span>` : '',
      pg ? `<span>${st.shelves} 段</span>` : '',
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

  // ---------- 変更操作 ----------
  const select = (selection) => { ui.selection = selection; scheduleRender(); };

  function moveItem(itemId, dx, dy) {
    Store.commit(() => {
      const loc = locateItem(plan(), itemId);
      if (!loc) return;
      const { bay, shelf, si, index } = loc;
      if (dx) {
        const to = index + dx;
        if (to < 0 || to >= shelf.items.length) return;
        const [it] = shelf.items.splice(index, 1);
        shelf.items.splice(to, 0, it);
      } else if (dy) {
        const target = bay.shelves[si + dy];
        if (!target) return;
        const [it] = shelf.items.splice(index, 1);
        target.items.splice(Math.min(index, target.items.length), 0, it);
      }
    });
  }

  function deleteItem(itemId) {
    Store.commit(() => {
      const loc = locateItem(plan(), itemId);
      if (loc) loc.shelf.items.splice(loc.index, 1);
    });
    if (ui.selection?.id === itemId) ui.selection = null;
    scheduleRender();
  }

  const LIMITS = {
    'bay.width': [100, 10000], 'bay.height': [300, 5000], 'bay.depth': [50, 3000], 'bay.base': [0, 1000],
    'shelf.height': [20, 5000], 'shelf.hookLength': [10, 1000], 'item.facings': [1, 99], 'item.stack': [1, 99],
  };

  function setField(field, raw) {
    const sel = ui.selection;
    Store.commit(() => {
      const pg = plan();
      if (!pg) return;
      const [scope, key] = field.split('.');
      const numeric = (cur) => {
        const [lo, hi] = LIMITS[field];
        return U.clamp(Math.round(U.num(raw, cur)), lo, hi);
      };
      if (scope === 'pg') {
        pg[key] = key === 'name' ? (String(raw).trim() || pg.name) : String(raw);
      } else if (scope === 'item' && sel?.type === 'item') {
        const loc = locateItem(pg, sel.id);
        if (loc) loc.item[key] = numeric(loc.item[key]);
      } else if (scope === 'shelf' && sel?.type === 'shelf') {
        const loc = locateShelf(pg, sel.id);
        if (loc) loc.shelf[key] = numeric(loc.shelf[key]);
      } else if (scope === 'bay' && sel?.type === 'bay') {
        const loc = locateBay(pg, sel.id);
        if (!loc) return;
        loc.bay[key] = key === 'name' ? String(raw) : numeric(loc.bay[key]);
      }
    });
    scheduleRender();
  }

  function step(field, delta) {
    const sel = ui.selection;
    if (sel?.type !== 'item') return;
    const loc = locateItem(plan(), sel.id);
    if (!loc) return;
    setField(field, loc.item[field.split('.')[1]] + delta);
  }

  /** 段の空き幅を、各商品のフェイス追加で埋める（左から順に 1 フェイスずつ） */
  function fillShelf(shelfId) {
    Store.commit(() => {
      const loc = locateShelf(plan(), shelfId);
      if (!loc) return;
      const map = productMap();
      const { bay, shelf } = loc;
      const items = shelf.items.filter((it) => map.get(it.productId));
      let free = bay.width - shelfUsed(shelf, map);
      let added = items.length > 0;
      while (added) {
        added = false;
        for (const it of items) {
          const w = map.get(it.productId).width;
          if (w <= free && it.facings < 99) { it.facings++; free -= w; added = true; }
        }
      }
    });
  }

  function cloneBay(bay) {
    return {
      ...structuredClone(bay),
      id: U.uid(),
      shelves: bay.shelves.map((s) => ({ ...structuredClone(s), id: U.uid(), items: s.items.map((i) => ({ ...i, id: U.uid() })) })),
    };
  }

  function addBay(index, template) {
    let newId = null;
    Store.commit(() => {
      const pg = plan();
      const t = template || pg.bays[pg.bays.length - 1];
      let bay;
      if (t) {
        bay = cloneBay(t);
        bay.name = '';
        bay.shelves.forEach((s) => { s.items = []; });
      } else bay = Store.makeBay();
      pg.bays.splice(index, 0, bay);
      newId = bay.id;
    });
    select({ type: 'bay', id: newId });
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
    $('#image-fit-height').hidden = !src;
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
      const { ref, aspect } = await Images.put(file);
      const f = el.productForm.elements;
      if (U.num(f.width.value) > 0 && !(U.num(f.height.value) > 0)) f.height.value = Math.round(U.num(f.width.value) * aspect);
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
    Store.planograms.forEach((pg) => pg.bays.forEach((b) => b.shelves.forEach((s) => {
      uses += s.items.filter((i) => i.productId === productId).length;
    })));
    const msg = uses
      ? `「${p.name}」を削除します。\nすべての棚割から ${uses} 箇所の配置も外れます。よろしいですか？`
      : `「${p.name}」を削除します。よろしいですか？`;
    if (!confirm(msg)) return;
    Store.commit((st) => {
      st.products.splice(st.products.findIndex((x) => x.id === productId), 1);
      st.planograms.forEach((pg) => pg.bays.forEach((b) => b.shelves.forEach((s) => {
        if (s.items.some((i) => i.productId === productId)) s.items = s.items.filter((i) => i.productId !== productId);
      })));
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
    pg.bays.forEach((b) => b.shelves.forEach((s) => s.items.forEach((i) => used.add(i.productId))));
    const data = {
      format: 'tanawari-planogram', version: 2, exportedAt: new Date().toISOString(),
      planogram: pg, products: await portableProducts(Store.products.filter((p) => used.has(p.id))),
    };
    U.download(`棚割_${U.safeName(pg.name)}_${U.stamp()}.json`, JSON.stringify(data), 'application/json');
  }

  async function importPlanogram(data) {
    if (data?.format !== 'tanawari-planogram' || !data.planogram?.bays) throw new Error('棚割ファイルの形式ではありません');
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
      pg.bays.forEach((b) => {
        b.id = U.uid();
        b.shelves.forEach((s) => {
          s.id = U.uid();
          s.items.forEach((i) => { i.id = U.uid(); i.productId = idMap.get(i.productId) || i.productId; });
        });
      });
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
      format: 'tanawari-backup', version: 2, exportedAt: new Date().toISOString(),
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
      pg.bays.forEach((b) => b.shelves.forEach((s) => s.items.forEach((i) => { i.productId = idMap.get(i.productId) || i.productId; })));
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
    const rows = [['棚割名', '店舗', '本', '段(上から)', '段の種類', '位置(左から)', 'JAN', '品番', '商品名', '作品名', 'キャラクター', '商品種別', '販売形態',
      'フェイス', '積段', '奥行/掛け数', '陳列量', '占有幅mm', '売価', '陳列金額']];
    pg.bays.forEach((bay, bi) => bay.shelves.forEach((sh, si) => sh.items.forEach((it, ii) => {
      const p = map.get(it.productId);
      const q = qty(it, p, bay, sh);
      rows.push([pg.name, pg.store, bi + 1, si + 1, shelfLabel(sh), ii + 1, p?.jan, p?.sku, p?.name || '不明な商品', p?.title, p?.character, p?.kind, p?.sales,
        it.facings, stackOf(it, sh), depthCount(p, bay, sh), q, (p?.width || 0) * it.facings, p?.price, q * (p?.price || 0)]);
    })));
    U.download(`棚割表_${U.safeName(pg.name)}_${U.stamp()}.csv`, U.toCSV(rows), 'text/csv');
  }

  function zoomTo(scale) {
    ui.scale = U.clamp(Math.round(scale * 100) / 100, 0.08, 1.5);
    savePrefs();
    scheduleRender();
  }

  function zoomFit() {
    const pg = plan();
    if (!pg) return;
    const totalW = pg.bays.reduce((a, b) => a + b.width, 0);
    const maxH = Math.max(...pg.bays.map((b) => Math.max(b.height, bayTotalHeight(b))));
    const r = el.canvas.getBoundingClientRect();
    zoomTo(Math.min((r.width - 140 - pg.bays.length * 4) / totalW, (r.height - 90) / maxH));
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

  // ---------- 新規作成ダイアログのひな形 ----------
  const PRESETS = {
    wall: { hooks: 5, shelves: 0, width: 900, height: 1800, depth: 300, base: 100, bays: 3 },
    mix: { hooks: 3, shelves: 2, width: 900, height: 1800, depth: 450, base: 100, bays: 3 },
    gondola: { hooks: 0, shelves: 5, width: 900, height: 1800, depth: 450, base: 100, bays: 3 },
    end: { hooks: 2, shelves: 3, width: 600, height: 1500, depth: 450, base: 100, bays: 1 },
    counter: { hooks: 3, shelves: 0, width: 450, height: 900, depth: 200, base: 0, bays: 1 },
  };
  function applyPreset() {
    const p = PRESETS[$('#pg-preset').value];
    if (p) for (const [k, v] of Object.entries(p)) el.pgForm.elements[k].value = v;
  }

  // ---------- アクション ----------
  const needPlan = (fn) => (...args) => { if (plan()) fn(...args); };
  const actions = {
    'pg-new': () => {
      el.pgForm.reset();
      applyPreset();
      el.pgDialog.returnValue = '';
      el.pgDialog.showModal();
    },
    'pg-duplicate': needPlan(() => {
      const src = plan();
      let id;
      Store.commit((st) => {
        const copy = { ...structuredClone(src), id: U.uid(), name: `${src.name} のコピー` };
        copy.bays = src.bays.map(cloneBay);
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
    undo: () => Store.undo(),
    redo: () => Store.redo(),
    'view-chart': () => { ui.view = 'chart'; savePrefs(); scheduleRender(); },
    'view-table': () => { ui.view = 'table'; savePrefs(); scheduleRender(); },
    'zoom-fit': zoomFit,
    'export-json': exportPlanogramJSON,
    'import-json': () => importJSONFile('planogram'),
    'export-table-csv': exportTableCSV,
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
    'image-fit-height': () => {
      const img = $('#image-preview');
      const f = el.productForm.elements;
      if (!img.naturalWidth || !(U.num(f.width.value) > 0)) { $('#product-error').textContent = '先に幅を入力してください。'; return; }
      f.height.value = Math.round(U.num(f.width.value) * (img.naturalHeight / img.naturalWidth));
    },
    'products-import': importProductsCSV,
    'products-export': exportProductsCSV,
    'products-template': exportTemplateCSV,
    'images-bulk': bulkImages,
    step: (btn) => step(btn.dataset.field, Number(btn.dataset.delta)),
    'item-move': (btn) => moveItem(ui.selection.id, Number(btn.dataset.dx || 0), Number(btn.dataset.dy || 0)),
    'item-delete': () => deleteItem(ui.selection.id),
    'item-edit-product': () => {
      const loc = locateItem(plan(), ui.selection.id);
      if (loc) openProductDialog(loc.item.productId);
    },
    'shelf-type': (btn) => {
      Store.commit(() => { const l = locateShelf(plan(), ui.selection.id); if (l) l.shelf.type = btn.dataset.type; });
    },
    'shelf-add': (btn) => {
      let newId;
      Store.commit(() => {
        const l = locateShelf(plan(), ui.selection.id);
        const s = Store.makeShelf(l.shelf.height, l.shelf.type);
        s.hookLength = l.shelf.hookLength;
        l.bay.shelves.splice(l.si + Number(btn.dataset.pos), 0, s);
        newId = s.id;
      });
      select({ type: 'shelf', id: newId });
    },
    'shelf-clear': () => {
      Store.commit(() => { const l = locateShelf(plan(), ui.selection.id); if (l) l.shelf.items = []; });
    },
    'shelf-fit': () => fillShelf(ui.selection.id),
    'shelf-delete': () => {
      const l = locateShelf(plan(), ui.selection.id);
      if (l.shelf.items.length && !confirm('この段には商品が配置されています。段ごと削除しますか？')) return;
      Store.commit(() => {
        const x = locateShelf(plan(), ui.selection.id);
        if (x && x.bay.shelves.length > 1) x.bay.shelves.splice(x.si, 1);
      });
      select({ type: 'bay', id: l.bay.id });
    },
    'bay-add': (btn) => {
      const { bay, bi } = locateBay(plan(), ui.selection.id);
      addBay(bi + Number(btn.dataset.pos), bay);
    },
    'bay-add-end': () => addBay(plan().bays.length),
    'bay-duplicate': () => {
      let newId;
      Store.commit(() => {
        const pg = plan();
        const { bay, bi } = locateBay(pg, ui.selection.id);
        const c = cloneBay(bay);
        pg.bays.splice(bi + 1, 0, c);
        newId = c.id;
      });
      select({ type: 'bay', id: newId });
    },
    'bay-delete': () => {
      const { bay, bi } = locateBay(plan(), ui.selection.id);
      const n = bay.shelves.reduce((a, s) => a + s.items.length, 0);
      if (n && !confirm(`${bi + 1}本目には ${n} 件の商品が配置されています。削除しますか？`)) return;
      Store.commit(() => {
        const pg = plan();
        if (pg.bays.length > 1) pg.bays.splice(bi, 1);
      });
      select(null);
    },
    'bay-equalize': () => {
      Store.commit(() => {
        const { bay } = locateBay(plan(), ui.selection.id);
        const h = Math.floor((bay.height - bay.base) / bay.shelves.length);
        bay.shelves.forEach((s) => { s.height = h; });
      });
    },
    'bay-shelf-add': (btn) => {
      Store.commit(() => {
        const { bay } = locateBay(plan(), ui.selection.id);
        const hook = btn.dataset.type === 'hook';
        const ref = hook ? bay.shelves.find(isHook) : [...bay.shelves].reverse().find((x) => !isHook(x));
        const s = Store.makeShelf(ref?.height || 270, hook ? 'hook' : 'shelf');
        if (hook) bay.shelves.unshift(s); else bay.shelves.push(s);
      });
    },
    'show-warnings': () => { ui.selection = null; ui.view = 'chart'; scheduleRender(); },
  };

  // ---------- イベント ----------
  function bindEvents() {
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (btn && actions[btn.dataset.action] && !btn.disabled) {
        if (btn.closest('.menu')) btn.closest('.menu').open = false;
        if (btn.type === 'button' || !btn.closest('form')) e.preventDefault();
        actions[btn.dataset.action](btn);
      }
      const menu = $('details.menu');
      if (menu.open && !menu.contains(e.target)) menu.open = false;
    });

    el.pgSelect.addEventListener('change', () => { ui.selection = null; Store.setCurrent(el.pgSelect.value); });
    el.colorBy.addEventListener('change', () => { ui.colorBy = el.colorBy.value; savePrefs(); scheduleRender(); });
    el.showImages.addEventListener('change', () => { ui.showImages = el.showImages.checked; savePrefs(); scheduleRender(); });

    // キャンバス：選択
    el.canvas.addEventListener('click', (e) => {
      if (e.target.closest('[data-action]')) return;
      const item = e.target.closest('.item');
      const shelf = e.target.closest('.shelf');
      const head = e.target.closest('.bay-head');
      if (item) select({ type: 'item', id: item.dataset.item });
      else if (shelf) select({ type: 'shelf', id: shelf.dataset.shelf });
      else if (head) select({ type: 'bay', id: head.dataset.bayHead });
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

    // インスペクター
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

    // 商品リスト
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

    // ドラッグ＆ドロップ（配置）
    el.productList.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.product');
      if (!row) return;
      drag = { type: 'product', productId: row.dataset.product };
      e.dataTransfer.setData('text/plain', row.dataset.product);
      e.dataTransfer.effectAllowed = 'copy';
    });
    el.canvas.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.item');
      if (!item) return;
      drag = { type: 'item', itemId: item.dataset.item };
      e.dataTransfer.setData('text/plain', item.dataset.item);
      e.dataTransfer.effectAllowed = 'move';
      requestAnimationFrame(() => item.classList.add('dragging'));
    });
    el.canvas.addEventListener('dragover', (e) => {
      const target = dropTarget(e);
      if (!target) { el.indicator.hidden = true; return; }
      e.preventDefault();
      e.dataTransfer.dropEffect = drag.type === 'product' ? 'copy' : 'move';
      const r = target.shelfEl.getBoundingClientRect();
      Object.assign(el.indicator.style, { left: `${target.x - 2}px`, top: `${r.top}px`, height: `${r.height}px` });
      el.indicator.hidden = false;
    });
    el.canvas.addEventListener('dragleave', (e) => {
      if (!el.canvas.contains(e.relatedTarget)) el.indicator.hidden = true;
    });
    el.canvas.addEventListener('drop', (e) => {
      const target = dropTarget(e);
      el.indicator.hidden = true;
      if (!target) return;
      e.preventDefault();
      applyDrop(target.shelfId, target.index);
      drag = null;
    });
    document.addEventListener('dragend', () => {
      drag = null;
      el.indicator.hidden = true;
      $$('.dragging').forEach((x) => x.classList.remove('dragging'));
    });
    // 商品リストへドロップ ＝ 棚から外す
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
    $('#pg-preset').addEventListener('change', applyPreset);
    el.pgDialog.addEventListener('close', () => {
      if (el.pgDialog.returnValue !== 'ok') return;
      const d = Object.fromEntries(new FormData(el.pgForm).entries());
      const opts = {
        name: String(d.name).trim() || '新しい棚割',
        store: String(d.store || '').trim(),
        bays: U.clamp(Math.round(U.num(d.bays, 3)), 1, 40),
        hooks: U.clamp(Math.round(U.num(d.hooks, 0)), 0, 20),
        shelves: U.clamp(Math.round(U.num(d.shelves, 0)), 0, 15),
        width: U.clamp(U.num(d.width, 900), 100, 10000),
        height: U.clamp(U.num(d.height, 1800), 300, 5000),
        depth: U.clamp(U.num(d.depth, 450), 50, 3000),
        base: U.clamp(U.num(d.base, 100), 0, 1000),
      };
      let id;
      Store.commit((st) => {
        const pg = Store.makePlanogram(opts);
        st.planograms.push(pg);
        id = pg.id;
      });
      Store.setCurrent(id);
      ui.selection = null;
      toast('棚割を作成しました', 'ok');
      requestAnimationFrame(() => requestAnimationFrame(zoomFit));
    });

    // キーボード
    document.addEventListener('keydown', (e) => {
      const typing = e.target.closest('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]');
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) Store.redo(); else Store.undo(); return; }
      if (mod && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); Store.redo(); return; }
      if (typing || mod || !started) return;
      if (e.key === 'Escape') { ui.selection = null; ui.highlight = null; scheduleRender(); return; }
      const sel = ui.selection;
      if (sel?.type !== 'item') return;
      const keys = {
        Delete: () => deleteItem(sel.id),
        Backspace: () => deleteItem(sel.id),
        '+': () => step('item.facings', 1),
        ';': () => step('item.facings', 1),
        '-': () => step('item.facings', -1),
        ArrowLeft: () => moveItem(sel.id, -1, 0),
        ArrowRight: () => moveItem(sel.id, 1, 0),
        ArrowUp: () => moveItem(sel.id, 0, -1),
        ArrowDown: () => moveItem(sel.id, 0, 1),
      };
      if (keys[e.key]) { e.preventDefault(); keys[e.key](); }
    });

    window.addEventListener('storage', (e) => {
      if (e.key === Store.LOCAL_KEY && Store.backend?.name === 'local') toast('別のタブでデータが更新されました。再読み込みすると反映されます。', '', 6000);
    });
    window.addEventListener('beforeunload', (e) => {
      if (uploading || cloudStatus.pending) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  function dropTarget(e) {
    if (!drag) return null;
    const shelfEl = e.target.closest('.shelf');
    if (!shelfEl) return null;
    const items = [...shelfEl.querySelectorAll('.item')];
    const container = shelfEl.querySelector('.shelf-items').getBoundingClientRect();
    let index = items.length;
    let x = items.length ? items[items.length - 1].getBoundingClientRect().right : container.left;
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) { index = i; x = r.left; break; }
    }
    return { shelfEl, shelfId: shelfEl.dataset.shelf, index, x: Math.min(x, container.right) };
  }

  function applyDrop(shelfId, index) {
    const d = drag;
    let selectId = null;
    Store.commit(() => {
      const pg = plan();
      const dest = locateShelf(pg, shelfId);
      if (!dest) return;
      if (d.type === 'product') {
        const it = Store.makeItem(d.productId);
        dest.shelf.items.splice(index, 0, it);
        selectId = it.id;
      } else {
        const src = locateItem(pg, d.itemId);
        if (!src) return;
        let to = index;
        if (src.shelf === dest.shelf && src.index < index) to--;
        src.shelf.items.splice(src.index, 1);
        dest.shelf.items.splice(to, 0, src.item);
        selectId = src.item.id;
      }
    });
    if (selectId) select({ type: 'item', id: selectId });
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
