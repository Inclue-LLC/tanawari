/**
 * 棚割作成ツールの設定
 *
 * firebase が null のとき、または index.html をファイルとして直接開いたときは「ローカルモード」：
 * データは使っているブラウザに保存されます。
 * Firebase で社内公開するときは、Firebase コンソール →（歯車）プロジェクトの設定 → マイアプリ の
 * 「SDK の設定と構成」に表示される値を firebase に貼り付けてください。手順は docs/firebase-setup.md。
 * （この値は公開されても問題のない識別子です。アクセス制限は firestore.rules / storage.rules で行います）
 */
window.TANAWARI_CONFIG = {
  // ※ index.html をファイルとして直接開いたときは、この設定があってもローカルモードで動きます
  firebase: {
    apiKey: 'AIzaSyCT3M0gVuz4eLw4sbkJxsf35syMpJKgrmk',
    authDomain: 'inclue-tanawari.firebaseapp.com',
    projectId: 'inclue-tanawari',
    storageBucket: 'inclue-tanawari.firebasestorage.app',
    messagingSenderId: '381453031127',
    appId: '1:381453031127:web:604d86f0bbf7c6249bc292',
  },

  // ログインを許可するメールアドレスのドメイン（firestore.rules / storage.rules と必ず揃える）
  allowedDomains: ['inclue-llc.jp'],

  // 読み込む Firebase JS SDK のバージョン
  firebaseSdkVersion: '13.4.0',
};
