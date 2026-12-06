'use strict';
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const FIREBASE_SDK = path.join(ROOT, 'node_modules', 'firebase');

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${detail ? `（${detail}）` : ''}`);
  if (!ok) failures++;
}
function finish() {
  if (failures) { console.error(`\n${failures} 件失敗`); process.exit(1); }
  console.log('\nすべて成功');
}

/** ブラウザのページを開く。CDN の Firebase SDK は node_modules から返す（オフラインでも動くように） */
async function newPage(browser, errors, label = '') {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await ctx.route('https://www.gstatic.com/firebasejs/**', (route) => {
    route.fulfill({ path: path.join(FIREBASE_SDK, route.request().url().split('/').pop()), contentType: 'text/javascript' });
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(`${label} console: ${m.text()}`); });
  return page;
}

module.exports = { ROOT, chromium, check, finish, newPage, fixture: (f) => path.join(__dirname, 'fixtures', f) };
