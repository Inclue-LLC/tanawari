'use strict';

/**
 * クラウドモード（Firebase）
 * - Authentication：Google アカウントでログイン。config.js の allowedDomains のみ利用可
 * - Firestore：products/{id}（商品 1 件）、planograms/{id}（棚割 1 件。本体は json フィールド）
 * - Cloud Storage：images/<id>.webp（商品画像）
 * 他の利用者の変更はリアルタイムで反映される。同じ棚割を同時に編集した場合は後から保存した内容が残る。
 *
 * 開発用：http://localhost で ?emulator を付けて開くと Firebase Emulator Suite に接続する。
 */
const Cloud = (() => {
  const cfg = window.TANAWARI_CONFIG || {};
  const isLocalhost = ['localhost', '127.0.0.1'].includes(location.hostname);
  const emulator = isLocalhost && new URLSearchParams(location.search).has('emulator');
  // エミュレーター接続時はデモ用の設定、ファイルとして直接開いたときはローカルモード
  const firebaseConfig = emulator ? {
    apiKey: 'demo-key', authDomain: 'demo-tanawari.firebaseapp.com', projectId: 'demo-tanawari',
    storageBucket: 'demo-tanawari.appspot.com', appId: 'demo',
  } : location.protocol === 'file:' ? null : (cfg.firebase || null);
  const domains = (cfg.allowedDomains || []).map((d) => String(d).toLowerCase());

  let A; let Au; let F; let S; // Firebase モジュール
  let auth; let db; let storage;
  const status = { pending: 0, error: null };
  const statusListeners = [];
  const notify = () => statusListeners.forEach((fn) => fn({ ...status }));

  async function init() {
    const base = `https://www.gstatic.com/firebasejs/${cfg.firebaseSdkVersion || '13.4.0'}/`;
    [A, Au, F, S] = await Promise.all(
      ['firebase-app.js', 'firebase-auth.js', 'firebase-firestore.js', 'firebase-storage.js'].map((f) => import(base + f)),
    );
    const app = A.initializeApp(firebaseConfig);
    auth = Au.getAuth(app);
    try {
      db = F.initializeFirestore(app, {
        localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }),
      });
    } catch {
      db = F.getFirestore(app);
    }
    storage = S.getStorage(app);
    if (emulator) {
      Au.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      F.connectFirestoreEmulator(db, '127.0.0.1', 8080);
      S.connectStorageEmulator(storage, '127.0.0.1', 9199);
    }
  }

  function isAllowed(user) {
    if (!user?.email || !user.emailVerified) return false;
    const domain = user.email.split('@')[1]?.toLowerCase();
    return !domains.length || domains.includes(domain);
  }

  async function signIn() {
    const provider = new Au.GoogleAuthProvider();
    const params = { prompt: 'select_account' };
    if (domains.length === 1) params.hd = domains[0];
    provider.setCustomParameters(params);
    await Au.signInWithPopup(auth, provider);
  }

  /** エミュレーター専用：ポップアップなしでテストユーザーとしてログイン */
  async function emulatorSignIn(email) {
    if (!emulator) throw new Error('emulator only');
    const token = JSON.stringify({ sub: email, email, email_verified: true });
    await Au.signInWithCredential(auth, Au.GoogleAuthProvider.credential(token));
  }

  function productDoc(id, data) {
    return JSON.stringify(Store.normalizeProduct({ ...data, id }));
  }
  function planogramDoc(id, data) {
    try {
      return JSON.stringify(Store.normalizePlanogram({ ...JSON.parse(data.json), id }));
    } catch {
      return null;
    }
  }

  /** Store に渡す保存先 */
  function backend(user) {
    const email = user.email;
    return {
      name: 'cloud',
      user: { email, name: user.displayName || email },
      load() {
        return new Promise((resolve, reject) => {
          const initial = { products: null, planograms: null };
          let settled = false;
          const tryResolve = () => {
            if (settled || !initial.products || !initial.planograms) return;
            settled = true;
            resolve({ data: initial, fresh: false });
          };
          const fail = (e) => {
            if (!settled) { settled = true; reject(e); return; }
            status.error = e;
            notify();
          };
          const listen = (coll, key, toJson) => F.onSnapshot(F.collection(db, coll), (snap) => {
            if (!settled) {
              initial[key] = snap.docs.map((d) => JSON.parse(toJson(d.id, d.data()) || 'null')).filter(Boolean);
              tryResolve();
              return;
            }
            const docs = {};
            snap.docChanges().forEach((ch) => {
              if (ch.doc.metadata.hasPendingWrites) return;
              const k = (key === 'products' ? 'p:' : 'g:') + ch.doc.id;
              docs[k] = ch.type === 'removed' ? null : toJson(ch.doc.id, ch.doc.data());
            });
            if (Object.keys(docs).length) Store.applyRemote(docs);
          }, fail);
          listen('products', 'products', productDoc);
          listen('planograms', 'planograms', planogramDoc);
        });
      },
      async write(docs) {
        const entries = Object.entries(docs);
        if (!entries.length) return;
        status.pending++;
        notify();
        try {
          for (let i = 0; i < entries.length; i += 400) {
            const batch = F.writeBatch(db);
            for (const [k, json] of entries.slice(i, i + 400)) {
              const isProduct = k.startsWith('p:');
              const ref = F.doc(db, isProduct ? 'products' : 'planograms', k.slice(2));
              if (json === null) { batch.delete(ref); continue; }
              if (isProduct) {
                const { id, ...data } = JSON.parse(json);
                batch.set(ref, { ...data, _updatedBy: email, _updatedAt: F.serverTimestamp() });
              } else {
                const g = JSON.parse(json);
                batch.set(ref, {
                  name: g.name, store: g.store, updatedAt: g.updatedAt, updatedBy: g.updatedBy,
                  json, _updatedAt: F.serverTimestamp(),
                });
              }
            }
            await batch.commit();
          }
          status.error = null;
        } catch (e) {
          console.error('クラウドへの保存に失敗しました', e);
          status.error = e;
        } finally {
          status.pending--;
          notify();
        }
      },
    };
  }

  async function uploadImage(blob) {
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    const r = S.ref(storage, `images/${U.uid()}.${ext}`);
    await S.uploadBytes(r, blob, { contentType: blob.type, cacheControl: 'public,max-age=31536000' });
    return S.getDownloadURL(r);
  }

  return {
    enabled: !!firebaseConfig,
    emulator,
    domains,
    init,
    isAllowed,
    signIn,
    emulatorSignIn,
    signOut: () => Au.signOut(auth),
    onAuth: (fn) => Au.onAuthStateChanged(auth, fn),
    backend,
    uploadImage,
    onStatus: (fn) => statusListeners.push(fn),
  };
})();
