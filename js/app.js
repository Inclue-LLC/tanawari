'use strict';

(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const { esc, fmt } = U;

  // ---------- UI 状態（履歴に残さない） ----------
  const PREF_KEY = 'tanawari.ui';
  const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } })();
  const ui = {
    scale: U.clamp(U.num(prefs.scale, 0.3), 0.08, 1.2),
    view: prefs.view === 'table' ? 'table' : 'chart',
    selection: null, // { type: 'item' | 'shelf' | 'bay', id }
    highlight: null, // productId
    search: '',
    category: '',
  };
  const savePrefs = () => {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ scale: ui.scale, view: ui.view })); } catch { /* 保存できない環境では無視 */ }
  };

  let drag = null; // { type: 'product', productId } | { type: 'item', itemId }
  let editingProductId = null;

  const el = {
    pgSelect: $('#pg-select'), canvas: $('#canvas'), table: $('#table-view'),
    inspector: $('#inspector'), productList: $('#product-list'), search: $('#product-search'),
    category: $('#product-category'), status: $('#statusbar'), zoom: $('#zoom'),
    zoomLabel: $('#zoom-label'), indicator: $('#drop-indicator'), toast: $('#toast'),
    productDialog: $('#product-dialog'), productForm: $('#product-form'),
    pgDialog: $('#pg-dialog'), pgForm: $('#pg-form'), printTitle: $('#print-title'),
  };

  // ---------- 参照・計算 ----------
  const plan = () => Store.current();
  const productMap = () => new Map(Store.state.products.map((p) => [p.id, p]));

  function locateItem(pg, id) {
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
    for (let bi = 0; bi < pg.bays.length; bi++) {
      const si = pg.bays[bi].shelves.findIndex((s) => s.id === id);
      if (si >= 0) return { bay: pg.bays[bi], shelf: pg.bays[bi].shelves[si], bi, si };
    }
    return null;
  }
  function locateBay(pg, id) {
    const bi = pg.bays.findIndex((b) => b.id === id);
    return bi >= 0 ? { bay: pg.bays[bi], bi } : null;
  }

  const shelfUsed = (shelf, map) =>
    shelf.items.reduce((a, it) => a + (map.get(it.productId)?.width || 0) * it.facings, 0);
  const depthRows = (p, bay) => (p && p.depth > 0 ? Math.max(1, Math.floor(bay.depth / p.depth)) : 1);
  const qty = (it, p, bay) => it.facings * it.stack * depthRows(p, bay);
  const bayTotalHeight = (bay) => bay.base + bay.shelves.reduce((a, s) => a + s.height, 0);

  function analyze(pg, map) {
    const warnings = [];
    let shelves = 0; let faces = 0; let used = 0; let cap = 0; let amount = 0; let units = 0;
    const sku = new Set();
    pg.bays.forEach((bay, bi) => {
      const total = bayTotalHeight(bay);
      if (total > bay.height) {
        warnings.push({ type: 'bay', id: bay.id, msg: `${bi + 1}本目：段の合計高さ ${fmt(total)}mm が什器高 ${fmt(bay.height)}mm を超えています` });
      }
      bay.shelves.forEach((sh, si) => {
        shelves++;
        const u = shelfUsed(sh, map);
        used += Math.min(u, bay.width);
        cap += bay.width;
        if (u > bay.width) {
          warnings.push({ type: 'shelf', id: sh.id, msg: `${bi + 1}本目 ${si + 1}段：幅が ${fmt(u - bay.width)}mm はみ出しています` });
        }
        sh.items.forEach((it) => {
          faces += it.facings;
          const p = map.get(it.productId);
          if (!p) {
            warnings.push({ type: 'item', id: it.id, msg: `${bi + 1}本目 ${si + 1}段：商品マスタにない商品があります` });
            return;
          }
          sku.add(p.id);
          const q = qty(it, p, bay);
          units += q;
          amount += q * p.price;
          if (p.height * it.stack > sh.height) {
            warnings.push({ type: 'item', id: it.id, msg: `${bi + 1}本目 ${si + 1}段：「${p.name}」が段の高さを超えています` });
          }
          if (p.depth > bay.depth) {
            warnings.push({ type: 'item', id: it.id, msg: `${bi + 1}本目 ${si + 1}段：「${p.name}」の奥行が棚より深いです` });
          }
        });
      });
    });
    return { warnings, shelves, faces, sku: sku.size, usage: cap ? used / cap : 0, amount, units };
  }

  // ---------- トースト ----------
  let toastTimer = null;
  function toast(msg, kind = '') {
    el.toast.textContent = msg;
    el.toast.className = `toast ${kind}`;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3200);
  }

  // ---------- 描画 ----------
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  function validateSelection(pg) {
    const s = ui.selection;
    if (!s) return;
    const ok = (s.type === 'item' && locateItem(pg, s.id))
      || (s.type === 'shelf' && locateShelf(pg, s.id))
      || (s.type === 'bay' && locateBay(pg, s.id));
    if (!ok) ui.selection = null;
    if (ui.highlight && !Store.state.products.some((p) => p.id === ui.highlight)) ui.highlight = null;
  }

  function render() {
    const pg = plan();
    const map = productMap();
    validateSelection(pg);
    const stats = analyze(pg, map);
    renderHeader(pg);
    renderProducts(pg, map);
    if (ui.view === 'chart') renderChart(pg, map); else renderTable(pg, map, stats);
    renderInspector(pg, map, stats);
    renderStatus(pg, stats);
  }

  function renderHeader(pg) {
    el.pgSelect.innerHTML = Store.state.planograms
      .map((p) => `<option value="${p.id}" ${p.id === pg.id ? 'selected' : ''}>${esc(p.name)}${p.store ? `（${esc(p.store)}）` : ''}</option>`)
      .join('');
    $('#btn-undo').disabled = !Store.canUndo();
    $('#btn-redo').disabled = !Store.canRedo();
    $('#tab-chart').classList.toggle('active', ui.view === 'chart');
    $('#tab-table').classList.toggle('active', ui.view === 'table');
    el.canvas.hidden = ui.view !== 'chart';
    el.table.hidden = ui.view !== 'table';
    el.zoom.value = ui.scale;
    el.zoomLabel.textContent = `1mm = ${ui.scale.toFixed(2)}px`;
    el.printTitle.textContent = `${pg.name}${pg.store ? ' ／ ' + pg.store : ''}　（${U.dateTime(pg.updatedAt)} 更新）`;
    document.title = `${pg.name} - 棚割作成ツール`;
  }

  function renderProducts(pg, map) {
    const placed = new Map();
    pg.bays.forEach((b) => b.shelves.forEach((s) => s.items.forEach((it) => {
      placed.set(it.productId, (placed.get(it.productId) || 0) + it.facings);
    })));

    const cats = [...new Set(Store.state.products.map((p) => p.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));
    if (ui.category && !cats.includes(ui.category) && ui.category !== '__unplaced') ui.category = '';
    el.category.innerHTML = [
      `<option value="">すべてのカテゴリ（${Store.state.products.length}）</option>`,
      `<option value="__unplaced" ${ui.category === '__unplaced' ? 'selected' : ''}>未配置の商品のみ</option>`,
      ...cats.map((c) => `<option ${c === ui.category ? 'selected' : ''} value="${esc(c)}">${esc(c)}</option>`),
    ].join('');
    $('#category-options').innerHTML = cats.map((c) => `<option value="${esc(c)}">`).join('');

    const q = ui.search.trim().toLowerCase();
    const list = Store.state.products.filter((p) => {
      if (ui.category === '__unplaced' ? placed.has(p.id) : ui.category && p.category !== ui.category) return false;
      if (!q) return true;
      return [p.name, p.jan, p.maker, p.category].some((v) => String(v).toLowerCase().includes(q));
    });

    if (!list.length) {
      el.productList.innerHTML = `<div class="empty">${Store.state.products.length ? '該当する商品がありません' : '商品が登録されていません。<br>「＋ 商品追加」または「CSV 取込」から登録してください。'}</div>`;
      return;
    }
    el.productList.innerHTML = list.map((p) => {
      const f = placed.get(p.id);
      return `<div class="product ${ui.highlight === p.id ? 'active' : ''}" draggable="true" data-product="${p.id}" title="${esc(p.name)}\nW${p.width} × H${p.height} × D${p.depth} mm">
        <span class="swatch" style="background:${p.color}"></span>
        <div class="pinfo">
          <div class="pname">${esc(p.name)}</div>
          <div class="psub">${esc(p.jan || 'JAN 未設定')} ・ ${fmt(p.width)}×${fmt(p.height)}×${fmt(p.depth)}</div>
        </div>
        ${f ? `<span class="badge" title="この棚割での合計フェイス数">${f}F</span>` : ''}
      </div>`;
    }).join('');
  }

  function itemStyle(p, it, shelf, s) {
    const pw = (p ? p.width : 60) * s;
    const ph = (p ? p.height : 100) * s;
    const fullH = (p ? p.height : 100) * it.stack;
    const w = pw * it.facings;
    const h = Math.min(fullH, shelf.height) * s;
    let style = `width:${w}px;height:${h}px;`;
    if (!p) return style + 'background:#ccc;';
    style += `color:${U.textColor(p.color)};background-color:${p.color};`;
    if (p.image) {
      style += `background-image:url("${esc(p.image)}");background-size:${pw}px ${ph}px;background-repeat:repeat;background-position:left bottom;`;
    } else {
      style += 'background-image:linear-gradient(to right, rgba(0,0,0,.28) 1px, transparent 1px),'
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
        const items = sh.items.map((it) => {
          const p = map.get(it.productId);
          const tooTall = p && p.height * it.stack > sh.height;
          const cls = [
            'item',
            sel.type === 'item' && sel.id === it.id ? 'selected' : '',
            tooTall ? 'too-tall' : '',
            !p ? 'missing' : '',
            ui.highlight && p && ui.highlight === p.id ? 'highlight' : '',
            ui.highlight && (!p || ui.highlight !== p.id) ? 'dim' : '',
          ].filter(Boolean).join(' ');
          const title = p
            ? `${p.name}\nJAN: ${p.jan || '-'}\n${it.facings}フェイス × ${it.stack}段積み × 奥${depthRows(p, bay)}列 = ${qty(it, p, bay)}個\nW${p.width} H${p.height} D${p.depth} mm／${fmt(p.price)}円`
            : '商品マスタにない商品';
          const label = p && !p.image ? `<span class="item-label">${esc(p.name)}</span>` : '';
          const badge = it.facings > 1 || it.stack > 1
            ? `<span class="item-f">${it.facings}F${it.stack > 1 ? `×${it.stack}` : ''}</span>` : '';
          return `<div class="${cls}" draggable="true" data-item="${it.id}" style="${itemStyle(p, it, sh, s)}" title="${esc(title)}">${label}${badge}</div>`;
        }).join('');
        const selected = sel.type === 'shelf' && sel.id === sh.id;
        return `<div class="shelf ${over > 0 ? 'over' : ''} ${selected ? 'selected' : ''}" data-shelf="${sh.id}" style="height:${sh.height * s}px">
          <div class="shelf-items">${items}</div>
          <div class="shelf-meta">${si + 1}段 ${fmt(used)}/${fmt(bay.width)}${over > 0 ? ` <b>+${fmt(over)}</b>` : ''}</div>
        </div>`;
      }).join('');
      const selected = sel.type === 'bay' && sel.id === bay.id;
      return `<div class="bay ${selected ? 'selected' : ''}" data-bay="${bay.id}" style="width:${bay.width * s}px">
        <div class="bay-head" data-bay-head="${bay.id}" title="クリックで本（ゴンドラ）の設定">
          <b>${bi + 1}本目</b> ${esc(bay.name)}<small>W${fmt(bay.width)}</small>
        </div>
        <div class="bay-frame ${total > bay.height ? 'over' : ''}">
          ${shelves}
          <div class="bay-base" style="height:${Math.max(bay.base * s, 4)}px"></div>
        </div>
      </div>`;
    }).join('');
    el.canvas.innerHTML = `<div class="bays">${bays}<button class="add-bay" data-action="bay-add-end" title="右端に本を追加">＋<br>本を<br>追加</button></div>`;
  }

  function renderTable(pg, map, stats) {
    const rows = [];
    const agg = new Map();
    pg.bays.forEach((bay, bi) => bay.shelves.forEach((sh, si) => sh.items.forEach((it, ii) => {
      const p = map.get(it.productId);
      const q = qty(it, p, bay);
      rows.push({ bi, si, ii, it, p, q, bay });
      if (p) {
        const a = agg.get(p.id) || { p, faces: 0, units: 0, places: 0 };
        a.faces += it.facings; a.units += q; a.places += 1;
        agg.set(p.id, a);
      }
    })));
    const body = rows.map(({ bi, si, ii, it, p, q }) => `<tr data-select-item="${it.id}">
        <td>${bi + 1}</td><td>${si + 1}</td><td>${ii + 1}</td>
        <td class="mono">${esc(p?.jan || '')}</td><td>${p ? esc(p.name) : '<em>不明な商品</em>'}</td>
        <td>${esc(p?.maker || '')}</td><td>${esc(p?.category || '')}</td>
        <td class="num">${it.facings}</td><td class="num">${it.stack}</td><td class="num">${fmt(q)}</td>
        <td class="num">${fmt((p?.width || 0) * it.facings)}</td><td class="num">${fmt(p?.price)}</td><td class="num">${fmt(q * (p?.price || 0))}</td>
      </tr>`).join('');
    const sum = [...agg.values()].sort((a, b) => b.faces - a.faces).map((a) => `<tr>
        <td class="mono">${esc(a.p.jan)}</td><td>${esc(a.p.name)}</td><td>${esc(a.p.maker)}</td><td>${esc(a.p.category)}</td>
        <td class="num">${a.places}</td><td class="num">${a.faces}</td><td class="num">${fmt(a.units)}</td><td class="num">${fmt(a.units * a.p.price)}</td>
      </tr>`).join('');
    el.table.innerHTML = `
      <h3>配置一覧 <small>（本・段は左上から。行クリックで選択）</small></h3>
      ${rows.length ? `<table class="grid">
        <thead><tr><th>本</th><th>段</th><th>位置</th><th>JAN</th><th>商品名</th><th>メーカー</th><th>カテゴリ</th><th>フェイス</th><th>積段</th><th>陳列量</th><th>占有幅mm</th><th>売価</th><th>陳列金額</th></tr></thead>
        <tbody>${body}</tbody>
        <tfoot><tr><td colspan="7">合計</td><td class="num">${stats.faces}</td><td></td><td class="num">${fmt(stats.units)}</td><td></td><td></td><td class="num">${fmt(stats.amount)}</td></tr></tfoot>
      </table>` : '<p class="empty">まだ商品が配置されていません。</p>'}
      <h3>商品別集計</h3>
      ${sum ? `<table class="grid">
        <thead><tr><th>JAN</th><th>商品名</th><th>メーカー</th><th>カテゴリ</th><th>配置箇所</th><th>フェイス計</th><th>陳列量計</th><th>陳列金額</th></tr></thead>
        <tbody>${sum}</tbody></table>` : '<p class="empty">-</p>'}`;
  }

  function stepper(field, value, min = 1, max = 99) {
    return `<div class="stepper">
      <button data-action="step" data-field="${field}" data-delta="-1" tabindex="-1">−</button>
      <input type="number" data-field="${field}" min="${min}" max="${max}" step="1" value="${value}">
      <button data-action="step" data-field="${field}" data-delta="1" tabindex="-1">＋</button>
    </div>`;
  }

  function renderInspector(pg, map, stats) {
    const active = document.activeElement;
    const focusField = active && el.inspector.contains(active) ? active.dataset.field : null;
    const sel = ui.selection;
    let html = '';

    if (sel?.type === 'item') {
      const loc = locateItem(pg, sel.id);
      const { item: it, bay, shelf, bi, si, index } = loc;
      const p = map.get(it.productId);
      html = `<h3>配置商品 <small>${bi + 1}本目 ${si + 1}段 ${index + 1}番目</small></h3>
        ${p ? `<div class="pcard">
          <span class="swatch big" style="background:${p.color}"></span>
          <div><div class="pname">${esc(p.name)}</div>
          <div class="psub">${esc(p.jan || 'JAN 未設定')}<br>${esc(p.maker)}${p.category ? ` ／ ${esc(p.category)}` : ''}<br>
          W${fmt(p.width)} × H${fmt(p.height)} × D${fmt(p.depth)} mm ／ ${fmt(p.price)}円</div></div>
        </div>` : '<p class="warn">商品マスタにない商品です。</p>'}
        <label class="field">フェイス数（横に並べる数）${stepper('item.facings', it.facings)}</label>
        <label class="field">積み段数（上に重ねる数）${stepper('item.stack', it.stack)}</label>
        ${p ? `<dl class="kv">
          <dt>占有幅</dt><dd>${fmt(p.width * it.facings)} mm</dd>
          <dt>奥行の列数</dt><dd>${depthRows(p, bay)} 列（棚奥行 ${fmt(bay.depth)}mm）</dd>
          <dt>陳列量</dt><dd>${fmt(qty(it, p, bay))} 個</dd>
          <dt>陳列金額</dt><dd>${fmt(qty(it, p, bay) * p.price)} 円</dd>
          <dt>高さ</dt><dd class="${p.height * it.stack > shelf.height ? 'bad' : ''}">${fmt(p.height * it.stack)} / ${fmt(shelf.height)} mm</dd>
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
    } else if (sel?.type === 'shelf') {
      const { bay, shelf, bi, si } = locateShelf(pg, sel.id);
      const used = shelfUsed(shelf, map);
      const pct = bay.width ? used / bay.width : 0;
      html = `<h3>段 <small>${bi + 1}本目 ${si + 1}段目（上から）</small></h3>
        <label class="field">有効高さ (mm)<input type="number" data-field="shelf.height" min="20" step="5" value="${shelf.height}"></label>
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
    } else if (sel?.type === 'bay') {
      const { bay, bi } = locateBay(pg, sel.id);
      const total = bayTotalHeight(bay);
      html = `<h3>本（ゴンドラ） <small>${bi + 1}本目</small></h3>
        <label class="field">名称・メモ<input data-field="bay.name" value="${esc(bay.name)}" placeholder="例：エンド、定番1"></label>
        <div class="field-grid">
          <label class="field">幅 (mm)<input type="number" data-field="bay.width" min="100" step="10" value="${bay.width}"></label>
          <label class="field">高さ (mm)<input type="number" data-field="bay.height" min="300" step="10" value="${bay.height}"></label>
          <label class="field">奥行 (mm)<input type="number" data-field="bay.depth" min="50" step="10" value="${bay.depth}"></label>
          <label class="field">ベース高 (mm)<input type="number" data-field="bay.base" min="0" step="10" value="${bay.base}"></label>
        </div>
        <dl class="kv"><dt>段数</dt><dd>${bay.shelves.length}</dd>
          <dt>段の合計高さ</dt><dd class="${total > bay.height ? 'bad' : ''}">${fmt(total)} / ${fmt(bay.height)} mm</dd></dl>
        <div class="btn-col">
          <button data-action="bay-equalize">段の高さを均等にする</button>
          <button data-action="bay-shelf-add">段を追加（最下段）</button>
          <button data-action="bay-add" data-pos="0">左に本を追加</button>
          <button data-action="bay-add" data-pos="1">右に本を追加</button>
          <button data-action="bay-duplicate">この本を複製（商品ごと）</button>
          <button data-action="bay-delete" class="danger" ${pg.bays.length > 1 ? '' : 'disabled'}>この本を削除</button>
        </div>`;
    } else {
      html = `<h3>棚割情報</h3>
        <label class="field">棚割名<input data-field="pg.name" value="${esc(pg.name)}"></label>
        <label class="field">店舗・売場<input data-field="pg.store" value="${esc(pg.store)}"></label>
        <label class="field">メモ<textarea data-field="pg.note" rows="3" placeholder="実施日、変更理由など">${esc(pg.note)}</textarea></label>
        <dl class="kv"><dt>最終更新</dt><dd>${U.dateTime(pg.updatedAt)}</dd>
          <dt>陳列量</dt><dd>${fmt(stats.units)} 個</dd><dt>陳列金額</dt><dd>${fmt(stats.amount)} 円</dd></dl>
        <h4>チェック結果 ${stats.warnings.length ? `<span class="pill bad">${stats.warnings.length}</span>` : '<span class="pill ok">問題なし</span>'}</h4>
        <ul class="warnings">${stats.warnings.map((w) => `<li data-goto-type="${w.type}" data-goto-id="${w.id}">${esc(w.msg)}</li>`).join('')}</ul>
        <h4>操作のヒント</h4>
        <ul class="tips">
          <li>左の商品を棚にドラッグして配置</li>
          <li>配置した商品はドラッグで並べ替え・段移動</li>
          <li>商品を選択して <kbd>+</kbd> <kbd>-</kbd> でフェイス増減、<kbd>←</kbd><kbd>→</kbd><kbd>↑</kbd><kbd>↓</kbd> で移動、<kbd>Delete</kbd> で外す</li>
          <li>段・本の見出しをクリックすると寸法を変更できます</li>
          <li><kbd>Ctrl</kbd>+<kbd>Z</kbd> 元に戻す ／ <kbd>Ctrl</kbd>+<kbd>Y</kbd> やり直し</li>
          <li>データはこのブラウザに自動保存されます。他の人と共有するときは「ファイル → 棚割を書き出し」</li>
        </ul>`;
    }
    el.inspector.innerHTML = html;
    if (focusField) {
      const f = el.inspector.querySelector(`input[data-field="${focusField}"], textarea[data-field="${focusField}"]`);
      if (f) { f.focus(); if (f.select && f.type !== 'textarea') f.select(); }
    }
  }

  function renderStatus(pg, st) {
    el.status.innerHTML = [
      `<span>${pg.bays.length} 本</span>`,
      `<span>${st.shelves} 段</span>`,
      `<span>SKU ${st.sku}</span>`,
      `<span>${st.faces} フェイス</span>`,
      `<span>棚使用率 ${Math.round(st.usage * 100)}%</span>`,
      `<span>陳列量 ${fmt(st.units)} 個</span>`,
      st.warnings.length
        ? `<span class="bad clickable" data-action="show-warnings">⚠ 警告 ${st.warnings.length} 件</span>`
        : '<span class="ok">✓ 問題なし</span>',
      '<span class="spacer"></span>',
      '<span class="muted">自動保存済み（このブラウザ）</span>',
    ].join('');
  }

  // ---------- 変更操作 ----------
  const select = (selection) => { ui.selection = selection; scheduleRender(); };

  function moveItem(itemId, dx, dy) {
    Store.commit((st) => {
      const pg = st.planograms.find((p) => p.id === st.currentId);
      const loc = locateItem(pg, itemId);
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
    Store.commit((st) => {
      const loc = locateItem(Store.current(), itemId);
      if (loc) loc.shelf.items.splice(loc.index, 1);
    });
    ui.selection = null;
    scheduleRender();
  }

  function setField(field, raw) {
    const sel = ui.selection;
    Store.commit(() => {
      const pg = Store.current();
      const [scope, key] = field.split('.');
      if (scope === 'pg') {
        pg[key] = key === 'name' ? (String(raw).trim() || pg.name) : String(raw);
      } else if (scope === 'item' && sel?.type === 'item') {
        const loc = locateItem(pg, sel.id);
        if (loc) loc.item[key] = U.clamp(Math.round(U.num(raw, loc.item[key])), 1, 99);
      } else if (scope === 'shelf' && sel?.type === 'shelf') {
        const loc = locateShelf(pg, sel.id);
        if (loc) loc.shelf.height = U.clamp(Math.round(U.num(raw, loc.shelf.height)), 20, 5000);
      } else if (scope === 'bay' && sel?.type === 'bay') {
        const loc = locateBay(pg, sel.id);
        if (!loc) return;
        if (key === 'name') loc.bay.name = String(raw);
        else {
          const lim = { width: [100, 10000], height: [300, 5000], depth: [50, 3000], base: [0, 1000] }[key];
          loc.bay[key] = U.clamp(Math.round(U.num(raw, loc.bay[key])), lim[0], lim[1]);
        }
      }
    });
    scheduleRender();
  }

  function step(field, delta) {
    const sel = ui.selection;
    if (sel?.type !== 'item') return;
    const loc = locateItem(plan(), sel.id);
    if (!loc) return;
    const key = field.split('.')[1];
    setField(field, loc.item[key] + delta);
  }

  /** 段の空き幅を、各商品のフェイス追加で埋める（幅の小さい順に左から） */
  function fillShelf(shelfId) {
    Store.commit(() => {
      const pg = Store.current();
      const loc = locateShelf(pg, shelfId);
      if (!loc) return;
      const map = productMap();
      const { bay, shelf } = loc;
      const items = shelf.items.filter((it) => map.get(it.productId));
      if (!items.length) return;
      let free = bay.width - shelfUsed(shelf, map);
      let added = true;
      while (added) {
        added = false;
        for (const it of items) {
          const w = map.get(it.productId).width;
          if (w <= free && it.facings < 99) { it.facings++; free -= w; added = true; }
        }
      }
    });
    scheduleRender();
  }

  function cloneBay(bay) {
    return {
      ...structuredClone(bay),
      id: U.uid(),
      shelves: bay.shelves.map((s) => ({
        ...s, id: U.uid(), items: s.items.map((i) => ({ ...i, id: U.uid() })),
      })),
    };
  }

  function addBay(index, template) {
    let newId = null;
    Store.commit(() => {
      const pg = Store.current();
      const t = template || pg.bays[Math.max(0, Math.min(index, pg.bays.length) - 1)] || pg.bays[0];
      const bay = t
        ? Store.makeBay({ width: t.width, height: t.height, depth: t.depth, base: t.base, shelves: t.shelves.length })
        : Store.makeBay();
      if (t) bay.shelves.forEach((s, i) => { s.height = t.shelves[i].height; });
      pg.bays.splice(index, 0, bay);
      newId = bay.id;
    });
    ui.selection = { type: 'bay', id: newId };
    scheduleRender();
  }

  // ---------- 商品マスタ ----------
  function openProductDialog(productId = null) {
    editingProductId = productId;
    const p = productId ? Store.state.products.find((x) => x.id === productId) : null;
    const f = el.productForm;
    f.reset();
    const v = p || { name: '', jan: '', maker: '', category: ui.category && ui.category !== '__unplaced' ? ui.category : '', price: '', width: '', height: '', depth: '', color: '', image: '' };
    for (const k of ['name', 'jan', 'maker', 'category', 'price', 'width', 'height', 'depth', 'image']) f.elements[k].value = v[k] ?? '';
    f.elements.color.value = U.isColor(v.color) && v.color.length === 7 ? v.color : U.colorFor(v.category);
    f.dataset.colorTouched = p ? '1' : '';
    $('#product-dialog-title').textContent = p ? '商品を編集' : '商品を追加';
    $('#product-delete').hidden = !p;
    $('#product-error').textContent = '';
    el.productDialog.returnValue = '';
    el.productDialog.showModal();
    f.elements.name.focus();
  }

  function saveProductFromForm() {
    const f = el.productForm;
    const data = Object.fromEntries(new FormData(f).entries());
    const jan = String(data.jan || '').trim();
    if (jan && Store.state.products.some((p) => p.jan === jan && p.id !== editingProductId)) {
      $('#product-error').textContent = `JAN ${jan} は既に登録されています。`;
      return false;
    }
    if (!f.dataset.colorTouched) data.color = U.colorFor(data.category);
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
    const p = Store.state.products.find((x) => x.id === productId);
    if (!p) return;
    let uses = 0;
    Store.state.planograms.forEach((pg) => pg.bays.forEach((b) => b.shelves.forEach((s) => {
      uses += s.items.filter((i) => i.productId === productId).length;
    })));
    const msg = uses
      ? `「${p.name}」を削除します。\nすべての棚割から ${uses} 箇所の配置も外れます。よろしいですか？`
      : `「${p.name}」を削除します。よろしいですか？`;
    if (!confirm(msg)) return;
    Store.commit((st) => {
      st.products = st.products.filter((x) => x.id !== productId);
      st.planograms.forEach((pg) => pg.bays.forEach((b) => b.shelves.forEach((s) => {
        s.items = s.items.filter((i) => i.productId !== productId);
      })));
    });
    toast('商品を削除しました');
  }

  const CSV_COLUMNS = [
    ['jan', 'JAN'], ['name', '商品名'], ['maker', 'メーカー'], ['category', 'カテゴリ'],
    ['width', '幅'], ['height', '高さ'], ['depth', '奥行'], ['price', '売価'], ['color', '色'], ['image', '画像URL'],
  ];
  const HEADER_ALIASES = {
    jan: ['jan', 'janコード', 'jancode', 'バーコード', '商品コード', 'コード'],
    name: ['商品名', 'name', '品名', '名称'],
    maker: ['メーカー', 'メーカー名', 'maker', 'brand', 'ブランド'],
    category: ['カテゴリ', 'カテゴリー', 'category', '分類', '部門'],
    width: ['幅', '幅mm', 'w', 'width', '横'],
    height: ['高さ', '高さmm', 'h', 'height', '縦'],
    depth: ['奥行', '奥行き', '奥行mm', '奥行きmm', 'd', 'depth'],
    price: ['売価', '価格', '単価', 'price', '本体価格'],
    color: ['色', 'color', '表示色'],
    image: ['画像url', '画像', 'image', 'imageurl', 'image_url'],
  };
  const normHeader = (h) => String(h).toLowerCase().replace(/[\s()（）]/g, '');

  async function importProductsCSV() {
    const file = await U.pickFile('.csv,text/csv');
    if (!file) return;
    const rows = U.parseCSV(U.decodeText(await file.arrayBuffer()));
    if (rows.length < 2) { toast('CSV にデータ行がありません', 'bad'); return; }
    const header = rows[0].map(normHeader);
    const idx = {};
    for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
      const i = header.findIndex((h) => aliases.includes(h));
      if (i >= 0) idx[key] = i;
    }
    if (idx.name === undefined) {
      toast('「商品名」列が見つかりません。テンプレートの列名を使ってください', 'bad');
      return;
    }
    let added = 0; let updated = 0; let skipped = 0;
    Store.commit((st) => {
      for (const r of rows.slice(1)) {
        const rec = {};
        for (const [k, i] of Object.entries(idx)) rec[k] = (r[i] ?? '').trim();
        if (!rec.name) { skipped++; continue; }
        const existing = rec.jan ? st.products.find((p) => p.jan === rec.jan) : null;
        if (existing) {
          const merged = { ...existing };
          for (const [k, v] of Object.entries(rec)) if (v !== '') merged[k] = v;
          if (!rec.color && rec.category && rec.category !== existing.category) merged.color = '';
          Object.assign(existing, Store.normalizeProduct(merged));
          updated++;
        } else {
          st.products.push(Store.normalizeProduct(rec));
          added++;
        }
      }
    });
    toast(`取込完了：追加 ${added} 件 ／ 更新 ${updated} 件${skipped ? ` ／ スキップ ${skipped} 件` : ''}`, 'ok');
  }

  function exportProductsCSV() {
    const rows = [CSV_COLUMNS.map(([, h]) => h), ...Store.state.products.map((p) => CSV_COLUMNS.map(([k]) => p[k]))];
    U.download(`商品マスタ_${U.stamp()}.csv`, U.toCSV(rows), 'text/csv');
  }

  function exportTemplateCSV() {
    const rows = [
      CSV_COLUMNS.map(([, h]) => h),
      ['4900000000000', '（例）緑茶 525ml', '〇〇飲料', 'お茶', '66', '210', '66', '128', '', ''],
    ];
    U.download('商品マスタ取込テンプレート.csv', U.toCSV(rows), 'text/csv');
  }

  // ---------- 棚割ファイル ----------
  function exportPlanogramJSON() {
    const pg = plan();
    const used = new Set();
    pg.bays.forEach((b) => b.shelves.forEach((s) => s.items.forEach((i) => used.add(i.productId))));
    const data = {
      format: 'tanawari-planogram', version: 1, exportedAt: new Date().toISOString(),
      planogram: pg, products: Store.state.products.filter((p) => used.has(p.id)),
    };
    U.download(`棚割_${U.safeName(pg.name)}_${U.stamp()}.json`, JSON.stringify(data, null, 2), 'application/json');
  }

  function importPlanogram(data) {
    if (data?.format !== 'tanawari-planogram' || !data.planogram?.bays) throw new Error('棚割ファイルの形式ではありません');
    let added = 0;
    Store.commit((st) => {
      const idMap = new Map();
      for (const raw of data.products || []) {
        const p = Store.normalizeProduct(raw);
        const existing = (p.jan && st.products.find((x) => x.jan === p.jan)) || st.products.find((x) => x.id === raw.id && !p.jan && x.name === p.name);
        if (existing) idMap.set(raw.id, existing.id);
        else { p.id = U.uid(); st.products.push(p); idMap.set(raw.id, p.id); added++; }
      }
      const src = data.planogram;
      const pg = {
        id: U.uid(),
        name: String(src.name || '読み込んだ棚割'),
        store: String(src.store || ''),
        note: String(src.note || ''),
        updatedAt: Date.now(),
        bays: src.bays.map((b) => ({
          id: U.uid(),
          name: String(b.name || ''),
          width: U.num(b.width, 900), height: U.num(b.height, 1800), depth: U.num(b.depth, 450), base: U.num(b.base, 100),
          shelves: (b.shelves || []).map((s) => ({
            id: U.uid(),
            height: U.num(s.height, 300),
            items: (s.items || []).map((i) => ({
              id: U.uid(),
              productId: idMap.get(i.productId) || i.productId,
              facings: U.clamp(Math.round(U.num(i.facings, 1)), 1, 99),
              stack: U.clamp(Math.round(U.num(i.stack, 1)), 1, 99),
            })),
          })),
        })),
      };
      if (st.planograms.some((p) => p.name === pg.name)) pg.name += '（読込）';
      st.planograms.push(pg);
      st.currentId = pg.id;
    });
    ui.selection = null;
    toast(`棚割を読み込みました${added ? `（新規商品 ${added} 件を商品マスタに追加）` : ''}`, 'ok');
  }

  async function importJSONFile(expect) {
    const file = await U.pickFile('.json,application/json');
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
        if (expect === 'planogram') { toast('これはバックアップファイルです。「バックアップから復元」を使ってください', 'bad'); return; }
        const s = data.state;
        if (!s || !Array.isArray(s.products) || !Array.isArray(s.planograms)) throw new Error('バックアップの内容が不正です');
        if (!confirm(`現在のデータ（棚割 ${Store.state.planograms.length} 件・商品 ${Store.state.products.length} 件）を\nバックアップの内容（棚割 ${s.planograms.length} 件・商品 ${s.products.length} 件）で置き換えます。よろしいですか？\n（直後なら「元に戻す」で戻せます）`)) return;
        Store.replaceAll(s);
        ui.selection = null;
        toast('バックアップから復元しました', 'ok');
      } else {
        importPlanogram(data);
      }
    } catch (e) {
      toast(e.message || '読み込みに失敗しました', 'bad');
    }
  }

  function exportTableCSV() {
    const pg = plan();
    const map = productMap();
    const rows = [['棚割名', '店舗', '本', '段(上から)', '位置(左から)', 'JAN', '商品名', 'メーカー', 'カテゴリ', 'フェイス', '積段', '奥行列', '陳列量', '占有幅mm', '売価', '陳列金額']];
    pg.bays.forEach((bay, bi) => bay.shelves.forEach((sh, si) => sh.items.forEach((it, ii) => {
      const p = map.get(it.productId);
      const q = qty(it, p, bay);
      rows.push([pg.name, pg.store, bi + 1, si + 1, ii + 1, p?.jan, p?.name || '不明な商品', p?.maker, p?.category,
        it.facings, it.stack, depthRows(p, bay), q, (p?.width || 0) * it.facings, p?.price, q * (p?.price || 0)]);
    })));
    U.download(`棚割表_${U.safeName(pg.name)}_${U.stamp()}.csv`, U.toCSV(rows), 'text/csv');
  }

  function zoomTo(scale) {
    ui.scale = U.clamp(Math.round(scale * 100) / 100, 0.08, 1.2);
    savePrefs();
    scheduleRender();
  }

  function zoomFit() {
    const pg = plan();
    const totalW = pg.bays.reduce((a, b) => a + b.width, 0);
    const maxH = Math.max(...pg.bays.map((b) => Math.max(b.height, bayTotalHeight(b))));
    const r = el.canvas.getBoundingClientRect();
    const bayCount = pg.bays.length;
    zoomTo(Math.min((r.width - 120 - bayCount * 4) / totalW, (r.height - 80) / maxH));
  }

  // ---------- アクション ----------
  const actions = {
    'pg-new': () => { el.pgForm.reset(); el.pgDialog.returnValue = ''; el.pgDialog.showModal(); },
    'pg-duplicate': () => {
      const src = plan();
      Store.commit((st) => {
        const copy = { ...structuredClone(src), id: U.uid(), name: `${src.name} のコピー`, updatedAt: Date.now() };
        copy.bays = src.bays.map(cloneBay);
        st.planograms.push(copy);
        st.currentId = copy.id;
      });
      ui.selection = null;
      toast('棚割を複製しました', 'ok');
    },
    'pg-delete': () => {
      const pg = plan();
      if (!confirm(`棚割「${pg.name}」を削除します。よろしいですか？`)) return;
      Store.commit((st) => {
        st.planograms = st.planograms.filter((p) => p.id !== pg.id);
        st.currentId = st.planograms[0]?.id;
      });
      ui.selection = null;
      toast('棚割を削除しました（「元に戻す」で戻せます）');
    },
    undo: () => Store.undo(),
    redo: () => Store.redo(),
    'view-chart': () => { ui.view = 'chart'; savePrefs(); scheduleRender(); },
    'view-table': () => { ui.view = 'table'; savePrefs(); scheduleRender(); },
    'zoom-fit': zoomFit,
    'export-json': exportPlanogramJSON,
    'import-json': () => importJSONFile('planogram'),
    'export-table-csv': exportTableCSV,
    print: () => {
      if (ui.view === 'chart') zoomFit();
      setTimeout(() => window.print(), 100);
    },
    backup: () => U.download(`棚割ツール_バックアップ_${U.stamp()}.json`,
      JSON.stringify({ format: 'tanawari-backup', version: 1, exportedAt: new Date().toISOString(), state: Store.state }), 'application/json'),
    restore: () => importJSONFile('backup'),
    reset: () => {
      if (!confirm('すべての棚割と商品マスタを消去し、サンプルデータに戻します。よろしいですか？\n（直後なら「元に戻す」で戻せます）')) return;
      Store.replaceAll(Store.defaultState());
      ui.selection = null;
    },
    'product-new': () => openProductDialog(),
    'product-delete': () => {
      const id = editingProductId;
      el.productDialog.close('cancel');
      deleteProduct(id);
    },
    'products-import': importProductsCSV,
    'products-export': exportProductsCSV,
    'products-template': exportTemplateCSV,
    step: (btn) => step(btn.dataset.field, Number(btn.dataset.delta)),
    'item-move': (btn) => moveItem(ui.selection.id, Number(btn.dataset.dx || 0), Number(btn.dataset.dy || 0)),
    'item-delete': () => deleteItem(ui.selection.id),
    'item-edit-product': () => {
      const loc = locateItem(plan(), ui.selection.id);
      if (loc) openProductDialog(loc.item.productId);
    },
    'shelf-add': (btn) => {
      const loc = locateShelf(plan(), ui.selection.id);
      let newId;
      Store.commit(() => {
        const l = locateShelf(Store.current(), loc.shelf.id);
        const s = Store.makeShelf(l.shelf.height);
        l.bay.shelves.splice(l.si + Number(btn.dataset.pos), 0, s);
        newId = s.id;
      });
      select({ type: 'shelf', id: newId });
    },
    'shelf-clear': () => {
      Store.commit(() => { const l = locateShelf(Store.current(), ui.selection.id); if (l) l.shelf.items = []; });
    },
    'shelf-fit': () => fillShelf(ui.selection.id),
    'shelf-delete': () => {
      const l = locateShelf(plan(), ui.selection.id);
      if (l.shelf.items.length && !confirm('この段には商品が配置されています。段ごと削除しますか？')) return;
      Store.commit(() => {
        const x = locateShelf(Store.current(), ui.selection.id);
        if (x && x.bay.shelves.length > 1) x.bay.shelves.splice(x.si, 1);
      });
      select({ type: 'bay', id: l.bay.id });
    },
    'bay-add': (btn) => {
      const { bi } = locateBay(plan(), ui.selection.id);
      const t = plan().bays[bi];
      addBay(bi + Number(btn.dataset.pos), t);
    },
    'bay-add-end': () => addBay(plan().bays.length),
    'bay-duplicate': () => {
      let newId;
      Store.commit(() => {
        const pg = Store.current();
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
        const pg = Store.current();
        if (pg.bays.length > 1) pg.bays.splice(bi, 1);
      });
      ui.selection = null;
      scheduleRender();
    },
    'bay-equalize': () => {
      Store.commit(() => {
        const { bay } = locateBay(Store.current(), ui.selection.id);
        const h = Math.floor((bay.height - bay.base) / bay.shelves.length);
        bay.shelves.forEach((s) => { s.height = h; });
      });
    },
    'bay-shelf-add': () => {
      Store.commit(() => {
        const { bay } = locateBay(Store.current(), ui.selection.id);
        bay.shelves.push(Store.makeShelf(bay.shelves[bay.shelves.length - 1]?.height || 300));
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
        if (btn.closest('form') && btn.dataset.action === 'product-delete') e.preventDefault();
        actions[btn.dataset.action](btn);
      }
    });
    document.addEventListener('click', (e) => {
      const menu = $('details.menu');
      if (menu.open && !menu.contains(e.target)) menu.open = false;
    });

    el.pgSelect.addEventListener('change', () => { ui.selection = null; Store.setCurrent(el.pgSelect.value); });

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

    // インスペクター：入力
    el.inspector.addEventListener('change', (e) => {
      const f = e.target.dataset.field;
      if (f) setField(f, e.target.value);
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
    el.category.addEventListener('change', () => { ui.category = el.category.value; scheduleRender(); });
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

    // ドラッグ＆ドロップ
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
      document.querySelectorAll('.dragging').forEach((x) => x.classList.remove('dragging'));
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

    // ズーム
    el.zoom.addEventListener('input', () => zoomTo(Number(el.zoom.value)));

    // ダイアログ
    el.productForm.elements.color.addEventListener('input', () => { el.productForm.dataset.colorTouched = '1'; });
    el.productDialog.addEventListener('close', () => {
      if (el.productDialog.returnValue === 'ok') {
        if (!saveProductFromForm()) { el.productDialog.returnValue = ''; el.productDialog.showModal(); }
      }
    });
    el.pgDialog.addEventListener('close', () => {
      if (el.pgDialog.returnValue !== 'ok') return;
      const d = Object.fromEntries(new FormData(el.pgForm).entries());
      const opts = {
        name: String(d.name).trim() || '新しい棚割',
        store: String(d.store || '').trim(),
        bays: U.clamp(Math.round(U.num(d.bays, 3)), 1, 40),
        shelves: U.clamp(Math.round(U.num(d.shelves, 5)), 1, 15),
        width: U.clamp(U.num(d.width, 900), 100, 10000),
        height: U.clamp(U.num(d.height, 1800), 300, 5000),
        depth: U.clamp(U.num(d.depth, 450), 50, 3000),
        base: U.clamp(U.num(d.base, 100), 0, 1000),
      };
      Store.commit((st) => {
        const pg = Store.makePlanogram(opts);
        st.planograms.push(pg);
        st.currentId = pg.id;
      });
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
      if (typing || mod) return;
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
      if (e.key === Store.KEY) toast('別のタブでデータが更新されました。再読み込みすると反映されます。');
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
      const pg = Store.current();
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
  Store.load();
  Store.subscribe(scheduleRender);
  bindEvents();
  render();
})();
