# Firebase で社内公開する手順

この手順で、社内の Google アカウント（`@inclue-llc.jp`）でログインした人だけが使える棚割ツールを公開します。
作業時間の目安は 30〜60 分です。Firebase プロジェクトのオーナー権限を持つ Google アカウントで作業してください。

## 構成

| 役割 | 使うサービス |
| --- | --- |
| 画面の配信（https の URL） | Firebase Hosting |
| ログイン | Firebase Authentication（Google ログイン） |
| 商品マスタ・棚割の保存とリアルタイム共有 | Cloud Firestore |
| 商品画像の保存 | Cloud Storage for Firebase |

画面（HTML など）はインターネットから見えますが、ログイン画面しか表示されません。
データと画像は `firestore.rules` と `storage.rules` によって、**メール確認済みで許可ドメインの Google アカウント**以外は読み書きできません。

## 費用

- Cloud Storage を使うには **Blaze プラン（従量課金）** が必要です。クレジットカードの登録が必要になります。
- Blaze プランにも無料の利用枠があり、社内の数十人で使う規模なら、費用はほぼかからない見込みです。
- 念のため、Google Cloud コンソールの「お支払い → 予算とアラート」で予算アラート（例：月 1,000 円）を設定してください。

## 1. Firebase プロジェクトを作る

1. https://console.firebase.google.com/ を開き、「プロジェクトを作成」をクリックします。
2. プロジェクト名（例：`tanawari`）を入力します。Google アナリティクスは不要なのでオフにします。
3. 作成後、左下の「アップグレード」から Blaze プランに切り替えます。

## 2. ログイン（Authentication）を有効にする

1. 左メニュー「構築 → Authentication」→「始める」。
2. 「ログイン方法」タブ →「Google」→「有効にする」→ サポートメールを選んで保存します。
3. 「設定」タブ →「承認済みドメイン」に `<プロジェクト ID>.web.app` と `<プロジェクト ID>.firebaseapp.com` があることを確認します（独自ドメインで公開する場合はここに追加します）。

## 3. データベース（Firestore）を作る

1. 左メニュー「構築 → Firestore Database」→「データベースの作成」。
2. ロケーションは `asia-northeast1（東京）` を選びます（後から変更できません）。
3. 「本番環境モード」で作成します（アクセス制限は手順 6 でアップロードするルールで設定されます）。

## 4. 画像の保存先（Storage）を作る

1. 左メニュー「構築 → Storage」→「始める」。
2. ロケーションは Firestore と同じ地域を選び、「本番環境モード」で作成します。
3. **「画像で保存」で商品画像を描けるように CORS を設定します**（設定しないと、保存した PNG では商品が色の枠で表示されます）。
   Firebase コンソール右上の「>_」（Cloud Shell）を開き、次を実行します（`<バケット名>` は Storage 画面上部の `gs://〜` の部分）。

   ```bash
   echo '[{"origin":["https://<プロジェクトID>.web.app","https://<プロジェクトID>.firebaseapp.com"],"method":["GET"],"maxAgeSeconds":3600}]' > cors.json
   ```

   ```bash
   gcloud storage buckets update gs://<バケット名> --cors-file=cors.json
   ```

   リポジトリの `cors.json` は全オリジン許可のひな形です（画像の URL を知っている人しか読めない点は変わりません）。上のように公開先の URL に絞るのがおすすめです。

## 5. 接続情報を `js/config.js` に書く

1. Firebase コンソールの歯車アイコン →「プロジェクトの設定」→「マイアプリ」→ ウェブアイコン（`</>`）をクリックします。
2. アプリのニックネーム（例：`tanawari-web`）を入力して登録します。Firebase Hosting のチェックは不要です。
3. 表示された `firebaseConfig` の値を、`js/config.js` の `firebase:` に貼り付けます。

```js
window.TANAWARI_CONFIG = {
  firebase: {
    apiKey: 'AIza....',
    authDomain: 'tanawari-xxxxx.firebaseapp.com',
    projectId: 'tanawari-xxxxx',
    storageBucket: 'tanawari-xxxxx.firebasestorage.app',
    messagingSenderId: '...',
    appId: '...',
  },
  allowedDomains: ['inclue-llc.jp'],
  firebaseSdkVersion: '13.4.0',
};
```

この値はアプリを識別するためのもので、公開されても問題ありません（アクセス制限はルールで行っています）。

`inclue-tanawari` の値は設定済みです。`index.html` をファイルとして直接開いたときは、この設定があってもローカルモードで動きます（Firebase に接続するのは公開した URL で開いたときです）。

## 6. 公開する

作業する PC に Node.js（LTS 版）をインストールし、このフォルダで次を順に実行します。

```bash
npm install
```

```bash
npx firebase login
```

（公開先のプロジェクト `inclue-tanawari` は `.firebaserc` に設定済みです。別のプロジェクトに公開するときは `npx firebase use --add` で選び直します）

```bash
npm run deploy
```

画面（Hosting）、Firestore のルール、Storage のルールがまとめて公開されます。
完了すると `https://<プロジェクト ID>.web.app` が表示されます。この URL を社内に案内してください。

更新したときも `npm run deploy` を実行するだけです。

## 7. 動作を確認する

1. 公開 URL を開き、社内アカウントでログインします。データが空なので「サンプルデータを追加」で試せます。
2. 別の人（または別のブラウザ）でログインし、同じ棚割が見えること、片方の変更がもう片方にすぐ反映されることを確認します。
3. 社外の Google アカウント（個人の Gmail など）でログインすると「利用できません」と表示されることを確認します。

## 8. ローカルモードのデータを移す

1. これまで使っていたブラウザでローカル版を開き、「ファイル → 全データをバックアップ」で JSON を保存します。
2. 公開版にログインし、「ファイル → バックアップから復元」でその JSON を選びます。画像も Cloud Storage にアップロードされます。

※ 復元は共有データ全体を置き換えます。運用開始後に行う場合は注意してください。

## 運用メモ

- **利用者の管理**：Google Workspace のアカウントを停止すると、その人はログインできなくなります（ログイン中の画面は最長 1 時間ほど使える場合があります）。個別の招待や登録作業は不要です。
- **許可ドメインの変更**：`js/config.js` の `allowedDomains`、`firestore.rules`、`storage.rules` の 3 か所を揃えて変更し、`npm run deploy` します。
- **バックアップ**：定期的に「全データをバックアップ」で JSON を保存してください。Firestore のバックアップ機能（スケジュールバックアップ）も利用できます。
- **画像の URL**：画像のダウンロード URL は推測できない長いトークン付きです。URL 自体を社外に渡すと、その画像は見られる点に注意してください。
- **同時編集**：同じ棚割を同時に編集した場合は、後から保存した内容が残ります。担当を分けるか、「複製」で作業用の棚割を作ってください。
- **社内ネットワーク以外からのアクセスを禁止したい場合**：Firebase Hosting では IP 制限ができません。必要な場合は Cloud Run ＋ Identity-Aware Proxy などの構成をご検討ください。
