// End-to-end check: runs the worker locally against a mock LINE + Gemini.
//   npm install, then npm test (or node test.mjs)
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// the project's own wrangler, started with node itself: spawning npx needs a shell on Windows
let wrangler;
try { wrangler = createRequire(import.meta.url).resolve('wrangler/package.json').replace(/package\.json$/, 'bin/wrangler.js'); }
catch { throw new Error('wrangler is not installed: run npm install first'); }

const MOCK = 8798, PORT = 8799, base = `http://127.0.0.1:${PORT}`, mockUrl = `http://127.0.0.1:${MOCK}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let entries = [], geminiParts, geminiModel, geminiThinking, loadings = 0, geminiDown = false;
const replies = [], pushes = [], menus = [], dropped = [];
// Bill Splitter's private link for the test user, and the bills it gives
const FEED = '/api/feed/' + 'b'.repeat(43);
let feedBills = [];

const mock = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const json = o => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(o));
  if (req.url.startsWith('/api/feed/')) return req.url.split('?')[0] === FEED ? json({bills: feedBills}) : res.writeHead(404).end();
  if (req.url.includes('/profile/')) return json({displayName: 'Dev'});
  if (req.url.endsWith('/richmenu')) { menus.push(JSON.parse(body)); return json({richMenuId: 'rm' + menus.length}); }
  if (req.method === 'DELETE' && req.url.includes('/richmenu/')) { dropped.push(req.url.split('/').pop()); return json({}); }
  if (req.url.includes('/user/ugone/richmenu/')) return res.writeHead(404).end('no such user');  // this user can't be given a menu
  if (req.url.includes('/richmenu/')) return json({});
  if (req.url.endsWith('/reply')) { replies.push(JSON.parse(body).messages); return json({}); }
  if (req.url.endsWith('/loading/start')) { loadings++; return json({}); }
  if (req.url.endsWith('/push')) { pushes.push(JSON.parse(body)); return json({}); }
  if (req.url.endsWith('/content')) return res.writeHead(200, {'Content-Type': 'image/jpeg'}).end(Buffer.from([1, 2, 3]));
  if (req.url.includes('busy-model')) return res.writeHead(503).end('overloaded');  // forces the fallback model
  if (req.url.includes('slow-model')) { await sleep(8000); return res.writeHead(503).end('too late'); }  // hangs: the next model is started alongside
  if (geminiDown && req.url.includes(':generateContent')) return res.writeHead(503).end('overloaded');  // every model busy
  if (req.url.includes(':generateContent')) {
    const {contents, generationConfig} = JSON.parse(body);
    // ok-model stands in for a model that doesn't accept the thinking setting
    if (req.url.includes('ok-model') && generationConfig.thinkingConfig) return res.writeHead(400).end('thinking not supported');
    geminiParts = contents[0].parts;
    geminiModel = req.url.split('/models/')[1].split(':')[0];
    geminiThinking = generationConfig.thinkingConfig;
    return json({candidates: [{content: {parts: [{text: JSON.stringify({entries})}]}}]});
  }
  res.writeHead(404).end();
}).listen(MOCK);

const vars = {LINE_CHANNEL_SECRET: 'dev', LINE_CHANNEL_ACCESS_TOKEN: 'dev', GEMINI_API_KEY: 'dev', LINE_API: mockUrl, LINE_DATA_API: mockUrl, GEMINI_API: mockUrl, GEMINI_MODEL: 'busy-model,slow-model,ok-model', GEMINI_FAST_MODEL: 'fast-model',
  BILLS_ORIGIN: mockUrl, BILL_WAIT_MS: '3000'};  // the wait for a bill, 20 minutes in real use
const dev = spawn(process.execPath, [wrangler, 'dev', '--port', String(PORT), '--test-scheduled', '--persist-to', mkdtempSync(join(tmpdir(), 'paakeen-')),
  ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], {stdio: process.env.DEBUG ? 'inherit' : 'ignore'});

async function hook(ev, uid = 'u1', secret = 'dev') {
  const body = JSON.stringify({events: [{replyToken: 'r', source: {type: 'user', userId: uid}, ...ev}]}), n = replies.length;
  const r = await fetch(base + '/webhook', {method: 'POST', body, headers: {'X-Line-Signature': createHmac('sha256', secret).update(body).digest('base64')}});
  if (r.status !== 200) return r.status;
  for (let i = 0; i < 100 && replies.length === n; i++) await sleep(100);
  assert.equal(replies.length, n + 1, 'no reply arrived');
  return replies.at(-1);
}
const say = (text, uid) => hook({type: 'message', message: {type: 'text', text}}, uid);
const tokenOf = async uid => (await say('แอป', uid))[0].contents.footer.contents[0].action.uri.split('#t=')[1];
const api = async (token, method, path, body) => {
  const r = await fetch(`${base}/api/${path}`, {method, headers: {Authorization: 'Bearer ' + token}, body: body && JSON.stringify(body)});
  return r.ok ? r.json() : r.status;
};

try {
  for (let i = 0; ; i++) {
    if (await fetch(base + '/').then(r => r.ok, () => false)) break;
    assert(i < 120, 'wrangler dev did not start');
    await sleep(500);
  }
  assert.match(await (await fetch(base + '/')).text(), /ป้าคีน/);  // the web app is served

  // webhook signature
  assert.equal(await hook({type: 'follow'}, 'u1', 'wrong'), 403);

  // adding the bot gives the user a chat menu whose first button opens the app
  await hook({type: 'follow'});
  for (let i = 0; i < 30 && !menus.length; i++) await sleep(100);  // the menu is made just after the reply is sent
  assert.equal(menus.length, 1);
  assert.equal(menus[0].areas.length, 8);
  assert.match(menus[0].areas[0].action.uri, /#t=u1\.\d+\.[0-9a-f]{64}&add=1$/);
  assert.match((await hook({type: 'postback', postback: {data: 'help'}}))[0].text, /พิมพ์รายการได้เลย/);

  // recording: validation, category fallback, stated datetime
  entries = [
    {kind: 'expense', amount: 60, category: 'เครื่องดื่ม', note: 'กาแฟ', datetime: '2026-03-05 10:00'},
    {kind: 'income', amount: 1000, category: 'no such category', note: 'ขายของ'},
    {kind: 'expense', amount: -5, category: 'อาหาร', note: 'bad'},
    {kind: 'expense', amount: 'abc'},
    null,
  ];
  const card = (await say('กาแฟ 60 ขายของ 1000'))[0];
  assert.equal(geminiModel, 'fast-model');  // typed text goes to the fast model
  assert.deepEqual(geminiThinking, {thinkingLevel: 'low'});  // asked to think as little as it allows
  assert.ok(loadings > 0);  // typing dots shown while it worked
  assert.equal(card.type, 'flex');
  assert.equal(card.contents.contents.length, 2);

  // tokens: the real one works, a tampered or foreign one does not
  const t1 = await tokenOf('u1'), t2 = await tokenOf('u2');
  assert.equal(menus.length, 2);  // one menu per user, not one per message
  assert.equal(await api(t1.slice(0, -1) + (t1.endsWith('0') ? '1' : '0'), 'GET', 'state'), 401);
  assert.equal(await api(t1.replace('u1.', 'u2.'), 'GET', 'state'), 401);
  assert.equal(await api('', 'GET', 'state'), 401);

  let state = await api(t1, 'GET', 'state');
  assert.deepEqual(state.entries.map(e => [e.note, e.amount]), [['ขายของ', 1000], ['กาแฟ', 60]]);
  const cats = Object.fromEntries(state.categories.map(c => [c.id, c.name]));
  const coffee = state.entries[1];
  assert.equal(coffee.ts, '2026-03-05 10:00');
  assert.equal(cats[coffee.category_id], 'เครื่องดื่ม');
  assert.equal(cats[state.entries[0].category_id], 'อื่นๆ');  // unknown category falls back

  // memory: user recategorises, the next entry with the same note follows
  const dessert = state.categories.find(c => c.name === 'ขนมหวาน').id;
  assert.deepEqual(await api(t1, 'PUT', `entries/${coffee.id}`, {category_id: dessert}), {});
  entries = [{kind: 'expense', amount: 70, category: 'เครื่องดื่ม', note: 'กาแฟ'}];
  assert.match(JSON.stringify((await say('กาแฟ 70'))[0]), /ขนมหวาน · จำจากครั้งก่อน/);

  // a respelled Thai note snaps back to what was typed; a real translation is kept
  entries = [{kind: 'expense', amount: 45, category: 'อาหาร', note: 'แกนวิสไสเกรอกไก'}, {kind: 'expense', amount: 20, category: 'อาหาร', note: 'water'}];
  const snapped = JSON.stringify(await say('แซนวิสไส้กรอกไก้ 45 น้ำ 20'));
  assert.match(snapped, /"แซนวิสไส้กรอกไก้"/);
  assert.match(snapped, /"water"/);

  // with channel tracking on, an expense without a channel gets asked about; income never does
  await api(t1, 'PUT', 'settings', {track_channel: true});
  entries = [{kind: 'income', amount: 500, category: 'เงินเดือน', note: 'โบนัส'}];
  assert.equal((await say('โบนัส 500')).some(m => m.quickReply), false);
  entries = [{kind: 'expense', amount: 40, category: 'อาหาร', note: 'ขนมปัง'}];
  const asked = (await say('ขนมปัง 40')).find(m => m.quickReply);
  const skip = asked.quickReply.items.at(-1).action;
  assert.equal(skip.label, 'ข้าม');
  assert.match((await hook({type: 'postback', postback: {data: skip.data}}))[0].text, /ไม่ระบุช่องทาง/);
  // every bill is asked about; the channel used last time for the same item is filled in and offered first
  const iced = () => say('ชาเย็น 45'), pickChannel = (msgs, name) => hook({type: 'postback', postback: {data: msgs.find(m => m.quickReply).quickReply.items.find(i => i.action.label === name).action.data}});
  entries = [{kind: 'expense', amount: 45, category: 'เครื่องดื่ม', note: 'ชาเย็น'}];
  await pickChannel(await iced(), 'KTC');
  let learned = await iced();
  assert.match(JSON.stringify(learned[0]), /เครื่องดื่ม · KTC · จำจากครั้งก่อน/);
  assert.match(learned.at(-1).text, /ช่องทางไหน.*ตอนนี้ป้าจดเป็น KTC/);
  assert.equal(learned.at(-1).quickReply.items[0].action.label, 'KTC');
  // skipping keeps it
  assert.match((await hook({type: 'postback', postback: {data: learned.at(-1).quickReply.items.at(-1).action.data}}))[0].text, /KTC ตามเดิม/);
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ชาเย็น').map(e => e.channel_id).filter(Boolean).length, 2);
  // a channel said in the message is not asked about, and is the one remembered next time
  entries = [{kind: 'expense', amount: 45, category: 'เครื่องดื่ม', note: 'ชาเย็น', channel: 'เงินสด'}];
  learned = await say('ชาเย็น 45 เงินสด');
  assert.equal(learned.some(m => m.quickReply), false);
  assert.match(JSON.stringify(learned[0]), /เครื่องดื่ม · เงินสด/);
  entries = [{kind: 'expense', amount: 45, category: 'เครื่องดื่ม', note: 'ชาเย็น'}];
  assert.match((await iced()).at(-1).text, /ตอนนี้ป้าจดเป็น เงินสด/);
  // nor is it learned while channels aren't tracked
  await api(t1, 'PUT', 'settings', {track_channel: false});
  assert.doesNotMatch(JSON.stringify((await iced())[0]), /KTC|เงินสด/);

  // API validation and per-user isolation
  for (const bad of [{ts: '2026-01-01 10:00', kind: 'expense', amount: -1}, {kind: 'expense', amount: 5},
    {ts: '2026-02-31 10:00', kind: 'expense', amount: 5}, {ts: '2026-01-01 10:00', kind: 'x', amount: 5}, []]) {
    assert.equal(await api(t1, 'POST', 'entries', bad), 400, JSON.stringify(bad));
  }
  assert.equal(await api(t1, 'POST', 'users', {id: 'x'}), 400);
  assert.equal(await api(t1, 'PUT', `categories/${dessert}`, {color: 'red"><script>'}), 400);
  assert.deepEqual(await api(t1, 'PUT', `categories/${dessert}`, {color: '#E58C84'}), {});
  assert.equal(await api(t1, 'PUT', `categories/${dessert}`, {emoji: '<b>'}), 400);
  assert.deepEqual(await api(t1, 'PUT', `categories/${dessert}`, {emoji: '🍰'}), {});
  assert.equal((await api(t1, 'GET', 'state')).categories.find(c => c.id === dessert).emoji, '🍰');
  assert.equal((await api(t1, 'GET', 'state')).categories.find(c => c.id === dessert).color, '#E58C84');
  assert.equal(await api(t1, 'PUT', 'entries/1;DROP', {amount: 1}), 400);
  await api(t2, 'DELETE', `entries/${coffee.id}`);
  await api(t2, 'PUT', `entries/${coffee.id}`, {amount: 1});
  assert.equal((await api(t2, 'GET', 'state')).entries.length, 0);
  assert.equal((await api(t1, 'GET', 'state')).entries.find(e => e.id === coffee.id).amount, 60);
  // nor can another user's category or payment channel be put on an entry or a recurring entry
  const other = await api(t2, 'GET', 'state');
  assert.equal(await api(t1, 'PUT', `entries/${coffee.id}`, {category_id: other.categories[0].id}), 400);
  assert.equal(await api(t1, 'PUT', `entries/${coffee.id}`, {channel_id: other.channels[0].id}), 400);
  assert.equal(await api(t1, 'POST', 'recurring', {kind: 'expense', amount: 1, freq: 'daily', start: new Date().toISOString().slice(0, 10), category_id: other.categories[0].id}), 400);
  // several entries in one request (the app's select mode): the user's own only, and only into their own category
  const [b1, b2] = await Promise.all([1, 2].map(amount => api(t1, 'POST', 'entries', {ts: '2026-01-02 10:00', kind: 'expense', amount, note: 'bulk'})));
  const theirs = (await api(t2, 'POST', 'entries', {ts: '2026-01-02 10:00', kind: 'expense', amount: 3, note: 'bulk'})).id;
  for (const bad of [{ids: [], delete: true}, {delete: true}, {ids: [b1.id]}, {ids: ['x'], delete: true}, {ids: b1.id, delete: true}, {ids: [b1.id], category_id: other.categories[0].id}]) {
    assert.equal(await api(t1, 'POST', 'entries/bulk', bad), 400, JSON.stringify(bad));
  }
  assert.deepEqual(await api(t1, 'POST', 'entries/bulk', {ids: [b1.id, b2.id, theirs], category_id: dessert, kind: 'expense'}), {});
  assert.deepEqual((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'bulk').map(e => e.category_id), [dessert, dessert]);
  assert.equal((await api(t2, 'GET', 'state')).entries[0].category_id, null);
  assert.deepEqual(await api(t1, 'POST', 'entries/bulk', {ids: [b1.id, b2.id, theirs], delete: true}), {});
  assert.equal((await api(t1, 'GET', 'state')).entries.some(e => e.note === 'bulk'), false);
  assert.deepEqual((await api(t2, 'GET', 'state')).entries.map(e => e.id), [theirs]);
  await api(t2, 'DELETE', `entries/${theirs}`);
  assert.equal(await api(t1, 'PUT', 'settings', {cycle_day: 32}), 400);
  assert.deepEqual(await api(t1, 'PUT', 'settings', {cycle_day: 31}), {});
  assert.equal((await say('สรุป'))[0].type, 'flex');  // a day-31 cycle still resolves in a 30-day month
  await api(t1, 'PUT', 'settings', {cycle_day: 25, hacked: 1});
  state = await api(t1, 'GET', 'state');
  assert.equal(state.settings.cycle_day, 25);
  assert.equal('hacked' in state.settings, false);
  // two settings saved at the same moment both stay (each request writes only its own keys)
  await Promise.all([api(t1, 'PUT', 'settings', {theme: 'dark'}), api(t1, 'PUT', 'settings', {currency: '$'}), api(t1, 'PUT', 'settings', {lang: 'en'})]);
  assert.deepEqual((({theme, currency, lang}) => ({theme, currency, lang}))((await api(t1, 'GET', 'state')).settings), {theme: 'dark', currency: '$', lang: 'en'});
  await api(t1, 'PUT', 'settings', {theme: 'auto', currency: '฿', lang: 'th'});

  // recurring: catches up once, never twice, even with simultaneous requests
  const start = new Date(Date.now() - 2 * 864e5 + 7 * 36e5).toISOString().slice(0, 10);  // two days ago, Bangkok time
  await api(t1, 'POST', 'recurring', {kind: 'income', amount: 50, freq: 'daily', start, note: 'ค่าขนม'});
  const both = await Promise.all([api(t1, 'GET', 'state'), api(t1, 'GET', 'state')]);
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ค่าขนม').length, 3, JSON.stringify(both.map(s => s.entries.length)));

  // photo: bytes reach the model as base64
  entries = [{kind: 'expense', amount: 99, category: 'อาหาร', note: 'สมชาย ใจดี', party: 'person'}];
  const slip = await hook({type: 'message', message: {type: 'image', id: '42'}});
  assert.deepEqual(geminiParts[0].inline_data, {mime_type: 'image/jpeg', data: 'AQID'});
  assert.equal(geminiModel, 'ok-model');  // a photo goes to the stronger list; busy moves on at once, slow gets company after a few seconds
  assert.equal(geminiThinking, undefined);  // ok-model rejected the thinking setting, so it was asked again without

  // slip follow-up: paid in cash; to a person, so the bot asks the name, files it by that name (no category question), shows the card
  assert.match(slip[0].altText, /พิมพ์ชื่อรายการ/);
  assert.match(JSON.stringify(slip[0]), /\/chars\/cheeky\.png/);  // the ค่าอะไรจ๊ะ? card's hamster
  assert.deepEqual(slip[0].quickReply.items.map(i => i.action.label), ['ข้าม', 'ไม่ต้องจด']);
  entries = [{kind: 'expense', amount: 1, category: 'เดินทาง', note: 'ค่าแท็กซี่ 7-11'}];  // the model's pick for the name
  const done = (await say('ค่าแท็กซี่ 7-11'))[0];  // a name may contain numbers
  assert.deepEqual(geminiParts, [{text: 'ค่าแท็กซี่ 7-11'}]);  // only the name goes to the model
  assert.equal(geminiModel, 'fast-model');
  assert.equal(done.type, 'flex');
  assert.match(JSON.stringify(done), /จดรายจ่ายแล้ว.*ค่าแท็กซี่ 7-11.*เดินทาง · เงินสด/);
  state = await api(t1, 'GET', 'state');
  const named = state.entries.find(e => e.note === 'ค่าแท็กซี่ 7-11');
  assert.equal(named.amount, 99);
  assert.equal(cats[named.category_id], 'เดินทาง');
  assert.deepEqual(state.channels.map(c => [c.name, c.type]), [['เงินสด', 'cash'], ['KTC', 'card'], ['UOB', 'card']]);
  assert.equal(state.channels.find(c => c.id === named.channel_id).name, 'เงินสด');
  assert.equal(state.settings.pending, null);

  // the same name on a later slip is filed from memory, without asking the model
  entries = [{kind: 'expense', amount: 55, category: 'อาหาร', note: 'สลิป'}];
  await hook({type: 'message', message: {type: 'image', id: '43'}});
  geminiParts = null;
  const again = (await say('ค่าแท็กซี่ 7-11'))[0];
  assert.equal(geminiParts, null);
  assert.match(JSON.stringify(again), /เดินทาง · เงินสด · จำจากครั้งก่อน/);

  // a slip paid to a shop or restaurant keeps that name: no question, the saved card straight away
  entries = [{kind: 'expense', amount: 120, category: 'อาหาร', note: 'ร้านส้มตำป้าแดง', party: 'business'}];
  const shop = (await hook({type: 'message', message: {type: 'image', id: '44'}}))[0];
  assert.equal(shop.type, 'flex');
  assert.match(JSON.stringify(shop), /จดรายจ่ายแล้ว.*🍜.*ร้านส้มตำป้าแดง.*อาหาร · เงินสด/);
  assert.equal((await api(t1, 'GET', 'state')).settings.pending, null);

  // a name that doesn't say what the place is gets asked about, even if the model calls it a business
  for (const [note, party] of [['QCS', 'business'], ['ก.กาแฟสด', 'business'], ['ร้านนั้น', 'unclear']]) {
    entries = [{kind: 'expense', amount: 75, category: 'อาหาร', note, party}];
    const unsure = (await hook({type: 'message', message: {type: 'image', id: '45'}}))[0];
    assert.ok(unsure.altText.includes(`“${note}”`), note);
    assert.deepEqual(unsure.quickReply.items.map(i => i.action.label), ['ใช้ชื่อนี้', 'ข้าม', 'ไม่ต้องจด']);
    await hook({type: 'postback', postback: {data: unsure.quickReply.items[1].action.data}});
  }
  // a short name that really is a brand is not
  entries = [{kind: 'expense', amount: 150, category: 'อาหาร', note: 'KFC', party: 'business'}];
  assert.equal((await hook({type: 'message', message: {type: 'image', id: '46'}}))[0].quickReply, undefined);

  // an answer is offered again next time
  entries = [{kind: 'expense', amount: 76, category: 'อาหาร', note: 'QCS', party: 'business'}];
  await hook({type: 'message', message: {type: 'image', id: '47'}});
  entries = [{kind: 'expense', amount: 1, category: 'อาหาร', note: 'ข้าวกะเพรา'}];
  assert.match(JSON.stringify((await say('ข้าวกะเพรา'))[0]), /ข้าวกะเพรา/);
  entries = [{kind: 'expense', amount: 80, category: 'อาหาร', note: 'QCS', party: 'business'}];
  const offered = (await hook({type: 'message', message: {type: 'image', id: '48'}}))[0];
  assert.deepEqual(offered.quickReply.items.map(i => i.action.label), ['ข้าวกะเพรา', 'ใช้ชื่อนี้', 'ข้าม', 'ไม่ต้องจด']);
  // "this name is right" keeps it and stops the question for that name
  await hook({type: 'postback', postback: {data: offered.quickReply.items[1].action.data}});
  assert.equal((await hook({type: 'message', message: {type: 'image', id: '49'}}))[0].quickReply, undefined);

  // รายงานประจำเดือน: last period's numbers, its analysis and the character that fits
  const t3 = await tokenOf('u3'), bkkToday = new Date(Date.now() + 7 * 36e5).toISOString().slice(0, 10), day = n => new Date(Date.parse(bkkToday) - n * 864e5).toISOString().slice(0, 10);
  await api(t3, 'PUT', 'settings', {cycle_day: +bkkToday.slice(8), remind: '00:00'});
  const food = (await api(t3, 'GET', 'state')).categories.find(c => c.name === 'อาหาร').id;
  for (const [ts, kind, amount, note] of [[`${day(1)} 09:00`, 'income', 1000, 'เงินเดือน'], [`${day(1)} 12:00`, 'expense', 250, 'กาแฟ'], [`${day(2)} 12:00`, 'expense', 250, 'กาแฟ'], [`${day(3)} 12:00`, 'expense', 250, 'กาแฟ']]) {
    await api(t3, 'POST', 'entries', {ts, kind, amount, note, category_id: kind === 'expense' ? food : null});
  }
  // an entry added in the web app shows its saved card in LINE
  for (let i = 0; i < 50 && !pushes.some(p => p.to === 'u3' && /จดรายรับแล้ว.*เงินเดือน/.test(JSON.stringify(p))); i++) await sleep(100);
  assert.equal(pushes.filter(p => p.to === 'u3' && /จดรายรับแล้ว.*เงินเดือน/.test(JSON.stringify(p))).length, 1);
  const report = JSON.stringify((await say('รายงาน', 'u3'))[0]);
  for (const part of ['รายงานประจำเดือน', 'รวมรายจ่าย', '฿750', 'รายรับทั้งหมด', '฿1,000', 'เหลือเก็บ • อัตราการเก็บออม', '฿250 • 25%', 'เงินหมดไปกับอะไร', 'อาหาร', 'บทวิเคราะห์', 'ถึงเกณฑ์ 20%', '“กาแฟ” 3 ครั้ง', '/chars/great.png']) assert.ok(report.includes(part), part);
  for (const c of report.matchAll(/"(?:color|backgroundColor)":"([^"]*)"/g)) assert.match(c[1], /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/);
  assert.match(JSON.stringify((await say('รายงานเดือนนี้', 'u3'))[0]), /ยังไม่มีรายการ/);  // this period is still empty

  // postbacks: delete is scoped to the owner; commands
  assert.equal((await hook({type: 'postback', postback: {data: `del:${coffee.id}`}}, 'u2'))[0].text, 'ไม่พบรายการนี้แล้วจ้ะ');
  assert.equal((await hook({type: 'postback', postback: {data: `del:${coffee.id}`}}))[0].text, 'ลบแล้วจ้ะ');
  const summary = (await say('สรุป'))[0];
  assert.equal(summary.type, 'flex');
  assert.match(JSON.stringify(summary), /เหลือเก็บ.*รายรับ.*รายจ่าย.*🍜.*อาหาร/);
  for (const c of JSON.stringify(summary).matchAll(/"(?:color|backgroundColor)":"([^"]*)"/g)) assert.match(c[1], /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/);  // LINE refuses anything else
  entries = [];
  assert.match((await say('สวัสดี'))[0].text, /พิมพ์รายการได้เลย/);

  // a menu that can't be given to its user is taken down again, and not made again on the very next message
  const made = menus.length + 1;
  await say('สวัสดี', 'ugone');
  for (let i = 0; i < 50 && !dropped.includes('rm' + made); i++) await sleep(100);
  assert.deepEqual(dropped, ['rm' + made]);  // and nobody's working menu was touched
  await sleep(300);
  await say('สวัสดี', 'ugone');
  await sleep(500);
  assert.equal(menus.length, made);

  // daily reminder: fires once for a user with nothing logged today
  await api(t2, 'PUT', 'settings', {remind: '00:00'});
  const menusBefore = menus.length;
  await fetch(base + '/__scheduled');
  await fetch(base + '/__scheduled');
  for (let i = 0; i < 50 && !pushes.some(p => p.messages[0].type === 'text'); i++) await sleep(100);
  await sleep(500);
  assert.deepEqual(pushes.filter(p => p.messages[0].type === 'text' && p.to !== 'u3').map(p => p.to), ['u2']);
  // the new period's first day: last period's report arrives once, however many runs there are
  assert.equal(pushes.filter(p => p.to === 'u3' && /รายงานประจำเดือน/.test(JSON.stringify(p))).length, 1);
  assert.equal(menus.length, menusBefore);  // the scheduled job leaves up-to-date menus alone

  // notifications from an iPhone Shortcut: a wrong link is refused, a bank alert is recorded once, a chat never reaches the model
  const hook2 = (link, body) => fetch(link, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}).then(async r => [r.status, await r.text()]);
  assert.equal((await hook2(`${base}/api/notify?k=u1.00`, {text: 'x'}))[0], 401);
  const {notify_key} = await api(t1, 'POST', 'notify-key');
  const link = `${base}/api/notify?k=${notify_key}`;
  entries = [{kind: 'expense', amount: 250, category: 'อาหาร', note: 'ร้านข้าวมันไก่', party: 'business'}];
  geminiParts = null;
  const alert = 'K PLUS: ชำระเงิน 250.00 บาท ให้ ร้านข้าวมันไก่ 13/11/69 12:30';
  assert.deepEqual(await hook2(link, {text: alert}), [200, 'ป้าจดแล้ว: -฿250 ร้านข้าวมันไก่ (อาหาร)']);
  assert.match(JSON.stringify(geminiParts), /ร้านข้าวมันไก่/);
  assert.equal((await hook2(link, {text: alert}))[1], 'รายการนี้จดไปแล้ว');
  geminiParts = null;
  assert.deepEqual(await hook2(link, {text: 'แม่: กินข้าวยัง'}), [200, '']);  // empty: the Shortcut shows nothing
  assert.equal(geminiParts, null);
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ร้านข้าวมันไก่').length, 1);
  // the slip of a payment its alert already recorded is not added again
  entries = [{kind: 'expense', amount: 250, category: 'อาหาร', note: 'ร้านข้าวมันไก่', party: 'business'}];
  const again2 = await hook({type: 'message', message: {type: 'image', id: '45'}});
  assert.equal(again2[0].text, 'สลิปนี้ป้าจดไว้แล้วจ้ะ');
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ร้านข้าวมันไก่').length, 1);
  // an unclear payee is asked about in LINE; the next message names it
  entries = [{kind: 'expense', amount: 60, category: 'อาหาร', note: 'MRKT 2291', party: 'unclear'}];
  const pushed = pushes.length;
  assert.match((await hook2(link, {text: 'จ่าย 60.00 บาท MRKT 2291'}))[1], /ป้าจดแล้ว: -฿60 MRKT 2291 .*ป้าถามต่อใน LINE/);
  assert.equal(pushes.length, pushed + 1);
  assert.match(JSON.stringify(pushes.at(-1)), /แจ้งเตือน ฿60 นี้จ่ายให้ “MRKT 2291”.*ชื่อร้านไม่ชัด.*ใช้ชื่อนี้/);  // each question has its own title
  entries = [{kind: 'expense', amount: 1, category: 'อาหาร', note: 'ข้าวเหนียวหมูปิ้ง'}];
  await say('ข้าวเหนียวหมูปิ้ง');
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ข้าวเหนียวหมูปิ้ง' && e.amount === 60).length, 1);
  // a name that may stand for many places is never renamed by itself, however often it got the same answer: only offered
  entries = [{kind: 'expense', amount: 61, category: 'อาหาร', note: 'MRKT 2291', party: 'unclear'}];
  await hook2(link, {text: 'จ่าย 61.00 บาท MRKT 2291'});
  entries = [{kind: 'expense', amount: 1, category: 'อาหาร', note: 'ข้าวเหนียวหมูปิ้ง'}];
  await say('ข้าวเหนียวหมูปิ้ง');
  entries = [{kind: 'expense', amount: 62, category: 'อาหาร', note: 'MRKT 2291', party: 'unclear'}];
  assert.match((await hook2(link, {text: 'จ่าย 62.00 บาท MRKT 2291'}))[1], /ป้าจดแล้ว: -฿62 MRKT 2291 .*ป้าถามต่อใน LINE/);
  assert.equal(pushes.at(-1).messages[0].quickReply.items[0].action.label, 'ข้าวเหนียวหมูปิ้ง');
  entries = [{kind: 'expense', amount: 1, category: 'อาหาร', note: 'ข้าวเหนียวหมูปิ้ง'}];
  await say('ข้าวเหนียวหมูปิ้ง');
  // a clear shop name is not asked about: its saved card is sent instead
  const quiet = pushes.length;
  entries = [{kind: 'expense', amount: 89, category: 'อาหาร', note: 'Starbucks', party: 'business'}];
  assert.doesNotMatch((await hook2(link, {text: 'จ่าย 89.00 บาท Starbucks'}))[1], /ถาม/);
  for (let i = 0; i < 50 && pushes.length === quiet; i++) await sleep(100);
  assert.match(JSON.stringify(pushes.slice(quiet)), /จดรายจ่ายแล้ว.*Starbucks/);
  // a card's merchant line loses its branch, city, country and store number
  for (const [shown, kept, amount] of [['STARBUCKS - SIAM PARAGON BANGKOK TH', 'STARBUCKS', 95], ['KFC @ Central World', 'KFC', 159], ['7-ELEVEN 12345', '7-ELEVEN', 42]]) {
    entries = [{kind: 'expense', amount, category: 'อาหาร', note: shown, party: 'business'}];
    assert.equal((await hook2(link, {text: `มีการใช้บัตร THB ${amount}.00 ${shown}`}))[1], `ป้าจดแล้ว: -฿${amount} ${kept} (อาหาร)`);
  }
  // a shop renamed the same way twice (here in the app) is given that name from then on, without a question
  const afterYou = n => {
    entries = [{kind: 'expense', amount: 200 + n, category: 'ขนมหวาน', note: 'AFTER YOU - SIAM PARAGON BANGKOK TH', party: 'business'}];
    return hook2(link, {text: `มีการใช้บัตร THB ${200 + n}.00 AFTER YOU - SIAM PARAGON BANGKOK TH`});
  };
  for (const n of [1, 2]) {
    assert.equal((await afterYou(n))[1], `ป้าจดแล้ว: -฿${200 + n} AFTER YOU (ขนมหวาน)`);
    const e = (await api(t1, 'GET', 'state')).entries.find(x => x.note === 'AFTER YOU');
    assert.equal(e.shop, 'AFTER YOU');
    assert.deepEqual(await api(t1, 'PUT', `entries/${e.id}`, {note: 'อาฟเตอร์ยู', amount: e.amount}), {});
  }
  assert.equal((await afterYou(3))[1], 'ป้าจดแล้ว: -฿203 อาฟเตอร์ยู (ขนมหวาน)');
  assert.equal((await api(t1, 'GET', 'state')).entries.find(x => x.amount === 203).memory, 1);
  // another name breaks the habit again
  const third = (await api(t1, 'GET', 'state')).entries.find(x => x.amount === 203);
  await api(t1, 'PUT', `entries/${third.id}`, {note: 'After You สยาม'});
  assert.equal((await afterYou(4))[1], 'ป้าจดแล้ว: -฿204 AFTER YOU (ขนมหวาน)');
  for (let i = 0; i < 50 && pushes.length < quiet + 8; i++) await sleep(100);
  assert.equal(pushes.length, quiet + 8);  // one saved card each
  assert.ok(pushes.slice(quiet).every(p => p.messages.length === 1 && !p.messages[0].quickReply));  // none of these were asked about
  // with short text confirmations, the card is a line of text
  await api(t1, 'PUT', 'settings', {confirm: 'text'});
  entries = [{kind: 'expense', amount: 88, category: 'อาหาร', note: 'Starbucks', party: 'business'}];
  await hook2(link, {text: 'จ่าย 88.00 บาท Starbucks'});
  for (let i = 0; i < 50 && pushes.length < quiet + 9; i++) await sleep(100);
  assert.deepEqual(pushes.at(-1).messages, [{type: 'text', text: 'จดรายจ่ายแล้ว: Starbucks ฿88'}]);
  await api(t1, 'PUT', 'settings', {confirm: 'card'});
  // over ฿500: asked for the user's share; a split button or a typed amount lowers it
  entries = [{kind: 'expense', amount: 1275, category: 'อาหาร', note: 'YOSHINOYA(CHAMCHURI SQ', party: 'business'}];  // the branch is dropped
  assert.match((await hook2(link, {text: 'มีการใช้บัตร THB 1,275.00 YOSHINOYA'}))[1], /ป้าถามต่อใน LINE/);
  const share = pushes.at(-1).messages[0];
  assert.match(JSON.stringify(share), /แจ้งเตือน ฿1,275 นี้ เป็นส่วนของหลานเท่าไหร่.*แบ่งจ่ายไหม?.*ยอดเต็ม/);
  assert.deepEqual(share.quickReply.items.map(i => i.action.label), ['จ่ายเองทั้งหมด', 'หาร 2 (฿637.5)', 'หาร 3 (฿425)', 'หาร 4 (฿318.75)', 'ไม่ต้องจด']);
  await hook({type: 'postback', postback: {data: share.quickReply.items[1].action.data}});
  let yoshi = (await api(t1, 'GET', 'state')).entries.find(e => e.note === 'YOSHINOYA');
  assert.equal(yoshi.amount, 637.5);
  assert.equal((await api(t1, 'GET', 'state')).settings.pending, null);
  entries = [{kind: 'expense', amount: 900, category: 'อาหาร', note: 'Bar B Q Plaza', party: 'business'}];
  await hook2(link, {text: 'จ่าย THB 900.00 Bar B Q Plaza'});
  assert.match((await say('อะไรนะ'))[0].text, /พิมพ์เป็นตัวเลข/);  // not a number: asked again
  await say('300 บาท');
  assert.equal((await api(t1, 'GET', 'state')).entries.find(e => e.note === 'Bar B Q Plaza').amount, 300);
  // a category the model wasn't sure of (อื่นๆ) is asked about; the pick is remembered for that name
  entries = [{kind: 'expense', amount: 150, category: 'อื่นๆ', note: 'Lazada', party: 'business'}];
  assert.match((await hook2(link, {text: 'จ่าย 150.00 บาท Lazada'}))[1], /ป้าถามต่อใน LINE/);
  const catQ = pushes.at(-1).messages[0];
  assert.match(JSON.stringify(catQ), /“Lazada” ควรอยู่หมวดไหน.*หมวดไหนดี?.*ตอนนี้อยู่หมวด อื่นๆ/);
  const shopBtn = catQ.quickReply.items.find(i => /ชอปปิ้ง/.test(i.action.label));
  assert.ok(catQ.quickReply.items.length <= 13 && catQ.quickReply.items.at(-1).action.label === 'ไม่ต้องจด');  // LINE's limit
  assert.ok(shopBtn && !catQ.quickReply.items.some(i => /อื่นๆ/.test(i.action.label)));
  // the most used category comes first
  const used = {};
  for (const e of (await api(t1, 'GET', 'state')).entries) if (e.kind === 'expense' && cats[e.category_id] && cats[e.category_id] !== 'อื่นๆ') used[cats[e.category_id]] = (used[cats[e.category_id]] || 0) + 1;
  const top = Object.entries(used).sort((a, b) => b[1] - a[1]);
  assert.ok(top[0][1] > (top[1]?.[1] ?? 0) && catQ.quickReply.items[0].action.label.endsWith(top[0][0]), JSON.stringify([top, catQ.quickReply.items[0].action.label]));
  await hook({type: 'postback', postback: {data: shopBtn.action.data}});
  state = await api(t1, 'GET', 'state');
  assert.equal(cats[state.entries.find(e => e.note === 'Lazada').category_id], 'ชอปปิ้ง');
  assert.equal(state.settings.pending, null);
  // every model busy: the alert is kept, and the next scheduled run records it and says so in LINE
  geminiDown = true;
  entries = [{kind: 'expense', amount: 45, category: 'เครื่องดื่ม', note: 'Cafe Amazon', party: 'business'}];
  assert.match((await hook2(link, {text: 'จ่าย 45.00 บาท Cafe Amazon'}))[1], /ป้าเก็บแจ้งเตือนนี้ไว้/);
  assert.equal((await api(t1, 'GET', 'state')).settings.alert_retry.length, 1);
  geminiDown = false;
  const before = pushes.length;
  await fetch(base + '/__scheduled');
  for (let i = 0; i < 50 && !pushes.slice(before).some(p => p.to === 'u1'); i++) await sleep(100);
  assert.match(JSON.stringify(pushes.slice(before).find(p => p.to === 'u1')), /ป้าจดแจ้งเตือนที่ค้างไว้ให้แล้ว.*Cafe Amazon/);
  state = await api(t1, 'GET', 'state');
  assert.equal(state.entries.filter(e => e.note === 'Cafe Amazon').length, 1);
  assert.deepEqual(state.settings.alert_retry, []);
  // money received is not recorded from an alert, even if the model calls it income
  entries = [{kind: 'income', amount: 500, category: 'อื่นๆ', note: 'โอนเข้า'}];
  assert.deepEqual(await hook2(link, {text: 'เงินเข้า 500.00 บาท จาก นาย ก'}), [200, 'เงินเข้า ฿500']);  // said, not saved
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'โอนเข้า').length, 0);
  // a payment over ฿5,000 isn't recorded either, only said
  entries = [{kind: 'expense', amount: 6000, category: 'อื่นๆ', note: 'ค่าเช่า', party: 'person'}];
  assert.deepEqual(await hook2(link, {text: 'โอนเงิน 6,000.00 บาท'}), [200, 'ไม่จด ฿6,000 (เกิน ฿5,000)']);
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ค่าเช่า').length, 0);
  // the model finds nothing in a bank's cut-off banner that says money was spent: recorded anyway, and asked about in LINE
  entries = [];
  let missFrom = pushes.length;
  assert.equal((await hook2(link, {text: 'KBank Live\nคงเหลือ 9,000.00 บาท จำนวนเงิน 48.50 บาท จากบัญชี X-1234'}))[1], 'ป้าจดแล้ว: -฿48.5  (อื่นๆ) · ป้าถามต่อใน LINE นะ');
  const missedQ = pushes.slice(missFrom).find(p => /ค่าอะไรจ๊ะ/.test(JSON.stringify(p)));
  assert.ok(missedQ);
  await hook({type: 'postback', postback: {data: missedQ.messages[0].quickReply.items.at(-1).action.data}});  // ไม่ต้องจด
  // but not a code, a declined payment, a bill reminder, an offer or a chat about money
  for (const text of ['รหัส OTP 123456 ชำระเงิน 48.00 บาท', 'บัตรเสริม รายการ 48.00 บาท ไม่สำเร็จ', 'ครบกำหนดชำระ 4,800.00 บาท', 'ใช้จ่ายครบ 800 บาท รับส่วนลด', 'แม่: ข้าว 48 บาท']) {
    assert.deepEqual(await hook2(link, {text}), [200, ''], text);
  }
  assert.ok(!(await api(t1, 'GET', 'state')).entries.some(e => e.amount === 48.5 || e.amount === 48));
  // while channels are tracked, alerts, slips and entries added in the app ask how they were paid too, under the saved card
  await api(t1, 'PUT', 'settings', {track_channel: true});
  const nextPush = async n => { for (let i = 0; i < 50 && pushes.length <= n; i++) await sleep(100); return pushes[n].messages; };
  const ways = async () => { const st = await api(t1, 'GET', 'state'); return e => st.channels.find(c => c.id === st.entries.find(e).channel_id)?.name; };
  let at = pushes.length;
  entries = [{kind: 'expense', amount: 91, category: 'อาหาร', note: 'Sizzler', party: 'business'}];
  await hook2(link, {text: 'จ่าย THB 91.00 Sizzler'});
  let paidQ = await nextPush(at);
  assert.equal(paidQ.length, 2);  // the card and the question, in one push message
  assert.match(paidQ[1].text, /^จ่ายด้วยช่องทางไหนจ๊ะ\?$/);
  await pickChannel(paidQ, 'KTC');
  assert.equal((await ways())(e => e.amount === 91), 'KTC');
  // a known bank says how it was paid, whatever the model or the last time says, and isn't asked about
  for (const [text, amount, want] of [['KTC\nบัตร 1234 THB 71.00 Sizzler', 71, 'KTC'], ['มีการใช้งานบัตรยูโอบี THB 72.00 Sizzler', 72, 'UOB'], ['KBank Live\n73.00 บาท จากบัญชี X-1 ไปยัง KTC', 73, 'เงินสด'],
    ['รายการ 74.00 บาท จากบัญชี X-1', 74, 'เงินสด'], ['บัตรเสริม 75.00 บาท Sizzler', 75, 'KTC']]) {
    at = pushes.length;
    entries = [{kind: 'expense', amount, category: 'อาหาร', note: 'Sizzler', party: 'business', channel: 'UOB'}];
    await hook2(link, {text});
    assert.equal((await nextPush(at)).length, 1, text);
    assert.equal((await ways())(e => e.amount === amount), want, text);
  }
  // the same for one that is named in LINE first: that name's last channel (KTC) doesn't replace the bank's
  entries = [{kind: 'expense', amount: 76, category: 'อาหาร', note: '', party: 'unknown'}];
  await hook2(link, {text: 'KBank Live 76.00 บาท จากบัญชี X-1'});
  await api(t1, 'POST', 'entries', {ts: '2026-01-03 10:00', kind: 'expense', amount: 77, note: 'Sizzler', channel_id: (await api(t1, 'GET', 'state')).channels.find(c => c.name === 'KTC').id});
  paidQ = await say('Sizzler');
  assert.equal(paidQ.length, 1);
  assert.equal((await ways())(e => e.amount === 76), 'เงินสด');
  await api(t1, 'POST', 'entries', {ts: '2026-01-03 10:00', kind: 'expense', amount: 78, note: 'Sizzler', channel_id: (await api(t1, 'GET', 'state')).channels.find(c => c.name === 'KTC').id});
  await sleep(300);
  // a slip paid to the same shop: last time's channel instead of cash, and asked
  entries = [{kind: 'expense', amount: 92, category: 'อาหาร', note: 'Sizzler', party: 'business'}];
  paidQ = await hook({type: 'message', message: {type: 'image', id: '60'}});
  assert.match(JSON.stringify(paidQ[0]), /Sizzler.*KTC/);
  assert.match(paidQ[1].text, /ตอนนี้ป้าจดเป็น KTC/);
  // an alert that is named in LINE gets the channel that name had last time, and then asks
  at = pushes.length;
  entries = [{kind: 'expense', amount: 93, category: 'อาหาร', note: '', party: 'unknown'}];
  await hook2(link, {text: 'ชำระเงิน 93.00 บาท'});
  assert.match(JSON.stringify(await nextPush(at)), /ค่าอะไรจ๊ะ/);
  paidQ = await say('Sizzler');
  assert.match(paidQ.at(-1).text, /ตอนนี้ป้าจดเป็น KTC/);
  assert.equal((await ways())(e => e.amount === 93), 'KTC');
  // added in the app: asked, unless the channel was picked there
  at = pushes.length;
  await api(t1, 'POST', 'entries', {ts: '2026-01-03 10:00', kind: 'expense', amount: 94, note: 'แอป'});
  assert.match((await nextPush(at)).at(-1).text, /^จ่ายด้วยช่องทางไหนจ๊ะ\?$/);
  await api(t1, 'POST', 'entries', {ts: '2026-01-03 10:00', kind: 'expense', amount: 95, note: 'แอป', channel_id: (await api(t1, 'GET', 'state')).channels[0].id});
  assert.equal((await nextPush(at + 1)).length, 1);
  await api(t1, 'PUT', 'settings', {track_channel: false});
  // a card's void alert takes the payment out again
  entries = [{kind: 'expense', amount: 250, category: 'อาหาร', note: 'ร้านข้าวมันไก่', cancel: true}];
  assert.equal((await hook2(link, {text: 'VOID 250.00 บาท ร้านข้าวมันไก่'}))[1], 'ป้าลบรายการที่ยกเลิกแล้ว: -฿250 ร้านข้าวมันไก่');
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ร้านข้าวมันไก่').length, 0);
  // Bill Splitter: an alert whose name or share would be asked about is matched to the bill split for it
  const pushedTo = (from, re) => pushes.slice(from).find(p => p.to === 'u1' && re.test(JSON.stringify(p)));
  const until = async check => { for (let i = 0; i < 60 && !check(); i++) await sleep(100); return check(); };
  const bill = (id, title, paid, mine, items) => ({id, title, paid, mine, items, savedAt: new Date().toISOString(), people: 3});
  assert.equal(await api(t1, 'PUT', 'settings', {bills: 'https://example.com/not-a-feed'}), 400);
  assert.deepEqual(await api(t1, 'PUT', 'settings', {bills: mockUrl + FEED}), {});
  // already there: its name and the user's share straight away, the category from them, then the saved card
  feedBills = [bill('b1', 'หมูกระทะ', 93382, 23346, ['หมูสามชั้น', 'ผักรวม'])];
  entries = [{kind: 'expense', amount: 933.82, category: 'อาหาร', note: '', party: 'unknown'}];
  let from = pushes.length;
  assert.equal((await hook2(link, {text: 'ชำระเงิน 933.82 บาท'}))[1], 'ป้าจดแล้ว: -฿233.46 หมูกระทะ (อาหาร) · จากบิลใน Bill Splitter ดูใน LINE ได้เลย');
  assert.ok(pushedTo(from, /จดรายจ่ายแล้ว.*หมูกระทะ/));
  assert.equal(pushes.length, from + 1);  // just the saved card, no questions
  assert.equal((await api(t1, 'GET', 'state')).settings.pending, null);
  // not there yet: no question while it waits; the scheduled run finds the bill when it comes
  feedBills = [];
  entries = [{kind: 'expense', amount: 640, category: 'อาหาร', note: 'QR PAYMENT 1234', party: 'unclear'}];
  from = pushes.length;
  assert.match((await hook2(link, {text: 'จ่าย 640.00 บาท QR PAYMENT 1234'}))[1], /ป้ารอดูบิลใน Bill Splitter .*พิมพ์ใน LINE ได้เลย/);
  assert.equal(pushes.length, from + 1);  // just the card saying it waits, with Bill Splitter and the share buttons
  const waitCard = pushes.at(-1).messages[0];
  assert.match(JSON.stringify(waitCard), /รอบิลก่อนนะ.*640.*Bill Splitter/);
  assert.deepEqual(waitCard.quickReply.items.map(i => i.action.label), ['เปิด Bill Splitter', 'จ่ายเองทั้งหมด', 'หาร 2 (฿320)', 'หาร 3 (฿213.33)', 'หาร 4 (฿160)', 'ไม่ต้องจด']);
  feedBills = [bill('b2', 'Shabushi', 64000, 32000, ['Buffet'])];
  await fetch(base + '/__scheduled');
  assert.ok(await until(() => pushedTo(from, /จดรายจ่ายแล้ว.*Shabushi/)));
  assert.deepEqual((({note, amount}) => ({note, amount}))((await api(t1, 'GET', 'state')).entries.find(e => e.note === 'Shabushi')), {note: 'Shabushi', amount: 320});
  // a bill is matched to one payment only
  entries = [{kind: 'expense', amount: 640, category: 'อาหาร', note: 'QR PAYMENT 5678', party: 'unclear'}];
  assert.match((await hook2(link, {text: 'จ่าย 640.00 บาท QR PAYMENT 5678'}))[1], /ป้ารอดูบิล/);
  // while it waits the user can still answer by typing; a new entry isn't taken for the answer
  feedBills = [];
  entries = [{kind: 'expense', amount: 60, category: 'เครื่องดื่ม', note: 'ชาเขียว'}];
  await say('ชาเขียว 60');
  assert.equal((await api(t1, 'GET', 'state')).entries.filter(e => e.note === 'ชาเขียว' && e.amount === 60).length, 1);
  entries = [{kind: 'expense', amount: 1, category: 'อาหาร', note: 'ข้าวผัดปู'}];
  assert.match(JSON.stringify(await say('ข้าวผัดปู')), /เป็นส่วนของหลานเท่าไหร่/);  // the name taken; on to the share
  await hook({type: 'postback', postback: {data: `share:${(await api(t1, 'GET', 'state')).entries.find(e => e.note === 'ข้าวผัดปู').id}:2`}});
  assert.equal((await api(t1, 'GET', 'state')).entries.find(e => e.note === 'ข้าวผัดปู').amount, 320);
  // ฿500 or less: Bill Splitter isn't looked at, even with a matching bill there; the name question at once
  feedBills = [bill('b3', 'ข้าวมันไก่', 8800, 8800, [])];
  entries = [{kind: 'expense', amount: 88, category: 'อาหาร', note: '', party: 'unknown'}];
  from = pushes.length;
  assert.match((await hook2(link, {text: 'ชำระเงิน 88.00 บาท'}))[1], /ป้าถามต่อใน LINE/);
  const small = pushedTo(from, /ค่าอะไรจ๊ะ/);
  assert.ok(small);
  assert.ok(!(await api(t1, 'GET', 'state')).entries.some(e => e.note === 'ข้าวมันไก่'));
  await hook({type: 'postback', postback: {data: small.messages[0].quickReply.items.at(-2).action.data}});  // ข้าม
  // over ฿500, the wait over with no bill: the questions, as without Bill Splitter
  feedBills = [];
  entries = [{kind: 'expense', amount: 880, category: 'อาหาร', note: '', party: 'unknown'}];
  from = pushes.length;
  assert.match((await hook2(link, {text: 'ชำระเงิน 880.00 บาท'}))[1], /ป้ารอดูบิล/);
  await sleep(3200);
  await fetch(base + '/__scheduled');
  const late = await until(() => pushedTo(from, /ค่าอะไรจ๊ะ/));
  assert.ok(late);
  // ไม่ต้องจด takes the payment out and ends the questions
  const lateId = (await api(t1, 'GET', 'state')).settings.pending.ids[0];
  assert.equal((await hook({type: 'postback', postback: {data: late.messages[0].quickReply.items.at(-1).action.data}}))[0].text, 'ได้จ้ะ ป้าไม่จดรายการนี้');
  state = await api(t1, 'GET', 'state');
  assert.ok(!state.entries.some(e => e.id === lateId) && !state.settings.pending);
  await api(t1, 'PUT', 'settings', {bills: ''});

  await api(t1, 'POST', 'notify-key');  // a new link turns the old one off
  assert.equal((await hook2(link, {text: alert}))[0], 401);

  console.log('ok');
} finally {
  // Windows doesn't pass the stop on to wrangler's own children (the runtime), which would keep the port
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(dev.pid), '/T', '/F']);
  else dev.kill();
  mock.close();
}
