// Syntax check with no build step: the worker and scripts through node --check, and every inline <script> of the web app.
//   node check.mjs (npm run check also bundles the worker with wrangler's dry run)
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {Script} from 'node:vm';

const files = ['src/index.js', 'public/report.js', 'public/categories.js', 'test.mjs', 'seed.mjs', 'check.mjs'];
for (const file of files) execFileSync(process.execPath, ['--check', file], {stdio: 'inherit'});
// phones keep these two for good, so their ?v= in the page must change with them
const page = readFileSync('public/index.html', 'utf8');
for (const file of ['report.js', 'categories.js']) {
  const v = createHash('sha256').update(readFileSync('public/' + file)).digest('hex').slice(0, 8);
  const used = [...page.matchAll(new RegExp(`"/${file.replace('.', '\\.')}(?:\\?v=(\\w*))?"`, 'g'))].map(m => m[1]);
  if (used.length !== 2 || used.some(u => u !== v)) throw new Error(`public/index.html: both ${file} addresses must be /${file}?v=${v}`);
}
let n = 0;
for (const [, attrs, code] of page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
  if (!/\bsrc=/.test(attrs)) new Script(code, {filename: `public/index.html, inline script ${++n}`});  // throws on a syntax error
}
console.log(`syntax ok: ${files.length} files and ${n} inline scripts`);
