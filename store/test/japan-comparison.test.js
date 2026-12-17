import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANGS, STRINGS } from '../src/i18n.js';
import { homePage, countryPage } from '../src/pages.js';

const origin = 'https://esim-shop.modelmarket.dev';
const demo = { origin, store: { name: 'Test', demo: true }, countries: [{code:'JP'}], offers: [], options: [] };
const link = 'https://modelmarket.dev/services/esim/japan?from=';
for (const lang of LANGS) {
  test('Japan comparison is exclusive to the hosted demo in ' + lang, () => {
    const jp = ctx => countryPage(lang, 'JP', ctx);
    for (const [html, tag] of [[homePage(lang, demo), 'shop-home'], [jp(demo), 'shop-jp']]) {
      assert.equal(html.split(link).length, 2);
      assert.ok(html.includes(link + tag + '"'));
      assert.ok(html.includes(STRINGS[lang].japanNote));
    }
    assert.ok(!countryPage(lang, 'DE', demo).includes(link));
    for (const other of [{...demo, origin: 'https://shop.example'}, {...demo, store: {...demo.store, sample:true}},
      {...demo, store: {...demo.store, demo:false}}]) {
      assert.ok(!homePage(lang, other).includes(link));
      assert.ok(!jp(other).includes(link));
    }
  });
}
