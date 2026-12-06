/**
 * 棚割作成ツールの設定
 *
 * firebase が null のままなら「ローカルモード」：データは使っているブラウザに保存されます。
 * Firebase で社内公開するときは、Firebase コンソール →（歯車）プロジェクトの設定 → マイアプリ の
 * 「SDK の設定と構成」に表示される値を firebase に貼り付けてください。手順は docs/firebase-setup.md。
 * （この値は公開されても問題のない識別子です。アクセス制限は firestore.rules / storage.rules で行います）
 */
window.TANAWARI_CONFIG = {
  firebase: null,
  // firebase: {
  //   apiKey: 'AIza...',
  //   authDomain: 'your-project.firebaseapp.com',
  //   projectId: 'your-project',
  //   storageBucket: 'your-project.firebasestorage.app',
  //   messagingSenderId: '000000000000',
  //   appId: '1:000000000000:web:0000000000000000',
  // },

  // ログインを許可するメールアドレスのドメイン（firestore.rules / storage.rules と必ず揃える）
  allowedDomains: ['inclue-llc.jp'],

  // 読み込む Firebase JS SDK のバージョン
  firebaseSdkVersion: '13.4.0',
};
