'use strict';
// ローカルモード（Firebase 未設定）の動作確認： node tests/local.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT, chromium, check, finish, newPage, fixture } = require('./helpers');

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const page = await newPage(browser, errors, 'local');
  await page.goto('file://' + path.join(ROOT, 'index.html'));
  await page.waitForSelector('.item');
  console.log('ローカルモード');

  check('サンプルの画像が棚に表示される', (await page.locator('.item.has-image').count()) > 10);
  check('サンプルに警告がない', (await page.textContent('#statusbar')).includes('問題なし'));

  const hookRow = page.locator('.bay').nth(1).locator('.shelf').nth(1);
  const before = await hookRow.locator('.item').count();
  await page.locator('.product').first().dragTo(hookRow);
  await page.waitForTimeout(150);
  check('商品をフック段にドラッグで配置', (await hookRow.locator('.item').count()) === before + 1);
  check('配置した商品がフック扱い', (await page.textContent('#inspector h3')).includes('フック'));

  await page.keyboard.press('+');
  await page.waitForTimeout(100);
  check('+ キーでフェイスが増える', (await page.inputValue('input[data-field="item.facings"]')) === '2');
  await page.keyboard.press('Delete');
  await page.waitForTimeout(100);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(100);
  check('Delete と元に戻す', (await hookRow.locator('.item').count()) === before + 1);

  await page.click('[data-action=product-new]');
  await page.fill('#product-form [name=name]', 'テスト アクスタ');
  await page.fill('#product-form [name=kind]', 'アクリルスタンド');
  await page.locator('#product-form [name=kind]').dispatchEvent('change');
  check('商品種別で標準サイズが入る', (await page.inputValue('#product-form [name=width]')) === '90');
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#image-drop')]);
  await fc.setFiles(fixture('2000000000015.png'));
  await page.waitForSelector('#image-preview:not([hidden])');
  check('画像を IndexedDB に保存', (await page.inputValue('#product-form [name=image]')).startsWith('idb:'));
  await page.click('#product-form button.primary');
  await page.waitForTimeout(200);
  check('商品が追加される', (await page.textContent('#product-count')).startsWith('26'));

  const [fc2] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action=images-bulk]')]);
  await fc2.setFiles([fixture('2000000000015.png'), fixture('nomatch.png')]);
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('登録しました'));
  check('画像一括登録（JAN 一致 1 件・不一致 1 件）', (await page.textContent('#toast')).includes('1 件登録'));

  await page.click('.menu summary');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action=export-json]')]);
  const file = path.join(os.tmpdir(), `tanawari-export-${Date.now()}.json`);
  fs.copyFileSync(await dl.path(), file);
  check('棚割の書き出しに画像が埋め込まれる', fs.readFileSync(file, 'utf8').includes('data:image/webp'));
  await page.click('.menu summary');
  const [fc3] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action=import-json]')]);
  await fc3.setFiles(file);
  await page.waitForFunction(() => document.querySelectorAll('#pg-select option').length === 2);
  check('棚割の読み込み', true);

  await page.waitForTimeout(400);
  await page.reload();
  await page.waitForSelector('.item');
  await page.waitForTimeout(400);
  check('再読み込み後もデータと画像が残る', (await page.textContent('#product-count')).startsWith('26') && (await page.locator('.item.has-image').count()) > 10);

  await page.click('[data-action=view-table]');
  await page.waitForTimeout(150);
  check('棚割表に作品・キャラ別構成', (await page.locator('#table-view td.share').count()) > 0);

  check('JS エラーなし', errors.length === 0, errors.join(' / '));
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
