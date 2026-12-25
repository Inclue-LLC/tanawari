'use strict';

/**
 * データ保持・元に戻す／やり直し・保存先（ローカル／クラウド）とのやり取り
 *
 * product = { id, jan, sku, name, title(作品名), character, kind(商品種別), sales(販売形態),
 *             maker, price, release(発売日), width, height, depth, image(画像参照) }
 * planogram = { id, name, store, note, updatedAt, updatedBy,
 *   panels: [{ id, name, width, height,
 *     parts: [{ id, type: 'shelf'|'hook', y, depth, length, items: [{ id, productId, facings, stack }] }] }] }
 *
 * 什器はパネル什器のみ。width は棚板・フックバーを付けられる内寸、height は床からの全高（mm）。
 * part.y は床からの高さ（棚板は上面、フックバーは上端）。parts は上にあるものから順に並べる。
 * 変更は「ドキュメント」（商品 1 件、棚割 1 件）単位で差分を取り、履歴と保存先への書き込みに使う。
 */
const Store = (() => {
  const LOCAL_KEY = 'tanawari.v2';
  const LEGACY_KEY = 'tanawari.v1';
  const CURRENT_KEY = 'tanawari.current';
  const MAX_HISTORY = 100;

  const state = { products: [], planograms: [] };
  let currentId = null;
  let undoStack = [];
  let redoStack = [];
  const listeners = [];
  let backend = null;

  // ---------- 商品種別ごとの標準サイズ（パッケージ込み・mm） ----------
  const KINDS = {
    'アクリルキーホルダー': { width: 70, height: 130, depth: 8, display: 'hook' },
    'アクリルスタンド': { width: 90, height: 150, depth: 15, display: 'hook' },
    '缶バッジ': { width: 65, height: 80, depth: 20, display: 'hook' },
    'ラバーストラップ': { width: 70, height: 130, depth: 10, display: 'hook' },
    'ステッカー': { width: 80, height: 130, depth: 2, display: 'hook' },
    'マスコット': { width: 90, height: 150, depth: 50, display: 'hook' },
    'クリアファイル': { width: 225, height: 310, depth: 3, display: 'hook' },
    'ミニタオル': { width: 200, height: 300, depth: 20, display: 'shelf' },
    'ぬいぐるみ': { width: 150, height: 200, depth: 100, display: 'shelf' },
    'トレーディングBOX': { width: 160, height: 110, depth: 160, display: 'shelf' },
    'Tシャツ': { width: 250, height: 330, depth: 30, display: 'shelf' },
    'マグカップ': { width: 120, height: 110, depth: 90, display: 'shelf' },
  };
  const SALES = ['通常', 'ブラインド', 'BOX'];

  // ---------- パネル什器の寸法（mm） ----------
  const GEO = {
    PITCH: 25, // 支柱の穴のピッチ。棚板・フックバーの高さはこの単位でそろえる
    SHELF_T: 25, // 棚板の厚さ
    BAR_T: 15, // フックバーの太さ
    BASE: 60, // 床からパネル下端まで（キャスター部分）
    TOP: 30, // パネル上部の枠
    POST: 35, // 左右の支柱の幅（表示のみ）
  };
  const snap = (y) => Math.round(y / GEO.PITCH) * GEO.PITCH;

  function makePart(type = 'shelf', y = 300) {
    return { id: U.uid(), type: type === 'hook' ? 'hook' : 'shelf', y: snap(y), depth: 300, length: 150, items: [] };
  }

  /** 新しいパネル。最下段に棚板を 1 枚付けた状態で作る */
  function makePanel({ name = '', width = 900, height = 1500 } = {}) {
    return { id: U.uid(), name, width, height, parts: [makePart('shelf', 150)] };
  }

  function makePlanogram({ name = '新しい棚割', store = '', panels = 1, ...panelOpts } = {}) {
    return {
      id: U.uid(), name, store, note: '', updatedAt: Date.now(), updatedBy: '',
      panels: Array.from({ length: Math.max(1, panels) }, () => makePanel(panelOpts)),
    };
  }

  const sortParts = (panel) => { panel.parts.sort((a, b) => b.y - a.y); return panel; };

  const makeItem = (productId, facings = 1, stack = 1, x = null) => ({ id: U.uid(), productId, facings, stack, x });

  /** 商品を同じ間隔で並べる（両端と商品の間を同じだけ空ける）。widthOf(item) は 1 件の占有幅 */
  function spreadItems(part, widthOf, panelWidth) {
    const ws = part.items.map(widthOf);
    const total = ws.reduce((a, b) => a + b, 0);
    const gap = Math.max(0, (panelWidth - total) / (part.items.length + 1));
    let x = gap;
    part.items.forEach((it, i) => {
      it.x = Math.max(0, Math.round(x / 5) * 5);
      x += ws[i] + gap;
    });
  }

  function normalizeProduct(p = {}) {
    const pos = (v, d) => { const n = U.num(v, d); return n > 0 ? n : d; };
    const str = (v) => String(v ?? '').trim();
    const kind = str(p.kind ?? p.category);
    const preset = KINDS[kind] || {};
    const sales = SALES.includes(str(p.sales)) ? str(p.sales) : '通常';
    return {
      id: str(p.id) || U.uid(),
      jan: str(p.jan),
      sku: str(p.sku),
      name: str(p.name) || '(名称未設定)',
      variant: str(p.variant),
      title: str(p.title),
      character: str(p.character),
      kind,
      sales,
      maker: str(p.maker),
      price: Math.max(0, U.num(p.price, 0)),
      release: str(p.release),
      width: pos(p.width, preset.width || 60),
      height: pos(p.height, preset.height || 100),
      depth: pos(p.depth, preset.depth || 30),
      image: str(p.image),
    };
  }

  function normalizeItems(items) {
    const n = (v, d) => U.clamp(Math.round(U.num(v, d)), 1, 99);
    return (Array.isArray(items) ? items : []).map((i) => ({
      id: String(i.id || U.uid()), productId: String(i.productId || ''), facings: n(i.facings, 1), stack: n(i.stack, 1),
      // 左端からの位置（mm）。null は「前の商品の右隣」（以前のデータ）
      x: i.x === null || i.x === undefined || i.x === '' || !Number.isFinite(Number(i.x)) ? null : U.clamp(Math.round(Number(i.x)), 0, 3000),
    }));
  }

  /** 以前の形式（ゴンドラ bays と段 shelves）をパネルと棚板・フックバーに変換 */
  function bayToPanel(b) {
    let y = U.num(b.base, 100);
    const parts = [];
    for (const s of [...(b.shelves || [])].reverse()) {
      const h = U.num(s.height, 300);
      if (s.type === 'hook') parts.push({ type: 'hook', y: y + h, length: s.hookLength, items: s.items });
      else parts.push({ type: 'shelf', y: y + GEO.SHELF_T, depth: b.depth, items: s.items });
      y += h;
    }
    return { id: b.id, name: b.name, width: b.width, height: Math.max(U.num(b.height, 1800), y + GEO.TOP), parts };
  }

  function normalizePlanogram(g = {}) {
    const n = (v, d, lo, hi) => U.clamp(Math.round(U.num(v, d)), lo, hi);
    const panels = Array.isArray(g.panels) ? g.panels : Array.isArray(g.bays) ? g.bays.map(bayToPanel) : [];
    return {
      id: String(g.id || U.uid()),
      name: String(g.name || '棚割'),
      store: String(g.store || ''),
      note: String(g.note || ''),
      updatedAt: U.num(g.updatedAt, Date.now()),
      updatedBy: String(g.updatedBy || ''),
      panels: panels.map((p) => sortParts({
        id: String(p.id || U.uid()),
        name: String(p.name || ''),
        width: n(p.width, 900, 300, 3000),
        height: n(p.height, 1500, 600, 3000),
        parts: (Array.isArray(p.parts) ? p.parts : []).map((x) => ({
          id: String(x.id || U.uid()),
          type: x.type === 'hook' ? 'hook' : 'shelf',
          y: n(x.y, 300, 0, 3000),
          depth: n(x.depth, 300, 50, 1000),
          length: n(x.length, 150, 30, 500),
          items: normalizeItems(x.items),
        })),
      })),
    };
  }

  // ---------- サンプルデータ（架空の作品・キャラクター） ----------
  function ean13(body12) {
    const sum = [...body12].reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
    return body12 + ((10 - (sum % 10)) % 10);
  }

  /** サンプル画像。商品の縦横比に合わせて作る（棚割図では画像の比率を変えずに表示するため） */
  function sampleImage(kind, color, label, w, h) {
    const H = Math.round((100 * h) / w);
    const k = Math.min(1, H / 140);
    const cy = H * 0.42;
    const r = 25 * k;
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='100' height='${H}' viewBox='0 0 100 ${H}'>`
      + `<rect width='100' height='${H}' rx='8' fill='${color}'/>`
      + `<rect x='6' y='${10 * k + 4}' width='88' height='${H - 10 * k - 10}' rx='6' fill='#fff' fill-opacity='.45'/>`
      + `<circle cx='50' cy='${7 * k}' r='${3.5 * k}' fill='#fff'/>`
      + `<g transform='translate(50 ${cy}) scale(${k})'>`
      + `<circle r='25' fill='#fff'/>`
      + `<circle cx='-9' cy='-3' r='3.6' fill='#2b2b33'/><circle cx='9' cy='-3' r='3.6' fill='#2b2b33'/>`
      + `<path d='M-7 8 Q0 14 7 8' stroke='#2b2b33' stroke-width='2.6' fill='none' stroke-linecap='round'/>`
      + `<circle cx='-14' cy='7' r='4' fill='#ff8fa3' fill-opacity='.6'/><circle cx='14' cy='7' r='4' fill='#ff8fa3' fill-opacity='.6'/></g>`
      + `<text x='50' y='${cy + r + 21 * k}' font-size='${15 * k}' text-anchor='middle' font-weight='700' fill='#222' font-family='sans-serif'>${label}</text>`
      + `<text x='50' y='${cy + r + 36 * k}' font-size='${9.5 * k}' text-anchor='middle' fill='#333' font-family='sans-serif'>${kind}</text></svg>`;
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }

  function sampleData() {
    const CH = {
      ルナ: ['ほしぞらパレット', '#9aa6f0'], ソラ: ['ほしぞらパレット', '#7cc7ee'], ヒナタ: ['ほしぞらパレット', '#f6c65b'],
      くまお: ['もりのもふもふ', '#c89a72'], うさこ: ['もりのもふもふ', '#f5abc2'],
    };
    const prices = {
      アクリルキーホルダー: 880, アクリルスタンド: 1650, ステッカー: 440, 缶バッジ: 550, クリアファイル: 440,
      トレーディングBOX: 6600, ぬいぐるみ: 3300, ラバーストラップ: 770, マスコット: 1980, ミニタオル: 990,
    };
    const short = { アクリルキーホルダー: 'アクキー', アクリルスタンド: 'アクスタ', ラバーストラップ: 'ラバスト', トレーディングBOX: 'トレBOX' };
    const products = [];
    const by = {};
    let seq = 1;
    const add = (kind, chara, opts = {}) => {
      const [title, color] = CH[chara] || [opts.title, opts.color];
      const label = opts.label || chara;
      const p = normalizeProduct({
        jan: ean13(`200000${String(seq).padStart(6, '0')}`),
        sku: `SMP-${String(seq).padStart(4, '0')}`,
        name: opts.name || `${title} ${kind}`,
        variant: opts.name ? '' : label,
        title, character: opts.character ?? chara, kind, sales: opts.sales || '通常',
        maker: 'サンプル商事', price: prices[kind], release: '2026-11-20',
        ...KINDS[kind],
        image: sampleImage(short[kind] || kind, color, label, KINDS[kind].width, KINDS[kind].height),
      });
      seq++;
      products.push(p);
      by[`${kind}:${label}`] = p.id;
    };
    for (const c of ['ルナ', 'ソラ', 'ヒナタ']) {
      add('アクリルキーホルダー', c); add('アクリルスタンド', c); add('ステッカー', c);
    }
    add('缶バッジ', null, { title: 'ほしぞらパレット', color: '#b8c0f5', label: '全6種', character: '', sales: 'ブラインド', name: 'ほしぞらパレット トレーディング缶バッジ（全6種）' });
    add('クリアファイル', null, { title: 'ほしぞらパレット', color: '#cfd6ff', label: '集合', character: '', name: 'ほしぞらパレット クリアファイル 集合' });
    add('トレーディングBOX', null, { title: 'ほしぞらパレット', color: '#8f9ae0', label: '10個入', character: '', sales: 'BOX', name: 'ほしぞらパレット トレーディングアクリル BOX（10個入）' });
    add('ぬいぐるみ', 'ルナ'); add('ぬいぐるみ', 'ソラ');
    for (const c of ['くまお', 'うさこ']) {
      add('アクリルキーホルダー', c); add('ラバーストラップ', c); add('マスコット', c); add('ぬいぐるみ', c); add('ミニタオル', c);
    }
    add('缶バッジ', null, { title: 'もりのもふもふ', color: '#e6c3a5', label: '全5種', character: '', sales: 'ブラインド', name: 'もりのもふもふ トレーディング缶バッジ（全5種）' });

    const pg = makePlanogram({ name: 'サンプル：キャラクターグッズ パネル什器', panels: 2, width: 900, height: 1500 });
    const build = (panel, name, parts) => {
      panel.name = '';
      panel.parts = parts.map(([type, y, list]) => {
        const part = makePart(type, y);
        part.items = list.map(([k, f, st = 1]) => makeItem(by[k], f, st));
        // 実際の売場のように、商品の間を少し空けて並べる
        spreadItems(part, (it) => products.find((p) => p.id === it.productId).width * it.facings, panel.width);
        return part;
      });
      sortParts(panel);
    };
    // 商品名を下に表示するので、段の間は商品の高さ＋名前の分を空けている
    build(pg.panels[0], 'ほしぞらパレット', [
      ['hook', 1450, [['アクリルキーホルダー:ルナ', 2], ['アクリルキーホルダー:ソラ', 2], ['アクリルキーホルダー:ヒナタ', 2],
        ['ステッカー:ルナ', 1], ['ステッカー:ソラ', 1], ['ステッカー:ヒナタ', 1]]],
      ['hook', 1225, [['アクリルスタンド:ルナ', 2], ['アクリルスタンド:ソラ', 2], ['アクリルスタンド:ヒナタ', 2]]],
      ['hook', 975, [['缶バッジ:全6種', 6]]],
      ['shelf', 575, [['トレーディングBOX:10個入', 3]]],
      ['shelf', 300, [['ぬいぐるみ:ルナ', 2], ['ぬいぐるみ:ソラ', 2]]],
      ['shelf', 100, [['トレーディングBOX:10個入', 2]]],
    ]);
    build(pg.panels[1], 'もりのもふもふ', [
      ['hook', 1450, [['アクリルキーホルダー:くまお', 3], ['アクリルキーホルダー:うさこ', 3], ['缶バッジ:全5種', 4]]],
      ['hook', 1225, [['ラバーストラップ:くまお', 3], ['ラバーストラップ:うさこ', 3]]],
      ['hook', 1000, [['マスコット:くまお', 3], ['マスコット:うさこ', 3]]],
      ['shelf', 400, [['ミニタオル:くまお', 2], ['ミニタオル:うさこ', 2]]],
      ['shelf', 100, [['ぬいぐるみ:くまお', 2], ['ぬいぐるみ:うさこ', 2]]],
    ]);
    return { products, planograms: [pg] };
  }

  // ---------- 差分 ----------
  function index() {
    const m = new Map();
    for (const p of state.products) m.set('p:' + p.id, JSON.stringify(p));
    for (const g of state.planograms) m.set('g:' + g.id, JSON.stringify(g));
    return m;
  }
  function diff(a, b) {
    const before = {};
    const after = {};
    for (const [k, v] of a) if (b.get(k) !== v) { before[k] = v; after[k] = b.get(k) ?? null; }
    for (const [k, v] of b) if (!a.has(k)) { before[k] = null; after[k] = v; }
    return Object.keys(after).length ? { before, after } : null;
  }
  /** docs = { 'p:id' | 'g:id': JSON文字列 | null(削除) } を状態に反映 */
  function applyDocs(docs) {
    for (const [key, json] of Object.entries(docs)) {
      const kind = key.slice(0, 2);
      const id = key.slice(2);
      const arr = kind === 'p:' ? state.products : state.planograms;
      const i = arr.findIndex((x) => x.id === id);
      if (json === null) { if (i >= 0) arr.splice(i, 1); continue; }
      const obj = JSON.parse(json);
      if (i >= 0) arr[i] = obj; else arr.push(obj);
    }
  }

  // ---------- 現在の棚割 ----------
  function ensureCurrent() {
    if (state.planograms.some((p) => p.id === currentId)) return;
    const sorted = sortedPlanograms();
    currentId = sorted[0]?.id || null;
  }
  const sortedPlanograms = () => [...state.planograms].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  const current = () => state.planograms.find((p) => p.id === currentId) || null;
  function setCurrent(id) {
    if (currentId === id) return;
    currentId = id;
    ensureCurrent();
    try { localStorage.setItem(CURRENT_KEY, currentId || ''); } catch { /* 無視 */ }
    emit();
  }

  const emit = (info = {}) => listeners.forEach((fn) => fn(info));

  // ---------- 変更 ----------
  /** 状態を変更する唯一の入口。変更があれば履歴に積み、保存先へ書き込む。 */
  function commit(fn) {
    const before = index();
    const result = fn(state);
    let after = index();
    const d0 = diff(before, after);
    if (!d0) return result;
    // 変更された棚割に更新日時・更新者を付ける
    for (const key of Object.keys(d0.after)) {
      if (!key.startsWith('g:') || d0.after[key] === null) continue;
      const g = state.planograms.find((x) => x.id === key.slice(2));
      if (g) { g.updatedAt = Date.now(); g.updatedBy = user(); }
    }
    after = index();
    const d = diff(before, after);
    undoStack.push(d);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack = [];
    ensureCurrent();
    backend.write(d.after, state);
    emit();
    return result;
  }

  function travel(from, to, side) {
    const d = from.pop();
    if (!d) return;
    applyDocs(d[side]);
    to.push(d);
    ensureCurrent();
    backend.write(d[side], state);
    emit();
  }

  /** 他の利用者による変更を反映（履歴には積まない） */
  function applyRemote(docs) {
    const changed = {};
    for (const [k, v] of Object.entries(docs)) {
      const kind = k.slice(0, 2);
      const arr = kind === 'p:' ? state.products : state.planograms;
      const cur = arr.find((x) => x.id === k.slice(2));
      const curJson = cur ? JSON.stringify(cur) : null;
      if (curJson !== v) changed[k] = v;
    }
    if (!Object.keys(changed).length) return [];
    applyDocs(changed);
    ensureCurrent();
    emit({ remote: Object.keys(changed) });
    return Object.keys(changed);
  }

  function user() { return backend?.user?.email || ''; }

  // ---------- 保存先：このブラウザ ----------
  const LocalBackend = {
    name: 'local',
    user: null,
    timer: null,
    failed: false,
    async load() {
      try {
        const raw = localStorage.getItem(LOCAL_KEY);
        if (raw) {
          const s = JSON.parse(raw);
          if (s && Array.isArray(s.products) && Array.isArray(s.planograms)) return { data: s, fresh: false };
        }
        const legacy = localStorage.getItem(LEGACY_KEY);
        if (legacy) {
          const s = JSON.parse(legacy);
          if (s && Array.isArray(s.products) && Array.isArray(s.planograms)) return { data: s, fresh: true };
        }
      } catch (e) {
        console.warn('保存データの読み込みに失敗しました', e);
      }
      return { data: sampleData(), fresh: true };
    },
    write(_docs, s) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        try {
          localStorage.setItem(LOCAL_KEY, JSON.stringify({ version: 2, products: s.products, planograms: s.planograms }));
        } catch (e) {
          if (!this.failed) alert('ブラウザへの保存に失敗しました（容量不足またはブラウザの設定による可能性があります）。「全データをバックアップ」で保管してください。');
          this.failed = true;
        }
      }, 150);
    },
  };

  async function start(be) {
    backend = be;
    const { data, fresh } = await be.load();
    state.products = (data.products || []).map(normalizeProduct);
    state.planograms = (data.planograms || []).map(normalizePlanogram);
    try { currentId = localStorage.getItem(CURRENT_KEY) || null; } catch { currentId = null; }
    ensureCurrent();
    if (fresh) be.write({}, state);
    emit();
  }

  return {
    get products() { return state.products; },
    get planograms() { return state.planograms; },
    get backend() { return backend; },
    start, commit, applyRemote, current, setCurrent, sortedPlanograms, user,
    undo: () => travel(undoStack, redoStack, 'before'),
    redo: () => travel(redoStack, undoStack, 'after'),
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    clearHistory: () => { undoStack = []; redoStack = []; },
    subscribe: (fn) => listeners.push(fn),
    makePart, makePanel, makePlanogram, makeItem, spreadItems, sortParts, snap, GEO, normalizeProduct, normalizePlanogram, sampleData,
    KINDS, SALES, LocalBackend, LOCAL_KEY,
  };
})();
