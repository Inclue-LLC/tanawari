'use strict';

/**
 * 商品画像
 * - アップロード時に長辺 MAX_SIDE px へ縮小し WebP（未対応なら JPEG）に変換
 * - ローカルモード：IndexedDB に保存し、参照は "idb:<id>"
 * - クラウドモード：Cloud Storage に保存し、参照はダウンロード URL
 * - "data:" と "http(s):" の参照はそのまま表示に使う
 */
const Images = (() => {
  const MAX_SIDE = 640;
  const DB_NAME = 'tanawari-images';
  const STORE = 'images';
  const cache = new Map(); // "idb:<id>" -> objectURL
  let uploader = null; // クラウドモードで設定：async (blob) => url
  const listeners = [];

  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const r = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(r?.result);
      t.onerror = () => reject(t.error);
    });
  }

  async function resize(file) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const toBlob = (type, q) => new Promise((res) => canvas.toBlob(res, type, q));
    let blob = await toBlob('image/webp', 0.86);
    if (!blob || blob.type !== 'image/webp') {
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      blob = await toBlob('image/jpeg', 0.88);
    }
    return { blob, width: w, height: h, aspect: h / w };
  }

  /** ファイルを縮小して保存し、{ ref, aspect } を返す */
  async function put(file) {
    if (file.type && !/^image\//.test(file.type)) throw new Error('画像ファイルではありません');
    const { blob, aspect } = await resize(file);
    if (uploader) return { ref: await uploader(blob), aspect };
    const id = `${Date.now().toString(36)}-${U.uid()}`;
    await tx('readwrite', (s) => s.put(blob, id));
    cache.set('idb:' + id, URL.createObjectURL(blob));
    return { ref: 'idb:' + id, aspect };
  }

  /** 表示用 URL（未読み込みの idb 参照は空文字を返し、読み込み後に再描画を通知） */
  function url(ref) {
    if (!ref) return '';
    if (ref.startsWith('idb:')) {
      if (cache.has(ref)) return cache.get(ref);
      load(ref);
      return '';
    }
    return /^(https?:|data:image\/|blob:)/.test(ref) ? ref : '';
  }

  const loading = new Set();
  async function load(ref) {
    if (loading.has(ref)) return;
    loading.add(ref);
    try {
      const blob = await tx('readonly', (s) => s.get(ref.slice(4)));
      cache.set(ref, blob ? URL.createObjectURL(blob) : '');
      listeners.forEach((fn) => fn());
    } catch (e) {
      console.warn('画像の読み込みに失敗', ref, e);
    } finally {
      loading.delete(ref);
    }
  }

  async function preload(refs) {
    await Promise.all([...new Set(refs)].filter((r) => r && r.startsWith('idb:') && !cache.has(r)).map(load));
  }

  /** 書き出し用：idb 参照を data URL に変換（それ以外はそのまま） */
  async function toPortable(ref) {
    if (!ref || !ref.startsWith('idb:')) return ref || '';
    const blob = await tx('readonly', (s) => s.get(ref.slice(4)));
    if (!blob) return '';
    return new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve('');
      fr.readAsDataURL(blob);
    });
  }

  /** 読み込み用：data URL のラスター画像は保存先に取り込み直す（SVG と URL はそのまま） */
  async function fromPortable(ref) {
    if (!ref || !/^data:image\/(png|jpe?g|webp|gif)/.test(ref)) return ref || '';
    try {
      const blob = await (await fetch(ref)).blob();
      return (await put(blob)).ref;
    } catch {
      return '';
    }
  }

  /** ローカルモード：どの商品からも参照されていない画像を削除 */
  async function cleanup(usedRefs) {
    try {
      const used = new Set([...usedRefs].filter((r) => r && r.startsWith('idb:')).map((r) => r.slice(4)));
      const keys = await tx('readonly', (s) => s.getAllKeys());
      // 他のタブで登録中の画像を消さないよう、1 日以上前に保存されたものだけを対象にする
      const old = (k) => Date.now() - parseInt(String(k).split('-')[0], 36) > 86400000;
      const unused = (keys || []).filter((k) => !used.has(k) && old(k));
      if (unused.length) await tx('readwrite', (s) => { unused.forEach((k) => s.delete(k)); });
      return unused.length;
    } catch {
      return 0;
    }
  }

  return {
    put, url, preload, toPortable, fromPortable, cleanup,
    setUploader: (fn) => { uploader = fn; },
    onLoad: (fn) => listeners.push(fn),
  };
})();
