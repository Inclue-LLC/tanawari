'use strict';

/**
 * データ保持・元に戻す／やり直し・保存先（ローカル／クラウド）とのやり取り
 *
 * product = { id, jan, sku, name, title(作品名), character, kind(商品種別), sales(販売形態),
 *             maker, price, release(発売日), width, height, depth, image(画像参照) }
 * planogram = { id, name, store, note, updatedAt, updatedBy,
 *   bays: [{ id, name, width, height, depth, base,
 *     shelves: [{ id, type: 'shelf'|'hook', height, hookLength, items: [{ id, productId, facings, stack }] }] }] }
 *
 * 寸法の単位はすべて mm。shelves[0] が最上段。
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

  // ---------- ファクトリ ----------
  const makeShelf = (height = 300, type = 'shelf') => ({ id: U.uid(), type, height, hookLength: 150, items: [] });

  /** hooks 段のフックを上に、shelves 段の棚を下に作る */
  function makeBay({ name = '', width = 900, height = 1800, depth = 450, base = 100, shelves = 5, hooks = 0 } = {}) {
    const count = Math.max(1, shelves + hooks);
    const h = Math.floor((height - base) / count);
    const rows = [];
    for (let i = 0; i < hooks; i++) rows.push(makeShelf(h, 'hook'));
    for (let i = 0; i < shelves; i++) rows.push(makeShelf(h, 'shelf'));
    if (!rows.length) rows.push(makeShelf(h));
    return { id: U.uid(), name, width, height, depth, base, shelves: rows };
  }

  function makePlanogram({ name = '新しい棚割', store = '', bays = 3, ...bayOpts } = {}) {
    return {
      id: U.uid(), name, store, note: '', updatedAt: Date.now(), updatedBy: '',
      bays: Array.from({ length: Math.max(1, bays) }, () => makeBay(bayOpts)),
    };
  }

  const makeItem = (productId, facings = 1, stack = 1) => ({ id: U.uid(), productId, facings, stack });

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

  function normalizePlanogram(g = {}) {
    const n = (v, d, lo, hi) => U.clamp(Math.round(U.num(v, d)), lo, hi);
    return {
      id: String(g.id || U.uid()),
      name: String(g.name || '棚割'),
      store: String(g.store || ''),
      note: String(g.note || ''),
      updatedAt: U.num(g.updatedAt, Date.now()),
      updatedBy: String(g.updatedBy || ''),
      bays: (Array.isArray(g.bays) ? g.bays : []).map((b) => ({
        id: String(b.id || U.uid()),
        name: String(b.name || ''),
        width: n(b.width, 900, 100, 10000),
        height: n(b.height, 1800, 300, 5000),
        depth: n(b.depth, 450, 50, 3000),
        base: n(b.base, 100, 0, 1000),
        shelves: (Array.isArray(b.shelves) ? b.shelves : []).map((s) => ({
          id: String(s.id || U.uid()),
          type: s.type === 'hook' ? 'hook' : 'shelf',
          height: n(s.height, 300, 20, 5000),
          hookLength: n(s.hookLength, 150, 10, 1000),
          items: (Array.isArray(s.items) ? s.items : []).map((i) => ({
            id: String(i.id || U.uid()),
            productId: String(i.productId || ''),
            facings: n(i.facings, 1, 1, 99),
            stack: n(i.stack, 1, 1, 99),
          })),
        })),
      })),
    };
  }

  // ---------- サンプルデータ（架空の作品・キャラクター） ----------
  function ean13(body12) {
    const sum = [...body12].reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
    return body12 + ((10 - (sum % 10)) % 10);
  }

  function sampleImage(kind, color, label) {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 140' preserveAspectRatio='none'>`
      + `<rect width='100' height='140' rx='8' fill='${color}'/>`
      + `<rect x='6' y='14' width='88' height='120' rx='6' fill='#fff' fill-opacity='.45'/>`
      + `<circle cx='50' cy='7' r='3.5' fill='#fff'/>`
      + `<circle cx='50' cy='58' r='25' fill='#fff'/>`
      + `<circle cx='41' cy='55' r='3.6' fill='#2b2b33'/><circle cx='59' cy='55' r='3.6' fill='#2b2b33'/>`
      + `<path d='M43 66 Q50 72 57 66' stroke='#2b2b33' stroke-width='2.6' fill='none' stroke-linecap='round'/>`
      + `<circle cx='36' cy='65' r='4' fill='#ff8fa3' fill-opacity='.6'/><circle cx='64' cy='65' r='4' fill='#ff8fa3' fill-opacity='.6'/>`
      + `<text x='50' y='104' font-size='15' text-anchor='middle' font-weight='700' fill='#222' font-family='sans-serif'>${label}</text>`
      + `<text x='50' y='123' font-size='9.5' text-anchor='middle' fill='#333' font-family='sans-serif'>${kind}</text></svg>`;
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
        name: opts.name || `${title} ${kind} ${label}`,
        title, character: opts.character ?? chara, kind, sales: opts.sales || '通常',
        maker: 'サンプル商事', price: prices[kind], release: '2026-11-20',
        ...KINDS[kind],
        image: sampleImage(short[kind] || kind, color, label),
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

    const pg = makePlanogram({ name: 'サンプル：キャラクターグッズ壁面', store: '本店 2F', bays: 2, hooks: 3, shelves: 2 });
    pg.bays.forEach((b) => {
      [250, 250, 330, 320, 550].forEach((h, i) => { b.shelves[i].height = h; });
    });
    pg.bays[0].name = 'ほしぞらパレット';
    pg.bays[1].name = 'もりのもふもふ';
    const place = (bi, si, list) => {
      pg.bays[bi].shelves[si].items = list.map(([k, f, s = 1]) => makeItem(by[k], f, s));
    };
    place(0, 0, [['アクリルキーホルダー:ルナ', 2], ['アクリルキーホルダー:ソラ', 2], ['アクリルキーホルダー:ヒナタ', 2],
      ['ステッカー:ルナ', 2], ['ステッカー:ソラ', 2], ['ステッカー:ヒナタ', 2]]);
    place(0, 1, [['アクリルスタンド:ルナ', 3], ['アクリルスタンド:ソラ', 3], ['アクリルスタンド:ヒナタ', 3]]);
    place(0, 2, [['缶バッジ:全6種', 6], ['クリアファイル:集合', 2]]);
    place(0, 3, [['トレーディングBOX:10個入', 4, 2]]);
    place(0, 4, [['ぬいぐるみ:ルナ', 3, 2], ['ぬいぐるみ:ソラ', 3, 2]]);
    place(1, 0, [['アクリルキーホルダー:くまお', 3], ['アクリルキーホルダー:うさこ', 3]]);
    place(1, 1, [['ラバーストラップ:くまお', 3], ['ラバーストラップ:うさこ', 3]]);
    place(1, 2, [['マスコット:くまお', 4], ['マスコット:うさこ', 4]]);
    place(1, 3, [['ミニタオル:くまお', 2], ['ミニタオル:うさこ', 2]]);
    place(1, 4, [['ぬいぐるみ:くまお', 3, 2], ['ぬいぐるみ:うさこ', 3, 2]]);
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
    makeShelf, makeBay, makePlanogram, makeItem, normalizeProduct, normalizePlanogram, sampleData,
    KINDS, SALES, LocalBackend, LOCAL_KEY,
  };
})();
