import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(import.meta.resolve('cheerio-select'));
const libDir = dirname(dirname(entry));
const targets = [
  { path: entry, kind: 'esm' },
  { path: join(libDir, 'index.js'), kind: 'cjs' },
];
const updates = [];

for (const target of targets) {
  const before = readFileSync(target.path, 'utf8');
  let source = before;

  if (target.kind === 'esm') {
    source = source.replace(
      'import { _compileToken as compileToken, prepareContext, } from "css-select";',
      'import { _compileUnsafe as compileToken, prepareContext, } from "css-select";',
    );
    source = source.replace('export { filters, pseudos, aliases } from "css-select";\n', '');
    if (source.includes('DomUtils.isTag')) {
      if (!source.includes('import { isTag } from "domhandler";')) {
        source = source.replace(
          'import * as DomUtils from "domutils";',
          'import * as DomUtils from "domutils";\nimport { isTag } from "domhandler";',
        );
      }
      source = source.replaceAll('DomUtils.isTag', 'isTag');
    }
    if (source.includes('_compileToken as compileToken') || source.includes('export { filters, pseudos, aliases }') || source.includes('DomUtils.isTag')) {
      throw new Error('cheerio-select ESM compatibility patch failed');
    }
  } else {
    source = source.replaceAll('_compileToken', '_compileUnsafe');
    source = source.replace(
      'var css_select_2 = require("css-select");\n' +
      'Object.defineProperty(exports, "filters", { enumerable: true, get: function () { return css_select_2.filters; } });\n' +
      'Object.defineProperty(exports, "pseudos", { enumerable: true, get: function () { return css_select_2.pseudos; } });\n' +
      'Object.defineProperty(exports, "aliases", { enumerable: true, get: function () { return css_select_2.aliases; } });\n',
      '',
    );
    if (source.includes('DomUtils.isTag')) {
      if (!source.includes('var domhandler_1 = require("domhandler");')) {
        source = source.replace(
          'var DomUtils = __importStar(require("domutils"));',
          'var DomUtils = __importStar(require("domutils"));\nvar domhandler_1 = require("domhandler");',
        );
      }
      source = source.replaceAll('DomUtils.isTag', 'domhandler_1.isTag');
    }
    if (source.includes('_compileToken') || source.includes('css_select_2') || source.includes('DomUtils.isTag')) {
      throw new Error('cheerio-select CJS compatibility patch failed');
    }
  }

  if (source !== before) updates.push({ path: target.path, source });
}

for (const update of updates) {
  const temp = `${update.path}.tmp-${process.pid}`;
  writeFileSync(temp, update.source);
  renameSync(temp, update.path);
}

if (updates.length) console.log(`patched cheerio-select for css-select 7 (${updates.length} entries)`);
