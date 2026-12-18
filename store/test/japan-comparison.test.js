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

const destinations = { NL:'netherlands', FR:'france', DE:'germany', ES:'spain', PT:'portugal', IT:'italy', US:'usa',
  GB:'uk', AE:'uae', ID:'indonesia', TR:'turkey', KR:'south-korea', TH:'thailand' };
for (const lang of LANGS) {
  test('Each demo destination opens its own price comparison in '+lang, () => {
    assert.ok(homePage(lang,demo).includes('/services/esim?from=shop-home'));
    for (const [cc,slug] of Object.entries(destinations)) {
      const html = countryPage(lang,cc,demo);
      assert.equal(html.split('/esim/').length,2);
      assert.ok(html.includes('/services'+(lang==='en'?'':'/'+lang)+'/esim/'+slug+'?from=shop-country"'));
      assert.ok(html.includes(STRINGS[lang].japanNote));
      assert.ok(!html.includes('{country}'));
    }
    assert.ok(!countryPage(lang,'BR',demo).includes('/services/esim'));
    for (const other of [{...demo, origin:'https://example.org'}, {...demo, store:{...demo.store, sample:true}},
      {...demo, store:{...demo.store, demo:false}}]) {
      assert.ok(!countryPage(lang,'DE',other).includes('/services/esim'));
      assert.ok(!homePage(lang,other).includes('/services/esim'));
    }
  });
}
