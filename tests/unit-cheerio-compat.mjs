import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as cheerioEsm from 'cheerio';

const require = createRequire(import.meta.url);
const cheerioCjs = require('cheerio');

for (const [name, cheerio] of [['esm', cheerioEsm], ['cjs', cheerioCjs]]) {
  const $ = cheerio.load('<ul><li class="active">one</li><li>two</li></ul>');
  assert.equal($('.active').length, 1, `${name} class selector`);
  assert.equal($('li:last-child').text(), 'two', `${name} positional selector`);
  assert.equal($('ul').is('ul'), true, `${name} is selector`);
}
console.log('PASS cheerio ESM/CJS selector compatibility');
