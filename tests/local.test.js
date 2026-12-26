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

  check('サンプルの画像がパネルに表示される', (await page.locator('.item.has-image').count()) > 10);
  check('商品名が画像の下に表示される', (await page.locator('.item-name').count()) === (await page.locator('.item').count()));
  // 同じ商品を右隣にもう 1 つ置くと、名前はまとめて 1 つ（2 つの中央）
  const same = await page.evaluate(async () => {
    const part = Store.current().panels[0].parts.find((x) => x.items.length && x.type === 'shelf');
    const first = part.items[0];
    const w = Store.products.find((p) => p.id === first.productId).width * first.facings;
    Store.commit((st) => {
      const pt = st.planograms.find((g) => g.id === Store.current().id).panels[0].parts.find((x) => x.id === part.id);
      pt.items.splice(1, 0, { ...structuredClone(first), id: 'dup-test', x: first.x + w });
    });
    await new Promise((r) => setTimeout(r, 200));
    const lead = document.querySelector(`.item-name[data-item="${first.id}"]`);
    const a = document.querySelector(`.item[data-item="${first.id}"]`).getBoundingClientRect();
    const b = document.querySelector('.item[data-item="dup-test"]').getBoundingClientRect();
    const n = lead.getBoundingClientRect();
    return { dupName: !!document.querySelector('.item-name[data-item="dup-test"]'), center: Math.abs((n.left + n.right) / 2 - (a.left + b.right) / 2) };
  });
  check('同じ商品が横に並ぶと商品名は中央に 1 つだけ', !same.dupName && same.center < 2, JSON.stringify(same));
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(200);
  const nv = await page.evaluate(() => { const e = document.querySelector('.item-name .v'); return e && { n: e.previousElementSibling.textContent, v: e.textContent, block: getComputedStyle(e).display }; });
  check('種類は商品名の下に改行して表示', !!nv && nv.v && nv.block === 'block' && !nv.n.includes(nv.v), JSON.stringify(nv));
  check('サンプルに警告がない', (await page.textContent('#inspector')).includes('問題なし'));
  check('縦横比が寸法どおりのサンプル画像には枠が出ない', (await page.locator('.item.framed').count()) === 0);

  await page.locator('.panel').first().locator('.item').first().click();
  await page.waitForTimeout(100);
  const f0 = await page.inputValue('input[data-field="item.facings"]');
  await page.keyboard.press('+');
  await page.waitForTimeout(150);
  check('右隣の商品の場所に届くときはフェイスを増やせない',
    (await page.inputValue('input[data-field="item.facings"]')) === f0 && (await page.textContent('#toast')).includes('増やせません'));
  await page.keyboard.press('Escape');

  const scale = Number(await page.inputValue('#zoom'));
  const body = page.locator('.panel-body').first();
  await page.waitForTimeout(200);
  await body.waitFor();
  const box = await body.boundingBox();
  const at = (mm) => ({ x: box.width / 2, y: (1500 - mm) * scale }); // パネル 1（高さ 1500）の床から mm の位置
  const parts = () => page.locator('.panel').first().locator('.part').count();

  // 左のパーツをパネルにドラッグ
  const n0 = await parts();
  await page.locator('[data-new-part=shelf]').dragTo(body, { targetPosition: at(800) });
  await page.waitForTimeout(150);
  check('棚板をドラッグでパネルに取り付け', (await parts()) === n0 + 1);
  check('取り付けた棚板が選択される', (await page.textContent('#inspector h3')).includes('棚板'));
  const y1 = Number(await page.inputValue('input[data-field="part.y"]'));
  check('高さは 25mm 単位', y1 % 25 === 0 && Math.abs(y1 - 800) <= 50, `${y1}mm`);
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(100);
  check('↑ キーで 25mm 上へ', Number(await page.inputValue('input[data-field="part.y"]')) === y1 + 25);
  const partId = await page.locator('.part.selected').getAttribute('data-part');
  await page.locator(`.part[data-part="${partId}"]`).dragTo(body, { targetPosition: at(750) });
  await page.waitForTimeout(150);
  const y2 = Number(await page.inputValue('input[data-field="part.y"]'));
  check('棚板をドラッグで上下に移動', Math.abs(y2 - 750) <= 50 && y2 !== y1 + 25, `${y2}mm`);

  // 商品を付けたばかりの棚板へ
  await page.locator('.product').first().dragTo(body, { targetPosition: at(y2 + 40) });
  await page.waitForTimeout(150);
  check('商品を棚板にドラッグで配置', (await page.textContent('#inspector h3')).includes(`棚板（${y2}mm）`));
  const x1 = Number(await page.inputValue('input[data-field="item.x"]'));
  check('ドロップした位置に置かれる（左に詰めない）', x1 > 300 && x1 < 500, `左から ${x1}mm`);
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(100);
  check('← キーで 10mm 左へ', Number(await page.inputValue('input[data-field="item.x"]')) === x1 - 10);
  check('サンプルの商品は間を空けて並ぶ', await page.evaluate(() => {
    const items = [...document.querySelectorAll('.panel')[1].querySelectorAll('.item')].map((e) => e.getBoundingClientRect());
    return items.some((r, i) => i && Math.abs(r.top - items[i - 1].top) < 2 && r.left - items[i - 1].right > 3);
  }));
  await page.keyboard.press('+');
  await page.waitForTimeout(100);
  check('+ キーでフェイスが増える', (await page.inputValue('input[data-field="item.facings"]')) === '2');
  const items = await page.locator('.item').count();
  await page.keyboard.press('Delete');
  await page.waitForTimeout(100);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(100);
  check('Delete と元に戻す', (await page.locator('.item').count()) === items);

  // フックバーをクリックで追加 → パーツ一覧に戻して外す
  await page.click('.panel-head >> nth=1');
  await page.click('[data-new-part=hook]');
  await page.waitForTimeout(150);
  check('クリックで選択中のパネルにフックバーを追加', (await page.textContent('#inspector h3')).includes('フックバー') && (await page.textContent('#inspector h3')).includes('パネル2'));
  const hookId = await page.locator('.part.selected').getAttribute('data-part');
  await page.locator(`.part[data-part="${hookId}"]`).dragTo(page.locator('#parts-palette'));
  await page.waitForTimeout(150);
  check('パーツ一覧へドラッグで外す', (await page.locator(`.part[data-part="${hookId}"]`).count()) === 0);

  // パネルのサイズ変更
  await page.click('.panel-head >> nth=0');
  await page.fill('input[data-field="panel.width"]', '1200');
  await page.press('input[data-field="panel.width"]', 'Enter');
  await page.waitForTimeout(150);
  check('パネルの幅を変更', (await page.textContent('.panel-head >> nth=0')).includes('W1,200'));

  // ヘッダーで棚割名を変更
  await page.fill('#pg-name', '春の新作 展開');
  await page.press('#pg-name', 'Enter');
  await page.waitForTimeout(150);
  check('ヘッダーで棚割名を変更', (await page.textContent('#pg-list')).includes('春の新作 展開'));

  // 画像で保存（パネルごと）
  const pngs = [];
  page.on('download', (d) => pngs.push(d));
  await page.click('[data-action=export-images]');
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('保存しました'));
  await page.waitForTimeout(300);
  const head = pngs.length ? fs.readFileSync(await pngs[0].path()).subarray(0, 4).toString('hex') : '';
  check('全パネルを 1 台ずつ PNG で保存', pngs.length === 2 && head === '89504e47', `${pngs.length} 件`);
  page.removeAllListeners('download');

  // 以前の形式（ゴンドラ・段）の変換
  const migrated = await page.evaluate(() => Store.normalizePlanogram({
    name: 'old', bays: [{ width: 900, height: 1800, depth: 450, base: 100, shelves: [
      { type: 'hook', height: 300, hookLength: 150, items: [] }, { type: 'shelf', height: 400, items: [] }] }],
  }));
  check('以前の形式のデータをパネルに変換', migrated.panels[0].parts.map((x) => `${x.type}:${x.y}`).join(',') === 'hook:800,shelf:125');

  await page.click('[data-action=product-new]');
  await page.fill('#product-form [name=name]', 'テスト アクスタ');
  const fields = await page.$$eval('#product-form .form-grid input:not([type=hidden])', (l) => l.map((x) => x.name).join(','));
  check('商品の入力項目は 7 つ（種類を含む）', fields === 'name,variant,character,jan,price,width,height', fields);
  await page.fill('#product-form [name=width]', '90');
  await page.fill('#product-form [name=height]', '150');
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#image-drop')]);
  await fc.setFiles(fixture('2000000000015.png'));
  await page.waitForSelector('#image-preview:not([hidden])');
  check('画像を IndexedDB に保存', (await page.inputValue('#product-form [name=image]')).startsWith('idb:'));
  await page.click('#product-form button.primary');
  await page.waitForTimeout(200);
  check('商品が追加される', (await page.textContent('#product-count')).startsWith('26'));
  // 画像 300×450（2:3）と寸法 90×150（3:5）は縦横比が違う → 寸法の枠を表示
  const body1 = page.locator('.panel-body').first();
  const b1 = await body1.boundingBox();
  await page.locator('.product', { hasText: 'テスト アクスタ' }).dragTo(body1, { targetPosition: { x: b1.width - 40, y: (1500 - 900) * scale } });
  await page.waitForTimeout(400);
  check('画像の縦横比が寸法と違う商品は寸法の枠を表示', (await page.locator('.item.framed').count()) === 1);
  const before = await page.locator('.item').count();
  await page.locator('.product', { hasText: 'テスト アクスタ' }).dragTo(page.locator('.item.framed'));
  await page.waitForTimeout(200);
  const hit = await page.evaluate(() => {
    const els = [...document.querySelectorAll('.item.hang')]; // 同じフックバー（上端がそろう）の商品どうしで確認
    const boxes = els.map((e) => e.getBoundingClientRect());
    const out = [];
    boxes.forEach((a, i) => boxes.forEach((b, j) => {
      if (i < j && Math.abs(a.top - b.top) < 1 && !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5)) out.push(`${els[i].title.split('\n')[0]} / ${els[j].title.split('\n')[0]}`);
    }));
    return out;
  });
  check('枠の場所には他の商品を置けない（隣に付ける）', hit.length === 0 && (await page.locator('.item').count()) >= before, hit.join('; '));

  const [fc2] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action=images-bulk]')]);
  await fc2.setFiles([fixture('2000000000015.png'), fixture('nomatch.png')]);
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('登録しました'));
  check('画像一括登録（JAN 一致 1 件・不一致 1 件）', (await page.textContent('#toast')).includes('1 件登録'));

  await page.click('.file-menu summary');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action=export-json]')]);
  const file = path.join(os.tmpdir(), `tanawari-export-${Date.now()}.json`);
  fs.copyFileSync(await dl.path(), file);
  check('棚割の書き出しに画像が埋め込まれる', fs.readFileSync(file, 'utf8').includes('data:image/webp'));
  await page.click('.file-menu summary');
  const [fc3] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action=import-json]')]);
  await fc3.setFiles(file);
  await page.waitForFunction(() => document.querySelectorAll('#pg-list [data-pg-id]').length === 2);
  check('棚割の読み込み', true);

  await page.waitForTimeout(400);
  await page.reload();
  await page.waitForSelector('.item');
  await page.waitForTimeout(400);
  check('再読み込み後もデータと画像が残る', (await page.textContent('#product-count')).startsWith('26') && (await page.locator('.item.has-image').count()) > 10);

  // 両端から均等に並べる：左端の商品は 0、右端の商品はパネルの右端、間の空きは同じ
  const endsPartId = await page.evaluate(() => Store.current().panels[0].parts.find((x) => x.items.length >= 3).id);
  await page.click(`.part[data-part="${endsPartId}"]`);
  await page.click('[data-action=part-ends]');
  const ends = await page.evaluate((id) => {
    const panel = Store.current().panels[0];
    const part = panel.parts.find((x) => x.id === id);
    const w = (it) => Store.products.find((p) => p.id === it.productId).width * it.facings;
    const xs = part.items.map((it) => it.x);
    const gaps = part.items.slice(1).map((it, i) => it.x - (part.items[i].x + w(part.items[i])));
    return { first: xs[0], lastEnd: xs[xs.length - 1] + w(part.items[part.items.length - 1]), W: panel.width, spread: Math.max(...gaps) - Math.min(...gaps) };
  }, endsPartId);
  check('両端から均等に並べる', ends.first === 0 && ends.lastEnd === ends.W && ends.spread <= 2, JSON.stringify(ends));

  check('JS エラーなし', errors.length === 0, errors.join(' / '));
  await browser.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
