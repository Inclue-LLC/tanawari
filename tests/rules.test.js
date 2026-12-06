'use strict';
// セキュリティルールの確認（Firebase Emulator 上で実行）： npm run test:cloud
const { check, finish } = require('./helpers');

const PROJECT = 'demo-tanawari';
const token = (email, verified = true) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: email, user_id: email, email,
    email_verified: verified, iat: now, exp: now + 3600, auth_time: now, firebase: { sign_in_provider: 'google.com' },
  })}.`;
};
const fs = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
const st = `http://127.0.0.1:9199/v0/b/${PROJECT}.appspot.com/o`;

(async () => {
  console.log('セキュリティルール');
  const cases = [
    ['社外アカウント', token('x@gmail.com'), false],
    ['ドメインを装ったアカウント', token('x@inclue-llc.jp.example.com'), false],
    ['メール未確認', token('x@inclue-llc.jp', false), false],
    ['未ログイン', null, false],
    ['社内アカウント', token('carol@inclue-llc.jp'), true],
  ];
  for (const [label, t, allowed] of cases) {
    const h = t ? { Authorization: `Bearer ${t}` } : {};
    const r = await fetch(`${fs}/products?pageSize=1`, { headers: h });
    const w = await fetch(`${fs}/products/rules-test`, {
      method: 'PATCH', headers: { ...h, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { name: { stringValue: 'x' }, width: { integerValue: 1 }, height: { integerValue: 1 } } }),
    });
    check(`${label}：Firestore ${allowed ? '読み書きできる' : '読み書きできない'}`, (r.ok && w.ok) === allowed && (allowed || (!r.ok && !w.ok)), `read ${r.status} / write ${w.status}`);
  }
  await fetch(`${fs}/products/rules-test`, { method: 'DELETE', headers: { Authorization: `Bearer ${token('carol@inclue-llc.jp')}` } });

  const upload = (email, name, type) => fetch(`${st}?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { Authorization: `Firebase ${token(email)}`, 'Content-Type': type }, body: Buffer.from([1, 2, 3]),
  });
  check('社外アカウントは画像をアップロードできない', (await upload('x@gmail.com', 'images/a.png', 'image/png')).status === 403);
  check('社内アカウントは画像をアップロードできる', (await upload('c@inclue-llc.jp', 'images/b.png', 'image/png')).ok);
  check('画像以外はアップロードできない', (await upload('c@inclue-llc.jp', 'images/c.txt', 'text/plain')).status === 403);
  check('images/ 以外には保存できない', (await upload('c@inclue-llc.jp', 'other/d.png', 'image/png')).status === 403);
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
