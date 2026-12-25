'use strict';
// クラウドモードの動作確認（Firebase Emulator 上で実行）： npm run test:cloud
const { chromium, check, finish, newPage, fixture } = require('./helpers');

const URL = 'http://127.0.0.1:5000/index.html?emulator';

async function signIn(browser, email, errors) {
  const page = await newPage(browser, errors, email);
  await page.goto(URL);
  await page.waitForSelector('#btn-sign-in:not([hidden])', { timeout: 20000 });
  await page.evaluate((e) => window.__tanawari.Cloud.emulatorSignIn(e), email);
  return page;
}

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  console.log('クラウドモード（エミュレーター）');

  const outsider = await signIn(browser, 'someone@gmail.com', errors);
  await outsider.waitForSelector('#btn-sign-out-denied:not([hidden])', { timeout: 10000 });
  check('社外アカウントは利用不可', (await outsider.textContent('#auth-message')).includes('利用できません'));

  const a = await signIn(browser, 'alice@inclue-llc.jp', errors);
  await a.waitForSelector('#auth-screen[hidden]', { state: 'attached', timeout: 20000 });
  await a.waitForSelector('.empty-state, .item');
  if (await a.locator('.empty-state').count()) await a.click('.empty-state [data-action=load-sample]');
  else await a.click('[data-action=load-sample]');
  await a.waitForSelector('.item');
  await a.waitForFunction(() => document.querySelector('#statusbar').textContent.includes('保存済み'), null, { timeout: 15000 });
  check('社内アカウント A がサンプルを保存', true);

  const b = await signIn(browser, 'bob@inclue-llc.jp', errors);
  await b.waitForSelector('.item', { timeout: 20000 });
  const pgId = await a.evaluate(() => Store.current().id);
  await b.click('.pg-menu summary');
  await b.click(`#pg-list [data-pg-id="${pgId}"]`);
  await b.waitForTimeout(300);
  check('B に同じ棚割が見える', (await b.locator('.item').count()) === (await a.locator('.item').count()));

  // パネル 2 の 2 段目のフックバー（床から 1225mm）の右側の空き（左端から 720mm あたり）に商品をドラッグ
  const countIn = (page) => page.locator('.panel').nth(1).locator('.item').count();
  const n = await countIn(a);
  const scale = Number(await a.inputValue('#zoom'));
  const bodyA = a.locator('.panel-body').nth(1);
  await a.locator('.product', { hasText: 'ステッカー' }).first().dragTo(bodyA, { targetPosition: { x: (35 + 720) * scale, y: (1500 - 1180) * scale } });
  const waitB = (want) => b.waitForFunction((x) => document.querySelectorAll('.panel')[1].querySelectorAll('.item').length === x, want, { timeout: 10000 });
  await waitB(n + 1);
  check('A の変更が B にリアルタイム反映', true);
  check('B に更新者の通知', (await b.textContent('#toast')).includes('alice@inclue-llc.jp'));

  await b.click('[data-action=product-new]');
  await b.fill('#product-form [name=name]', 'クラウド画像テスト');
  await b.fill('#product-form [name=width]', '80');
  await b.fill('#product-form [name=height]', '200');
  const [fc] = await Promise.all([b.waitForEvent('filechooser'), b.click('#image-drop')]);
  await fc.setFiles(fixture('2000000000015.png'));
  await b.waitForSelector('#image-preview:not([hidden])', { timeout: 15000 });
  check('画像を Cloud Storage にアップロード', (await b.inputValue('#product-form [name=image]')).includes('/o/images%2F'));
  check('画像の縦横比で入力済みの寸法を変えない', (await b.inputValue('#product-form [name=height]')) === '200');
  await b.click('#product-form button.primary');
  const row = a.locator('.product', { hasText: 'クラウド画像テスト' });
  await row.waitFor({ timeout: 10000 });
  check('B が登録した商品と画像が A に表示', await row.locator('img').evaluate((i) => new Promise((r) => (i.complete ? r(i.naturalWidth > 0) : i.addEventListener('load', () => r(true))))));

  await a.click('#btn-undo');
  await waitB(n);
  check('A の「元に戻す」も B に反映', (await countIn(b)) === n);

  check('JS エラーなし', errors.length === 0, errors.join(' / '));
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
