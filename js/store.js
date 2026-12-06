'use strict';

/**
 * データ保持・保存・元に戻す／やり直し
 *
 * state = {
 *   version: 1,
 *   products: [{ id, jan, name, maker, category, width, height, depth, price, color, image }],
 *   planograms: [{ id, name, store, note, updatedAt,
 *     bays: [{ id, name, width, height, depth, base,
 *       shelves: [{ id, height, items: [{ id, productId, facings, stack }] }] }] }],
 *   currentId,
 * }
 * 寸法の単位はすべて mm。shelves[0] が最上段。
 */
const Store = (() => {
  const KEY = 'tanawari.v1';
  const MAX_HISTORY = 100;
  let state = null;
  let undoStack = [];
  let redoStack = [];
  const listeners = [];

  // ---------- ファクトリ ----------
  const makeShelf = (height = 340) => ({ id: U.uid(), height, items: [] });

  function makeBay({ name = '', width = 900, height = 1800, depth = 450, base = 100, shelves = 5 } = {}) {
    const count = Math.max(1, shelves);
    const h = Math.floor((height - base) / count);
    return {
      id: U.uid(), name, width, height, depth, base,
      shelves: Array.from({ length: count }, () => makeShelf(h)),
    };
  }

  function makePlanogram({ name = '新しい棚割', store = '', bays = 3, ...bayOpts } = {}) {
    return {
      id: U.uid(), name, store, note: '', updatedAt: Date.now(),
      bays: Array.from({ length: Math.max(1, bays) }, () => makeBay(bayOpts)),
    };
  }

  const makeItem = (productId, facings = 1, stack = 1) => ({ id: U.uid(), productId, facings, stack });

  function normalizeProduct(p = {}) {
    const category = String(p.category ?? '').trim();
    const pos = (v, d) => { const n = U.num(v, d); return n > 0 ? n : d; };
    return {
      id: p.id || U.uid(),
      jan: String(p.jan ?? '').trim(),
      name: String(p.name ?? '').trim() || '(名称未設定)',
      maker: String(p.maker ?? '').trim(),
      category,
      width: pos(p.width, 60),
      height: pos(p.height, 100),
      depth: pos(p.depth, 60),
      price: Math.max(0, U.num(p.price, 0)),
      color: U.isColor(p.color) ? String(p.color).trim() : U.colorFor(category),
      image: String(p.image ?? '').trim(),
    };
  }

  // ---------- サンプルデータ ----------
  function defaultState() {
    const raw = [
      ['2000000000011', '緑茶 525ml', 'サンプル飲料', 'お茶', 66, 210, 66, 128],
      ['2000000000028', 'ほうじ茶 525ml', 'サンプル飲料', 'お茶', 66, 210, 66, 128],
      ['2000000000035', '緑茶 2L', 'サンプル飲料', 'お茶', 105, 310, 105, 238],
      ['2000000000042', '天然水 550ml', 'みずの里', '水', 66, 205, 66, 98],
      ['2000000000059', '天然水 2L', 'みずの里', '水', 105, 305, 105, 148],
      ['2000000000066', 'レモン炭酸水 500ml', 'みずの里', '炭酸', 66, 205, 66, 118],
      ['2000000000073', 'コーラ 500ml', 'ソーダ工房', '炭酸', 66, 205, 66, 158],
      ['2000000000080', 'スポーツドリンク 500ml', 'ソーダ工房', 'スポーツ', 66, 205, 66, 148],
      ['2000000000097', 'ブラック缶コーヒー 185g', '珈琲商会', 'コーヒー', 53, 105, 53, 118],
      ['2000000000103', 'カフェラテ 400ml', '珈琲商会', 'コーヒー', 66, 165, 66, 158],
      ['2000000000110', 'エナジードリンク 250ml', 'ソーダ工房', '炭酸', 53, 135, 53, 218],
      ['2000000000127', '野菜ジュース 200ml', '果樹園ファーム', 'ジュース', 40, 120, 52, 98],
      ['2000000000134', 'オレンジ 1L', '果樹園ファーム', 'ジュース', 70, 195, 70, 248],
    ];
    const products = raw.map(([jan, name, maker, category, width, height, depth, price]) =>
      normalizeProduct({ jan, name, maker, category, width, height, depth, price }));
    const byJan = Object.fromEntries(products.map((p) => [p.jan, p.id]));
    const pg = makePlanogram({ name: 'サンプル：飲料売場', store: '本店', bays: 2 });
    const place = (bi, si, list) => {
      pg.bays[bi].shelves[si].items = list.map(([jan, f, s = 1]) => makeItem(byJan[jan], f, s));
    };
    place(0, 0, [['2000000000097', 6, 2], ['2000000000110', 6, 2], ['2000000000127', 4, 2]]);
    place(0, 1, [['2000000000103', 6], ['2000000000080', 4], ['2000000000066', 3]]);
    place(0, 2, [['2000000000011', 6], ['2000000000028', 4], ['2000000000042', 3]]);
    place(0, 3, [['2000000000073', 5], ['2000000000080', 4], ['2000000000042', 4]]);
    place(0, 4, [['2000000000035', 4], ['2000000000059', 4]]);
    place(1, 0, [['2000000000097', 8, 2], ['2000000000110', 8, 2]]);
    place(1, 2, [['2000000000011', 7], ['2000000000073', 6]]);
    place(1, 4, [['2000000000134', 6], ['2000000000035', 3]]);
    return { version: 1, products, planograms: [pg], currentId: pg.id };
  }

  // ---------- 永続化 ----------
  function ensure() {
    if (!state.planograms.length) state.planograms.push(makePlanogram());
    if (!state.planograms.some((p) => p.id === state.currentId)) state.currentId = state.planograms[0].id;
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && Array.isArray(s.products) && Array.isArray(s.planograms)) {
          state = s;
          ensure();
          return;
        }
      }
    } catch (e) {
      console.warn('保存データの読み込みに失敗しました', e);
    }
    state = defaultState();
    ensure();
  }

  let saveTimer = null;
  let saveFailed = false;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(KEY, JSON.stringify(state));
      } catch (e) {
        if (!saveFailed) alert('ブラウザへの保存に失敗しました（容量不足またはブラウザの設定による可能性があります）。JSON に書き出して保管してください。');
        saveFailed = true;
      }
    }, 150);
  }

  const emit = () => listeners.forEach((fn) => fn());

  /** 状態を変更する唯一の入口。変更があれば履歴に積む。 */
  function commit(fn) {
    const before = JSON.stringify(state);
    const result = fn(state);
    const changed = JSON.stringify(state) !== before;
    if (!changed) return result;
    undoStack.push(before);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack = [];
    const pg = current();
    if (pg) pg.updatedAt = Date.now();
    ensure();
    save();
    emit();
    return result;
  }

  function restore(from, to) {
    if (!from.length) return;
    const keepCurrent = state.currentId;
    to.push(JSON.stringify(state));
    state = JSON.parse(from.pop());
    if (state.planograms.some((p) => p.id === keepCurrent)) state.currentId = keepCurrent;
    ensure();
    save();
    emit();
  }

  /** 表示中の棚割の切替は履歴に残さない */
  function setCurrent(id) {
    if (state.currentId === id) return;
    state.currentId = id;
    ensure();
    save();
    emit();
  }

  function replaceAll(next) {
    undoStack.push(JSON.stringify(state));
    redoStack = [];
    state = next;
    ensure();
    save();
    emit();
  }

  const current = () => state.planograms.find((p) => p.id === state.currentId);

  return {
    get state() { return state; },
    load, commit, setCurrent, replaceAll, current,
    undo: () => restore(undoStack, redoStack),
    redo: () => restore(redoStack, undoStack),
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    subscribe: (fn) => listeners.push(fn),
    makeShelf, makeBay, makePlanogram, makeItem, normalizeProduct, defaultState,
    KEY,
  };
})();
