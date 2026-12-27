// ป้าคีน: LINE income/expense bot + web app API, on Cloudflare Workers + D1.
// The web app itself is public/index.html, served as a static asset.
// Check: node test.mjs
import '../public/report.js';  // defines globalThis.monthReport, shared with the web app
import '../public/categories.js';  // defines globalThis.CATEGORY_LOOK, shared with the web app

const RED = '#B03F3A', GREEN = '#317854', GREY = '#6B6B73';  // the web app's red and green amounts (--expense-text, --income-text) and its secondary text
const TH_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const TH_FULL_MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const HELP = 'พิมพ์รายการได้เลยจ้ะ เช่น “กาแฟ 60” หรือ “เงินเดือน 30000” จะส่งรูปสลิป เสียง หรือ PDF ก็ได้\n'
  + 'ดูสรุป กราฟ และแก้ไขรายการได้จากเมนูด้านล่าง · พิมพ์ “รายงาน” เพื่อดูรายงานประจำเดือน · พิมพ์ “ลบ” เพื่อลบรายการล่าสุด';
const FAIL = 'ขอโทษจ้ะ ป้าจดไม่สำเร็จ ลองใหม่อีกทีนะ';
const BUSY = 'ตอนนี้ AI คนใช้เยอะจ้ะ รอสักครู่แล้วส่งใหม่อีกทีนะ หรือกด + ในแอปเพื่อจดเองได้เลย';
const QUOTA = 'วันนี้ป้าใช้โควต้า AI ฟรีหมดแล้วจ้ะ ลองใหม่ทีหลัง หรือกด + ในแอปเพื่อจดเองได้เลย';
const DEFAULT_CATEGORIES = {
  expense: ['อาหาร', 'เครื่องดื่ม', 'ขนมหวาน', 'บันเทิง', 'ชอปปิ้ง', 'เดินทาง', 'ค่าน้ำค่าไฟ', 'เรียน', 'ของขวัญ', 'อื่นๆ'],
  income: ['เงินเดือน', 'อื่นๆ'],
};
const DEFAULT_SETTINGS = {
  memory: true, track_channel: false, confirm: 'card', remind: '', lang: 'th',
  currency: '฿', tz: 'Asia/Bangkok', cycle_day: 1, theme: 'auto', report: true,
};
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, picture TEXT, settings TEXT)',
  'CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY, user_id TEXT, kind TEXT, name TEXT, sort INTEGER DEFAULT 0, budget REAL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS channels (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT)',
  `CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, user_id TEXT, ts TEXT, kind TEXT, amount REAL,
    category_id INTEGER, note TEXT DEFAULT '', channel_id INTEGER, memory INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS recurring (id INTEGER PRIMARY KEY, user_id TEXT, kind TEXT, amount REAL, category_id INTEGER,
    note TEXT DEFAULT '', channel_id INTEGER, freq TEXT, start TEXT, count INTEGER DEFAULT 0)`,
  // every query is per user; without these each one reads every user's rows, which also counts against D1's free daily reads
  'CREATE INDEX IF NOT EXISTS entries_user_ts ON entries (user_id, ts)',
  'CREATE INDEX IF NOT EXISTS entries_user_note ON entries (user_id, kind, note COLLATE NOCASE)',
  'CREATE INDEX IF NOT EXISTS categories_user ON categories (user_id, sort)',
  'CREATE INDEX IF NOT EXISTS channels_user ON channels (user_id)',
  'CREATE INDEX IF NOT EXISTS recurring_user ON recurring (user_id)',
];
const ENTRY_SCHEMA = {
  type: 'OBJECT',
  properties: {entries: {type: 'ARRAY', items: {
    type: 'OBJECT',
    properties: {
      kind: {type: 'STRING', enum: ['expense', 'income']},
      amount: {type: 'NUMBER'},
      category: {type: 'STRING'},
      note: {type: 'STRING'},
      datetime: {type: 'STRING'},
      channel: {type: 'STRING'},
      cancel: {type: 'BOOLEAN'},
      party: {type: 'STRING', enum: ['business', 'unclear', 'person', 'unknown']},
    },
    required: ['kind', 'amount', 'category', 'note'],
  }}},
  required: ['entries'],
};
const INSERT_ENTRY = 'INSERT INTO entries (user_id, ts, kind, amount, category_id, note, channel_id, memory)';

// ---------- storage ----------

const migrate = env => env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)))
  // ponytail: one-column migration retried per isolate; move to D1 migrations if the schema keeps changing
  .then(() => env.DB.prepare('ALTER TABLE categories ADD COLUMN color TEXT').run().catch(() => {}))
  .then(() => env.DB.prepare('ALTER TABLE categories ADD COLUMN emoji TEXT').run().catch(() => {}))
  // adding channels.type succeeds exactly once; that is when existing users get cash and the two default cards
  .then(() => env.DB.prepare('ALTER TABLE channels ADD COLUMN type TEXT').run().then(() => env.DB.batch([
    "UPDATE channels SET type = 'cash' WHERE name = 'เงินสด'",
    "INSERT INTO channels (user_id, name, type) SELECT id, 'เงินสด', 'cash' FROM users WHERE id NOT IN (SELECT user_id FROM channels WHERE type = 'cash')",
    "INSERT INTO channels (user_id, name, type) SELECT id, 'KTC', 'card' FROM users",
    "INSERT INTO channels (user_id, name, type) SELECT id, 'UOB', 'card' FROM users",
  ].map(sql => env.DB.prepare(sql))), () => {}))
  // the shop a slip or alert showed, so renaming the entry in the app teaches its name (rememberName)
  .then(() => env.DB.prepare('ALTER TABLE entries ADD COLUMN shop TEXT').run().catch(() => {}));
// Each new isolate checks only that the newest migration has run, one query instead of running every migration first.
// With little traffic most requests land on a new isolate. After adding a migration, point this at its column or index.
let ready;
const init = env => ready ??= env.DB.prepare('SELECT shop FROM entries LIMIT 0').run().catch(() => migrate(env))
  .catch(e => { ready = null; throw e; });
// A request's first reads start together with that check instead of after it, and are done again if the check had to add
// something they need. Reads only: anything written waits for this to resolve.
const early = async (env, read) => {
  const first = read();
  first.catch(() => {});  // handled below
  await init(env);
  return first.catch(read);
};
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const all = async (env, sql, ...args) => (await q(env, sql, ...args).all()).results;
const settings = u => ({...DEFAULT_SETTINGS, ...JSON.parse(u.settings)});
// Only the keys being changed are written, inside the database: rewriting the whole object from a copy read earlier
// let two requests at once (a reply's steps and the chat-menu refresh, or two settings saved in the app) undo each other.
const writeSettings = (env, uid, patch) => {
  const keys = Object.keys(patch);  // keys come from this file or the SETTINGS whitelist, never from a request
  return keys.length ? q(env, `UPDATE users SET settings = json_set(settings${', ?, json(?)'.repeat(keys.length)}) WHERE id = ?`,
    ...keys.flatMap(k => ['$.' + k, JSON.stringify(patch[k])]), uid).run() : null;
};
async function saveSettings(env, u, patch) {
  u.settings = JSON.stringify({...JSON.parse(u.settings), ...patch});
  await writeSettings(env, u.id, patch);
}

async function getUser(env, uid, create) {
  const u = await q(env, 'SELECT * FROM users WHERE id = ?', uid).first();
  if (u || !create) return u;
  let profile = {};
  try { profile = await (await lineApi(env, '/v2/bot/profile/' + uid)).json(); } catch {}
  await env.DB.batch([
    q(env, "INSERT OR IGNORE INTO users VALUES (?, ?, ?, '{}')", uid, profile.displayName || '', profile.pictureUrl || ''),
    ...Object.entries(DEFAULT_CATEGORIES).flatMap(([kind, names]) => names.map((name, i) =>
      q(env, 'INSERT INTO categories (user_id, kind, name, sort) VALUES (?, ?, ?, ?)', uid, kind, name, i))),
    ...[['เงินสด', 'cash'], ['KTC', 'card'], ['UOB', 'card']].map(([name, type]) => q(env, 'INSERT INTO channels (user_id, name, type) VALUES (?, ?, ?)', uid, name, type)),
  ]);
  return getUser(env, uid);
}

// ---------- dates (plain 'YYYY-MM-DD' and 'YYYY-MM-DD HH:MM' strings in the user's own time zone) ----------

const D = s => new Date(s + 'T00:00:00Z'), iso = d => d.toISOString().slice(0, 10);
const validDate = s => { try { return typeof s === 'string' && iso(D(s)) === s; } catch { return false; } };
const validTs = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d ([01]\d|2[0-3]):[0-5]\d$/.test(s) && validDate(s.slice(0, 10));

// building a formatter takes far longer than using one, and the cron job asks for every user, on the free plan's 10ms of CPU
const clocks = new Map();
function localNow(s) {
  if (!clocks.has(s.tz)) clocks.set(s.tz, new Intl.DateTimeFormat('en-US', {
    timeZone: s.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }));
  const p = Object.fromEntries(clocks.get(s.tz).formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
function addDays(s, n) { const d = D(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
function addMonths(s, k) {  // same day next month, clamped to the month's length
  const d = D(s), day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + k);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return iso(d);
}
// One summary period; off counts periods back from the current one. It starts on cycle_day, clamped to the month's
// length (day 31 in a 30-day month starts on the 30th).
function cycleOf(s, off = 0) {
  const today = localNow(s).slice(0, 10), m0 = today.slice(0, 8) + '01';
  const daysIn = m => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
  const startIn = m => m.slice(0, 8) + String(Math.min(s.cycle_day, daysIn(m))).padStart(2, '0');
  const m = addMonths(m0, (today >= startIn(m0) ? 0 : -1) + off);
  return {from: startIn(m), to: addDays(startIn(addMonths(m, 1)), -1)};
}
const nthDue = (start, freq, k) => freq === 'monthly' ? addMonths(start, k) : addDays(start, k * (freq === 'weekly' ? 7 : 1));

// Create any recurring entries that have come due. Runs lazily whenever the user shows up.
// rows: the user's recurring rows if the caller already has them. Returns whether anything was added.
async function applyRecurring(env, u, rows) {
  const today = localNow(settings(u)).slice(0, 10), stmts = [];
  for (const r of rows ?? await all(env, 'SELECT * FROM recurring WHERE user_id = ?', u.id)) {
    for (let k = r.count, due; (due = nthDue(r.start, r.freq, k)) <= today; k++) {
      // each occurrence is inserted only if the counter still says it is next, so two requests at once can't double it
      stmts.push(
        q(env, `${INSERT_ENTRY} SELECT ?, ?, ?, ?, ?, ?, ?, 0 WHERE (SELECT count FROM recurring WHERE id = ?) = ?`,
          u.id, due + ' 00:00', r.kind, r.amount, r.category_id, r.note, r.channel_id, r.id, k),
        q(env, 'UPDATE recurring SET count = ? WHERE id = ? AND count = ?', k + 1, r.id, k));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length > 0;
}

// ---------- LINE + Gemini ----------

const enc = new TextEncoder();
const hmacKey = (secret, usage) => crypto.subtle.importKey('raw', enc.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, [usage]);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const unhex = s => Uint8Array.from(/^([0-9a-f]{2})+$/.test(s) ? s.match(/../g) : [], h => parseInt(h, 16));

async function makeToken(env, uid, days = 30) {
  const payload = `${uid}.${Math.floor(Date.now() / 1000) + days * 86400}`;
  const key = await hmacKey('app-token' + env.LINE_CHANNEL_SECRET, 'sign');
  return payload + '.' + hex(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
}
async function checkToken(env, token) {
  const i = token.lastIndexOf('.'), payload = token.slice(0, i), j = payload.lastIndexOf('.');
  const uid = payload.slice(0, j), exp = payload.slice(j + 1);
  const key = await hmacKey('app-token' + env.LINE_CHANNEL_SECRET, 'verify');
  const ok = await crypto.subtle.verify('HMAC', key, unhex(token.slice(i + 1)), enc.encode(payload));
  return ok && /^\d+$/.test(exp) && +exp > Date.now() / 1000 ? uid : null;
}
// ponytail: signed 30-day link instead of LINE Login; switch to LIFF id-token verification if links get shared around
const appUrl = async (env, origin, uid, extra = '', days) => `${origin}/#t=${await makeToken(env, uid, days)}${extra}`;

async function validSignature(env, body, signature) {
  let sig;
  try { sig = Uint8Array.from(atob(signature), c => c.charCodeAt(0)); } catch { return false; }
  return crypto.subtle.verify('HMAC', await hmacKey(env.LINE_CHANNEL_SECRET, 'verify'), sig, body);
}

async function call(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw Object.assign(new Error(`${r.status} ${new URL(url).pathname}: ${(await r.text()).slice(0, 300)}`), {status: r.status});
  return r;
}
// the *_API overrides exist so test.mjs can point the worker at a local mock
const lineApi = (env, path, body, host = env.LINE_API || 'https://api.line.me') => call(host + path, {
  method: body ? 'POST' : 'GET',
  headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN},
  body: body && JSON.stringify(body),
});

// The tile menu under the chat. Each tile's position matches the artwork in public/menu.jpg (drawn from menu-source.svg).
// 'add' and 'tab:*' tiles open the web app, the others are answered in the chat.
const MENU_VERSION = 7;  // bump when the artwork or the tiles change, so every user's menu is rebuilt
// boxes from make-menu.py: the + and the two chat tiles, then the app's five tabs along the bottom bar
const MENU_TILES = [[107, 93, 1000, 1019, 'add'], [1187, 93, 1207, 470, 'sum'], [1187, 643, 1207, 470, 'help'],
  [133, 1193, 447, 400, 'tab:sum'], [580, 1193, 447, 400, 'tab:ana'], [1027, 1193, 447, 400, 'tab:bud'], [1473, 1193, 447, 400, 'tab:list'], [1920, 1193, 447, 400, 'tab:set']];

// The app links carry a 45-day token, so each user's menu is rebuilt every 20 days, whenever they next talk to the bot.
async function ensureMenu(env, origin, u) {
  const s = settings(u), auth = {Authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN};
  if (s.menu_v === MENU_VERSION && Date.now() - s.menu_at < 20 * 864e5) return;
  // LINE keeps at most 1000 menus for a bot, and the scheduled job comes back every 5 minutes. So a menu that could not
  // be finished (its picture, or giving it to a user who has since left LINE) is taken down again, and the next try
  // waits an hour: otherwise one user it keeps failing for would use up every menu within days, for everyone.
  if (Date.now() - s.menu_try < 36e5) return;
  const drop = id => call(`${env.LINE_API || 'https://api.line.me'}/v2/bot/richmenu/${id}`, {method: 'DELETE', headers: auth}).catch(console.error);
  let richMenuId;
  try {
    const app = await appUrl(env, origin, u.id, '', 45);
    ({richMenuId} = await (await lineApi(env, '/v2/bot/richmenu', {
      size: {width: 2500, height: 1686}, selected: true, name: 'paakeen', chatBarText: 'เมนูป้าคีน',
      areas: MENU_TILES.map(([x, y, width, height, does]) => ({bounds: {x, y, width, height}, action:
        does === 'add' ? {type: 'uri', uri: app + '&add=1'}
        : does.startsWith('tab:') ? {type: 'uri', uri: app + '&tab=' + does.slice(4)}
        : {type: 'postback', data: does, displayText: does === 'sum' ? 'สรุป' : 'วิธีใช้'}})),
    })).json());
    const image = await (await env.ASSETS.fetch(origin + '/menu.jpg')).arrayBuffer();
    await call(`${env.LINE_DATA_API || 'https://api-data.line.me'}/v2/bot/richmenu/${richMenuId}/content`, {method: 'POST', headers: {...auth, 'Content-Type': 'image/jpeg'}, body: image});
    await lineApi(env, `/v2/bot/user/${u.id}/richmenu/${richMenuId}`, {});
  } catch (e) {
    if (richMenuId) await drop(richMenuId);
    await saveSettings(env, u, {menu_try: Date.now()}).catch(console.error);
    throw e;
  }
  if (s.menu_id) await drop(s.menu_id);
  await saveSettings(env, u, {menu_at: Date.now(), menu_id: richMenuId, menu_v: MENU_VERSION, menu_origin: origin});
}

// Reading a receipt or a short message needs little reasoning, and thinking is most of a reply's wait. Gemini 3.x Flash
// models think at medium by default: ask for the least they allow; 2.5 takes a budget instead. A model that rejects
// the setting (400) is retried without it and remembered for this isolate.
const thinking = m => m.startsWith('gemini-2.5') ? {thinkingBudget: 0} : {thinkingLevel: /lite|helium/.test(m) ? 'minimal' : 'low'};
const noThinkingConfig = new Set();

async function gemini(env, parts, system) {
  const body = model => JSON.stringify({
    systemInstruction: {parts: [{text: system}]},
    contents: [{role: 'user', parts}],
    generationConfig: {responseMimeType: 'application/json', responseSchema: ENTRY_SCHEMA,
      ...(noThinkingConfig.has(model) ? {} : {thinkingConfig: thinking(model)})},
  });
  // Plain text is the easy case and goes to the fast list; photos, voice and PDFs go to the stronger one.
  const easy = parts.every(p => p.text !== undefined);
  const models = (easy ? env.GEMINI_FAST_MODEL || env.GEMINI_MODEL : env.GEMINI_MODEL).split(',').map(m => m.trim());
  const stop = new AbortController();  // once one model answers, the others are cancelled
  const ask = async model => {
    const go = () => call(`${env.GEMINI_API || 'https://generativelanguage.googleapis.com'}/v1beta/models/${model}:generateContent`, {
      method: 'POST', headers: {'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY}, body: body(model),
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(9000)]),
    });
    const t0 = Date.now();
    const r = await go().catch(e => {
      if (e.status !== 400 || noThinkingConfig.has(model)) throw e;
      noThinkingConfig.add(model);  // this model doesn't take the thinking setting: ask again without it
      return go();
    });
    const text = (await r.json()).candidates[0].content.parts.filter(p => !p.thought).map(p => p.text || '').join('');
    console.log(JSON.stringify({gemini: model, ms: Date.now() - t0, media: !easy}));
    return JSON.parse(text).entries || [];
  };
  // Hedged: start the first model; if it hasn't answered after HEDGE ms, also start the next one, and so on.
  // A busy or retired model (503, 429, 404, or a hang) moves on straight away. The first answer wins.
  // ponytail: a slow model costs a second free-tier request; lower HEDGE only if replies are still slow
  const HEDGE = easy ? 2500 : 4000;  // the first model usually takes about 0.9s for text and 1.6s for a slip or voice note
  return new Promise((resolve, reject) => {
    let started = 0, running = 0, done = false, error;
    const finish = (ok, v) => { if (done) return; done = true; stop.abort(); ok ? resolve(v) : reject(v); };
    const next = () => {
      if (done || started >= models.length) return;
      const model = models[started++], timer = setTimeout(next, HEDGE), t0 = Date.now();
      running++;
      ask(model).then(v => finish(true, v), e => {
        if (e.name === 'TimeoutError' || e.name === 'AbortError') e.status = 503;  // a hung model counts as busy
        // every failed try is logged (the stored logs keep a few days), not only the one that answers
        if (!done) console.log(JSON.stringify({gemini: model, failed: e.name === 'TimeoutError' ? 'timeout' : e.status ?? e.message, ms: Date.now() - t0, media: !easy}));
        error = e;
        if (![404, 429, 503].includes(e.status)) return finish(false, e);
        clearTimeout(timer);
        next();
      }).finally(() => { clearTimeout(timer); if (--running === 0 && started >= models.length) finish(false, error); });
    };
    next();
  });
}

// The small models sometimes respell Thai (แซนวิสไส้กรอกไก้ came back as แกนวิสไสเกรอกไก). If the note isn't in what the
// user typed, use the closest stretch of their text instead (edit distance against every substring), unless it is
// too different to be a respelling, e.g. a deliberate shortening or translation.
function snap(note, text) {
  note = note.trim();
  if (!note || text.includes(note)) return note;
  const a = [...note], b = [...text];
  let d = b.map(() => 0).concat(0), start = d.map((_, j) => j);  // row 0: an empty note matches anywhere for free
  for (let i = 1; i <= a.length; i++) {
    const nd = [i], ns = [0];
    for (let j = 1; j <= b.length; j++) {
      const opts = [[d[j - 1] + (a[i - 1] !== b[j - 1]), start[j - 1]], [d[j] + 1, start[j]], [nd[j - 1] + 1, ns[j - 1]]];
      [nd[j], ns[j]] = opts.reduce((x, y) => (y[0] < x[0] ? y : x));
    }
    d = nd; start = ns;
  }
  const dist = Math.min(...d), mark = c => /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/.test(c ?? '');
  let i = start[d.indexOf(dist)], j = d.indexOf(dist);
  while (mark(b[j])) j++;  // a Thai vowel or tone mark belongs to the letter before it
  while (i > 0 && mark(b[i])) i--;
  const best = b.slice(i, j).join('').trim();
  return best && dist <= a.length * 0.4 ? best : note;
}

// 'YYYY-MM-DD HH:MM' moved by some minutes (local times, compared as text)
const shiftTs = (ts, min) => new Date(Date.parse(ts.replace(' ', 'T') + 'Z') + min * 60e3).toISOString().slice(0, 16).replace('T', ' ');

// A slip's or alert's shop without its branch, so every branch is one name (and one memory): "YOSHINOYA(CHAMCHURI SQ" and
// "YOSHINOYA (Siam)" are YOSHINOYA, "Starbucks สาขาสยาม" is Starbucks. A card alert carries the card network's merchant line:
// the name, then the branch, city and country, the city often run into a name cut short. "STARBUCKS - SIAM PARAGON BANGKOK TH"
// is STARBUCKS, "LINEPAY*PF_LINE MAN WONGNBANGKOK TH" is LINEPAY*PF_LINE MAN WONGN, "KFC @ Central" is KFC, and "7-ELEVEN 12345"
// (a store number: # and digits, or five digits or more, so a code like MRKT 2291 stays) is 7-ELEVEN. A dash counts only with
// spaces round it, so 7-11 stays. Left as it is if nothing would be left.
const CITY_TH = /\s*(BANGKOK|BKK|NONTHABURI|SAMUT ?PRAKAN|PATHUM ?THANI|CHIANG ?MAI|PHUKET|CHON ?BURI|PATTAYA|KHON ?KAEN|HAT ?YAI)?\s+TH$/i;
const shopName = note => note.replace(CITY_TH, '').replace(/\s*[(\[].*$/, '').replace(/\s*@.*$/, '').replace(/\s+[-–|]\s+.*$/, '')
  .replace(/\s+สาขา.*$/, '').replace(/\s+(#\d+|\d{5,})$/, '').replace(/[\s*|@#,.:-]+$/, '').trim() || note.trim();

// The user's categories and payment channels, which a message's entries are filed under.
const readLists = (env, uid) => Promise.all([all(env, 'SELECT * FROM categories WHERE user_id = ? ORDER BY sort, id', uid),
  all(env, 'SELECT * FROM channels WHERE user_id = ? ORDER BY id', uid)]);

// Ask the model for entries, validate them, save them. Returns the saved entries.
// auto: a slip or a forwarded notification, where one payment can arrive twice (a slip and the bank's alert) and a card
// payment can be cancelled later; extra: more instructions for the model; missed: the entry to use if the model finds none;
// bank: the payment channel the alert's bank stands for (bankChannel), which nothing else overrides
async function record(env, u, parts, cats, chans, {extra = '', auto = false, spendOnly = false, missed, bank} = {}) {
  const s = settings(u), now = localNow(s);
  if (!s.track_channel) chans = [];
  const names = kind => cats.filter(c => c.kind === kind).map(c => c.name).join(', ');
  const system = 'Extract income/expense entries from the user\'s message, photo, voice note or PDF (Thai or English). '
    + 'One entry per item; amount is a positive number. `note` is a short label for the item or shop; for a shop, its name '
    + 'without the branch or location (YOSHINOYA(CHAMCHURI SQ is YOSHINOYA, Starbucks สาขาสยาม is Starbucks, '
    + 'STARBUCKS - SIAM PARAGON BANGKOK TH is STARBUCKS, MK RESTAURANTS CENTRAL RAMA 9 is MK RESTAURANTS). '
    + `\`category\` must be one of these. Expense: ${names('expense')}. Income: ${names('income')}. `
    + `\`datetime\` is 'YYYY-MM-DD HH:MM' only if the source says when it happened, otherwise ''. Now is ${now}. `
    + (chans.length ? `\`channel\` is how it was paid, one of: ${chans.map(c => c.name).join(', ')}; '' if not stated. ` : '')
    + 'Copy `note` from the user\'s own words exactly, keeping their spelling and every Thai vowel and tone mark; never correct, respell or translate it. '
    + '`party` is who received the money (expense) or sent it (income): \'business\' only for a clear, recognisable name of a shop, restaurant, company or brand; '
    + '\'unclear\' for a name that doesn\'t clearly say what the place is, such as an abbreviation, a code, a merchant account or a payment service (like QCS or ก.กาแฟสด); '
    + '\'person\' for a person\'s name, \'unknown\' if it doesn\'t say. For a business or an unclear name, `note` is the name as shown, without its branch or location. '
    + 'If there is no amount of money, return an empty list.' + extra;
  const typed = parts.every(p => p.text !== undefined) && parts.map(p => p.text).join('\n');
  let found = await gemini(env, parts, system);
  if (missed && !found.some(e => Number(e?.amount) > 0)) found = [missed];
  // Each entry is worked out at the same time as the others, then all are saved in one trip: a long receipt waits for
  // the database twice, not two or three times per item. Returns nothing (not an entry), or what goes in the list saved.
  const plan = async e => {
    const amount = Math.round(Number(e?.amount) * 100) / 100, kind = e?.kind;
    let note = (typed && !auto ? snap(String(e?.note ?? ''), typed)  // the user's own words, as typed
      : shopName(typed ? snap(String(e?.note ?? ''), typed) : String(e?.note ?? ''))).slice(0, 100);  // a slip's or alert's shop
    if (!['expense', 'income'].includes(kind) || !(amount > 0 && amount < 1e12)) return;
    if (spendOnly && kind !== 'expense') return {received: true, kind, amount};  // reported, never recorded
    if (spendOnly && amount > ALERT_MAX) return {over: true, kind, amount};  // rent, a move between own accounts: not spending to track
    const ts = validTs(e.datetime) ? e.datetime : now;
    if (auto && e.cancel && kind === 'expense') return {cancelled: null, kind, amount, note};  // done below
    // A slip's or alert's shop, kept with the entry so that renaming it in the app is learned too (rememberName). Once the user
    // has given a shop the same name of their own twice in a row, that name is used from then on, without asking. Not for a
    // name that may stand for many places (a payment service such as LINE MAN, a code): its last answer is only offered.
    const shop = auto ? note : null, own = shop && s.names?.[shop];
    const renamed = typeof own === 'string' && own !== shop && s.name_times?.[shop] >= 2 && e.party !== 'unclear' && !vagueName(shop);
    if (renamed) note = own;
    const learnChannel = chans.length && kind === 'expense' && note;
    const [dup, before] = await Promise.all([
      // the same payment already recorded (same amount and name within 2 hours, e.g. its slip and then its alert) isn't added
      // again; only for a single payment, since a receipt can list the same item twice
      auto && found.length === 1 && q(env, `SELECT id, note FROM entries WHERE user_id = ? AND kind = ? AND amount = ?
        AND note = ? COLLATE NOCASE AND ts BETWEEN ? AND ? LIMIT 1`, u.id, kind, amount, note, shiftTs(ts, -120), shiftTs(ts, 120)).first(),
      // the same item's earlier entries, newest first: what it was filed under (when memory is on) and how it was paid
      s.memory || learnChannel ? all(env, `SELECT category_id, channel_id FROM entries
        WHERE user_id = ? AND kind = ? AND note = ? COLLATE NOCASE ORDER BY id DESC LIMIT 10`, u.id, kind, note) : [],
    ]);
    if (dup) return {dup: true, id: dup.id, kind, amount, note: dup.note};
    const mine = cats.filter(c => c.kind === kind);
    let cat = mine.find(c => c.name === e.category) || mine.at(-1), memory = renamed ? 1 : 0;
    if (s.memory) {
      const remembered = before[0] && mine.find(c => c.id === before[0].category_id);
      if (remembered) [cat, memory] = [remembered, 1];
    }
    // How it was paid: as the message says, otherwise as this item was paid last time. That is only filled in: ป้าคีน still
    // asks (askChannel), unless the user said it in their own message.
    let chan = bank || chans.find(c => c.name === e.channel);
    const stated = !auto && !!chan;
    if (!chan && learnChannel) {
      const last = before.find(r => chans.some(c => c.id === r.channel_id));
      if (last) [chan, memory] = [chans.find(c => c.id === last.channel_id), 1];
    }
    const colour = cat ? cat.color || (kind === 'income' ? INCOME_COLOUR : PAL[cats.filter(c => c.kind === 'expense').indexOf(cat) % PAL.length]) : '#A9A9B0';
    const entry = {ts, kind, amount, note, memory, colour, category: cat?.name ?? 'อื่นๆ', emoji: cat?.emoji, channel: chan?.name ?? '', channel_id: chan?.id, stated, paid: !!bank, party: e.party, renamed};
    adds.set(entry, q(env, 'INSERT INTO entries (user_id, ts, kind, amount, category_id, note, channel_id, memory, shop) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      u.id, ts, kind, amount, cat?.id ?? null, note, chan?.id ?? null, memory, shop));
    return entry;
  };
  const adds = new Map();  // a new entry -> the statement that adds it
  const saved = (await Promise.all(found.map(plan))).filter(Boolean), fresh = saved.filter(e => adds.has(e));  // in the order found
  if (fresh.length) (await env.DB.batch(fresh.map(e => adds.get(e)))).forEach((r, i) => { fresh[i].id = r.meta.last_row_id; });
  for (const e of saved.filter(e => e.cancelled === null)) {  // a voided or cancelled payment takes out the matching entry from the last day
    const hit = await q(env, "SELECT id, note FROM entries WHERE user_id = ? AND kind = 'expense' AND amount = ? AND ts >= ? ORDER BY ts DESC, id DESC LIMIT 1",
      u.id, e.amount, shiftTs(now, -24 * 60)).first();
    if (hit) await q(env, 'DELETE FROM entries WHERE id = ? AND user_id = ?', hit.id, u.id).run();
    Object.assign(e, {cancelled: !!hit, note: hit?.note || e.note});
  }
  return saved;
}

// ---------- LINE messages ----------

const money = (s, n) => (n < 0 ? '-' : '') + s.currency + Math.abs(n).toLocaleString('en-US', {maximumFractionDigits: 2});
const thaiDt = ts => `${+ts.slice(8, 10)} ${TH_MONTHS[ts.slice(5, 7) - 1]} ${+ts.slice(0, 4) + 543} ${ts.slice(11)}`;
const textMsg = text => ({type: 'text', text});
const T = (text, opts = {}) => ({type: 'text', text: text || '-', wrap: true, ...opts});
// The cards follow the web app's light theme (public/index.html :root): its text colour, the grey fill of its inner boxes,
// the hairline between its rows, and the red gradient of its + and ✓ buttons.
const INK = '#17171A', FILL = '#F1F1F2', HAIRLINE = '#E3E3E6', TINT = ['#FF6961', '#C24A44'];
const pill = (label, textColour, bg, action) => ({type: 'box', layout: 'vertical', flex: 1, cornerRadius: 'xxl', backgroundColor: bg, paddingTop: '10px', paddingBottom: '10px', action,
  contents: [{type: 'text', text: label, size: 'sm', weight: 'bold', color: textColour, align: 'center'}]});
// as in the app: the main action is a red-gradient capsule, any other a grey one
const mainButton = action => ({...pill(action.label, '#FFFFFF', undefined, action), background: {type: 'linearGradient', angle: '135deg', startColor: TINT[0], endColor: TINT[1]}});
const plainButton = (action, colour = INK) => pill(action.label, colour, FILL, action);
// the characters in the cards: public/chars/<name>.png, stickers from shiba's "silly hamsters" set, used with permission
const CHAR_VERSION = 3;  // bump when the pictures change: LINE caches images by address
const character = (origin, name, size) => ({type: 'image', url: `${origin}/chars/${name}.png?v=${CHAR_VERSION}`, size, aspectRatio: '1:1', aspectMode: 'fit', flex: 0});
// A card's top line, as on every card: its title, a grey line under it, and the hamster on the right.
// mark: an optional round badge before the title, like the app's ✓ button
const cardHead = (title, sub, char, mark) => ({type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', contents: [
  ...(mark ? [mark] : []),
  {type: 'box', layout: 'vertical', flex: 1, contents: [T(title, {weight: 'bold', size: 'lg', color: INK}), T(sub, {size: 'xs', color: GREY})]},
  ...(char ? [char] : []),
]});
// white like the web app's cards, with its buttons
const bubble = (title, sub, body, actions, char) => ({
  type: 'bubble',
  body: {type: 'box', layout: 'vertical', spacing: 'lg', paddingAll: '20px', backgroundColor: '#FFFFFF', contents: [cardHead(title, sub, char), ...body]},
  footer: {type: 'box', layout: 'horizontal', spacing: 'sm', paddingStart: '20px', paddingEnd: '20px', paddingBottom: '20px', paddingTop: '0px',
    contents: actions.map((action, i) => i ? plainButton(action) : mainButton(action))},
});
// a section heading inside a card, like the app's bold headings above its cards
const heading = text => T(text, {size: 'sm', weight: 'bold', color: INK, margin: 'xl'});
// an amount as the app's entry sheet shows it: the currency sign smaller and faded, the number large
const bigAmount = (s, n, colour, size = '3xl') => ({type: 'box', layout: 'baseline', spacing: 'sm', contents: [
  {type: 'text', text: s.currency, size: 'xl', weight: 'bold', color: colour + '99', flex: 0},
  {type: 'text', text: Math.abs(n).toLocaleString('en-US', {maximumFractionDigits: 2}), size, weight: 'bold', color: colour, flex: 1, adjustMode: 'shrink-to-fit'},
]});
const flex = (alt, bubbles) => ({type: 'flex', altText: alt.slice(0, 400), contents: bubbles.length === 1 ? bubbles[0] : {type: 'carousel', contents: bubbles.slice(0, 12)}});

// the category colours and the built-in categories' emoji, from public/categories.js like the web app
const {PAL, INCOME_COLOUR, CAT_EMOJI} = globalThis.CATEGORY_LOOK;
const catEmoji = (name, own) => own || CAT_EMOJI[name] || '';
// a category's badge, as in the web app: a tinted rounded square with its emoji, or its colour when it has none
const badge = (colour, emoji, size) => ({type: 'box', layout: 'vertical', flex: 0, width: size, height: size, cornerRadius: '10px', backgroundColor: colour + '33', justifyContent: 'center', alignItems: 'center',
  contents: [emoji ? {type: 'text', text: emoji, size: 'md', flex: 0, align: 'center'} : {type: 'box', layout: 'vertical', width: '10px', height: '10px', cornerRadius: '5px', backgroundColor: colour, contents: []}]});

// The ✓ of the app's save button, in the entry's colour: red for an expense, green for income.
const tick = out => ({type: 'box', layout: 'vertical', flex: 0, width: '26px', height: '26px', cornerRadius: '13px', justifyContent: 'center', alignItems: 'center',
  ...(out ? {background: {type: 'linearGradient', angle: '135deg', startColor: TINT[0], endColor: TINT[1]}} : {backgroundColor: GREEN}),
  contents: [{type: 'text', text: '✓', size: 'xs', weight: 'bold', color: '#FFFFFF', align: 'center', flex: 0}]});

// The "saved" card, as the web app shows an entry: the amount the way its entry sheet does, then the entry as a row of
// รายการ (the category's badge, the name, then category · channel), and grey แก้ไข and ลบ capsules like its sheet's.
function savedCard(origin, s, e, editUrl) {
  const out = e.kind === 'expense', colour = out ? RED : GREEN;
  const details = [e.category, e.channel, e.memory ? 'จำจากครั้งก่อน' : ''].filter(Boolean).join(' · ');
  return {
    type: 'bubble', size: 'kilo',
    body: {type: 'box', layout: 'vertical', spacing: 'lg', paddingAll: '20px', backgroundColor: '#FFFFFF', contents: [
      cardHead(out ? 'จดรายจ่ายแล้ว' : 'จดรายรับแล้ว', thaiDt(e.ts), character(origin, !out ? 'coins' : e.amount >= 1000 ? 'shocked' : 'write', '60px'), tick(out)),
      bigAmount(s, e.amount, colour),
      {type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', backgroundColor: FILL, cornerRadius: 'lg', paddingAll: '12px', contents: [
        badge(e.colour || '#A9A9B0', catEmoji(e.category, e.emoji), '36px'),
        {type: 'box', layout: 'vertical', flex: 1, contents: [
          T(e.note || e.category, {size: 'md', color: INK}),
          T(details, {size: 'xs', color: GREY}),
        ]},
      ]},
      {type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
        plainButton({type: 'uri', label: 'แก้ไข', uri: editUrl}),
        plainButton({type: 'postback', label: 'ลบ', data: `del:${e.id}`, displayText: 'ลบรายการนี้'}, RED),
      ]},
    ]},
  };
}

async function confirm(env, origin, u, saved) {
  const s = settings(u), colour = e => e.kind === 'expense' ? RED : GREEN;
  const line = e => `${e.kind === 'expense' ? '-' : '+'}${money(s, e.amount)} ${e.note} (${e.category})`;
  const msgs = [s.confirm === 'text'
    ? textMsg('จดแล้วจ้ะ\n' + saved.map(line).join('\n'))
    : flex('จดสำเร็จ: ' + saved.map(line).join(', '), await Promise.all(saved.map(async e => savedCard(origin, s, e,
      await appUrl(env, origin, u.id, `&edit=${e.id}`)))))];
  return [...msgs, ...await askChannel(env, u, saved.filter(e => !e.stated).map(e => e.id))];
}
// How these entries were paid, asked under every saved card while channels are tracked: a list of one message, or none
// when there is nothing to ask. A channel already filled in (last time's, the alert's, a slip's cash) comes first and
// stays if the question is skipped. Income never has a payment channel.
async function askChannel(env, u, ids) {
  if (!settings(u).track_channel || !ids.length) return [];
  const [chans, rows] = await Promise.all([all(env, 'SELECT id, name FROM channels WHERE user_id = ? ORDER BY id', u.id),
    all(env, "SELECT id, channel_id FROM entries WHERE user_id = ? AND kind = 'expense' AND id IN (SELECT value FROM json_each(?))", u.id, JSON.stringify(ids))]);
  if (!chans.length || !rows.length) return [];
  const now = rows.every(e => e.channel_id === rows[0].channel_id) && chans.find(c => c.id === rows[0].channel_id), list = rows.map(e => e.id).join(',');
  return [{...textMsg('จ่ายด้วยช่องทางไหนจ๊ะ?' + (now ? ` ตอนนี้ป้าจดเป็น ${now.name}` : '')), quickReply: {items: [
    ...(now ? [now, ...chans.filter(c => c !== now)] : chans).map(c => ({
      type: 'action', action: {type: 'postback', label: c.name.slice(0, 20), data: `ch:${list}:${c.id}`.slice(0, 300), displayText: c.name},
    })), skipButton(list)]}}];
}

const statBox = (s, label, n, colour) => ({type: 'box', layout: 'vertical', flex: 1, cornerRadius: 'lg', backgroundColor: FILL, paddingAll: '12px',
  contents: [T(label, {size: 'xs', color: GREY}), T(money(s, n), {size: 'md', weight: 'bold', color: colour})]});
// The top of สรุป and of the report, as in the app: a grey label, the amount left large (red when it's below zero), the
// savings rate small and grey beside it when there is one, then income and spending in two grey boxes.
const hero = (s, label, left, rate, boxes) => [
  {type: 'box', layout: 'vertical', contents: [
    T(label, {size: 'xs', color: GREY}),
    {type: 'box', layout: 'baseline', spacing: 'sm', contents: [
      T(money(s, left), {size: '3xl', weight: 'bold', color: left < 0 ? RED : INK, flex: 0, wrap: false}),
      ...(rate == null ? [] : [T(`• ${rate}%`, {size: 'lg', color: GREY, flex: 0, wrap: false})]),
    ]},
  ]},
  {type: 'box', layout: 'horizontal', spacing: 'sm', contents: boxes},
];
// as in สรุป: the badge, the name, its share, its amount, then a bar for that share. cats: the expense categories, in order
const catRow = (s, cats, sum, r) => {
  const i = cats.findIndex(c => c.name === r.name), colour = cats[i]?.color || (i >= 0 ? PAL[i % PAL.length] : '#A9A9B0'), share = r.total / (sum || 1) * 100;
  return {type: 'box', layout: 'vertical', spacing: 'sm', margin: 'md', contents: [
    {type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', contents: [
      badge(colour, catEmoji(r.name, cats[i]?.emoji), '34px'),
      T(r.name, {size: 'sm', color: INK, flex: 1}),
      T(`${Math.round(share)}%`, {size: 'xs', color: GREY, flex: 0, wrap: false}),
      T(money(s, r.total), {size: 'sm', weight: 'bold', color: INK, flex: 0, wrap: false}),
    ]},
    {type: 'box', layout: 'vertical', height: '6px', cornerRadius: '3px', backgroundColor: colour + '2E', contents: [
      {type: 'box', layout: 'vertical', height: '6px', width: `${Math.max(1, Math.round(share))}%`, cornerRadius: '3px', backgroundColor: colour, contents: []},
    ]},
  ]};
};
// the rows of a category list, with the app's hairline between each
const catRows = (s, cats, sum, rows) => rows.flatMap((r, i) => [...(i ? [{type: 'separator', margin: 'md', color: HAIRLINE}] : []), catRow(s, cats, sum, r)]);

async function summaryMsg(env, origin, u) {
  const s = settings(u), start = cycleOf(s).from;
  const [rows, cats] = await Promise.all([all(env, `SELECT e.kind, COALESCE(c.name, 'อื่นๆ') AS name, SUM(e.amount) AS total FROM entries e
    LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id WHERE e.user_id = ? AND e.ts >= ? GROUP BY e.kind, name ORDER BY total DESC`, u.id, start),
    all(env, "SELECT name, color, emoji FROM categories WHERE user_id = ? AND kind = 'expense' ORDER BY sort, id", u.id)]);
  const total = kind => rows.filter(r => r.kind === kind).reduce((a, r) => a + r.total, 0);
  const left = total('income') - total('expense');
  const spent = rows.filter(r => r.kind === 'expense').slice(0, 10);
  const body = [
    ...hero(s, 'เหลือเก็บ', left, null, [statBox(s, 'รายรับ', total('income'), GREEN), statBox(s, 'รายจ่าย', total('expense'), RED)]),
    ...(spent.length ? [heading('รายจ่ายตามหมวด'), ...catRows(s, cats, total('expense'), spent)] : []),
  ];
  return flex(`สรุปรอบนี้ เหลือเก็บ ${money(s, left)}`, [bubble('สรุปรอบนี้', `ตั้งแต่ ${+start.slice(8)} ${TH_MONTHS[start.slice(5, 7) - 1]}`, body,
    [{type: 'uri', label: 'เปิดแอป', uri: await appUrl(env, origin, u.id)}, {type: 'postback', label: 'รายงาน', data: 'report', displayText: 'รายงาน'}], character(origin, left < 0 ? 'meh' : 'chart', '72px'))]);
}

const hasEntries = async (env, u, c) => !!await q(env, 'SELECT 1 FROM entries WHERE user_id = ? AND ts >= ? AND ts < ?', u.id, c.from, addDays(c.to, 1)).first();

// รายงานประจำเดือน. off: which period, counted back from this one; left out, the last finished one if it has any entries, else this one.
async function reportMsg(env, origin, u, off) {
  const s = settings(u);
  off ??= await hasEntries(env, u, cycleOf(s, -1)) ? -1 : 0;
  const c = cycleOf(s, off), p = cycleOf(s, off - 1);
  const [entries, categories] = await Promise.all([
    all(env, 'SELECT ts, kind, amount, category_id, note FROM entries WHERE user_id = ? AND ts >= ? AND ts < ?', u.id, p.from, addDays(c.to, 1)),
    all(env, 'SELECT id, kind, name, color, emoji FROM categories WHERE user_id = ? ORDER BY sort, id', u.id),
  ]);
  const r = globalThis.monthReport({entries, categories, from: c.from, to: c.to, prevFrom: p.from, prevTo: p.to, today: localNow(s).slice(0, 10), money: n => money(s, n), lang: 'th'});
  const year = d => +d.slice(0, 4) + 543, short = d => `${+d.slice(8)} ${TH_MONTHS[d.slice(5, 7) - 1]}`;
  const label = s.cycle_day === 1 ? `${TH_FULL_MONTHS[c.from.slice(5, 7) - 1]} ${year(c.from)}` : `${short(c.from)} – ${short(c.to)} ${year(c.to)}`;
  const saved = r.rate === null ? money(s, r.left) : `${money(s, r.left)} • ${r.rate}%`;
  const body = [
    ...hero(s, 'เหลือเก็บ • อัตราการเก็บออม', r.left, r.rate, [statBox(s, 'รวมรายจ่าย', r.expense, RED), statBox(s, 'รายรับทั้งหมด', r.income, GREEN)]),
    ...(r.cats.length ? [heading('เงินหมดไปกับอะไร'), ...catRows(s, categories.filter(k => k.kind === 'expense'), r.expense, r.cats.slice(0, 5))] : []),
    heading('บทวิเคราะห์'),
    ...r.says.map(line => T('• ' + line, {size: 'sm', color: INK})),
  ];
  return flex(`รายงานประจำเดือน ${label}: รวมรายจ่าย ${money(s, r.expense)} รายรับทั้งหมด ${money(s, r.income)} เหลือเก็บ ${saved}`, [bubble('รายงานประจำเดือน', label, body,
    [{type: 'uri', label: 'ดูในแอป', uri: await appUrl(env, origin, u.id, `&tab=report&rep=${c.from}`)}], character(origin, r.mood, '88px'))]);
}

// ---------- slip follow-up: ask the name, file it by that name, then show the saved card ----------

const pendingOf = u => { const p = settings(u).pending; return p && p.until > Date.now() ? p : null; };
const skip = data => ({type: 'action', action: {type: 'postback', label: 'ข้าม', data: data.slice(0, 300), displayText: 'ข้าม'}});
// the last button on every question about a slip or alert: don't record it at all
const dontRecord = id => ({type: 'action', action: {type: 'postback', label: 'ไม่ต้องจด', data: `del:${id}`, displayText: 'ไม่ต้องจดรายการนี้'}});

// the last quick-reply button on a channel question: leave the channel as it is
const skipButton = ids => skip(`chskip:${ids}`);

// The saved card for one entry as it is now in the database.
async function entryCard(env, origin, u, id) {
  const [e, expenseCats] = await Promise.all([q(env, `SELECT e.*, c.name AS category, c.color, c.emoji, c.kind AS ckind, ch.name AS channel FROM entries e
    LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id LEFT JOIN channels ch ON ch.id = e.channel_id AND ch.user_id = e.user_id
    WHERE e.id = ? AND e.user_id = ?`, id, u.id).first(),
    all(env, "SELECT id FROM categories WHERE user_id = ? AND kind = 'expense' ORDER BY sort, id", u.id)]);
  if (!e) return textMsg('ไม่พบรายการนี้แล้วจ้ะ');
  const i = expenseCats.findIndex(c => c.id === e.category_id);
  e.colour = e.color || (e.ckind === 'income' ? INCOME_COLOUR : i >= 0 ? PAL[i % PAL.length] : '#A9A9B0');
  e.category ??= 'อื่นๆ';
  const s = settings(u);
  return flex(`จด${e.kind === 'expense' ? 'รายจ่าย' : 'รายรับ'}แล้ว: ${e.note} ${money(s, e.amount)}`, [savedCard(origin, s, e, await appUrl(env, origin, u.id, `&edit=${id}`))]);
}

// Entries recorded without the chat (a bank alert, or added in the web app): their saved cards sent to LINE, after first,
// with the payment channel's question below them unless ask is false. All of it is one push message, which is what counts
// toward the official account's monthly limit. A failed push is only logged.
async function pushSaved(env, origin, u, ids, {first = [], ask = true} = {}) {
  const channel = ask ? await askChannel(env, u, ids) : [];
  const cards = await Promise.all(ids.slice(0, 5 - first.length - channel.length).map(id => entryCard(env, origin, u, id)));  // LINE takes 5 at a time
  const short = settings(u).confirm === 'text';
  await lineApi(env, '/v2/bot/message/push', {to: u.id, messages: [...first, ...cards.map(c => short && c.altText ? textMsg(c.altText) : c), ...channel]});
}

// Short all-capitals names that really are well-known brands, so vagueName leaves them alone.
const KNOWN_SHORT = new Set(['7-11', 'KFC', 'MK', 'BTS', 'MRT', 'ARL', 'PTT', 'AIS', 'DTAC', 'TRUE', 'CP', 'OR', 'GAP', 'H&M', 'S&P', 'ZARA', 'IKEA', 'TOPS', 'BIG C', 'LOTUS', 'MAX', 'GRAB', 'LINE', 'MEA', 'PEA', 'MWA', 'PWA', '3BB', 'KTC', 'UOB', 'SCB', 'AIA', 'ZEN', 'MBK']);
// The model can call anything on a slip a business, so names that say nothing about the place are caught here as well:
// a code like QCS, a leading abbreviation like ก.กาแฟสด, a masked name or a bare number.
function vagueName(name) {
  const n = name.trim();
  if (KNOWN_SHORT.has(n.toUpperCase())) return false;
  return [...n].length < 3 || /^([ก-ฮ]{1,2}\.)+/.test(n) || /\*|x{3,}/i.test(n) || /^[\d\s-]+$/.test(n)
    || (/^[A-Z0-9&.\-\s]{1,5}$/.test(n) && /[A-Z]/.test(n));
}
// Remembered per name on a slip or alert: what the user called it last time (answering in LINE, or renaming it in the app),
// or the name itself once they said it is right, and how many times in a row they gave that same answer (name_times).
function rememberName(env, u, shown, chosen) {
  const s = settings(u), names = {...s.names}, times = {...s.name_times};
  const n = names[shown] === chosen ? (times[shown] || 1) + 1 : 1;  // an answer kept from before counts once
  delete names[shown]; delete times[shown];  // re-added last, so the oldest is the first to go
  names[shown] = chosen; times[shown] = n;
  for (const k of Object.keys(names).slice(0, -100)) { delete names[k]; delete times[k]; }
  return saveSettings(env, u, {names, name_times: times});
}

async function askName(env, origin, u, p) {
  const s = settings(u), id = p.ids[0], last = p.shown && s.names?.[p.shown];
  const it = p.alert ? `แจ้งเตือน ${money(s, p.amount)} นี้` : 'สลิปนี้';  // a bank alert recorded through the Shortcut, or a slip
  const question = p.shown ? `${it}จ่ายให้ “${p.shown}” ป้าไม่แน่ใจว่าเป็นชื่อร้านไหม รายการนี้คืออะไรจ๊ะ? พิมพ์ชื่อรายการมาได้เลย` : `${it}คือรายการอะไรจ๊ะ? พิมพ์ชื่อรายการมาได้เลย`;
  const quickReply = {items: [
    ...(typeof last === 'string' ? [{type: 'action', action: {type: 'message', label: last.slice(0, 20), text: last}}] : []),
    ...(p.shown ? [{type: 'action', action: {type: 'postback', label: 'ใช้ชื่อนี้', data: `nameok:${id}`, displayText: `ใช้ชื่อ ${p.shown}`.slice(0, 300)}}] : []),
    skip(`nameskip:${id}`), dontRecord(id),
  ]};
  // the name as the slip or alert shows it, in a grey row like an entry's, so it isn't mistaken for the question
  const row = p.shown && greyRow([T(p.shown, {size: 'md', color: INK}), T(p.alert ? 'ชื่อบนแจ้งเตือน' : 'ชื่อบนสลิป', {size: 'xs', color: GREY})]);
  return askCard(env, origin, u, p, p.shown ? 'shop' : 'item', question, quickReply, row,
    p.shown ? 'รายการนี้คืออะไรจ๊ะ? พิมพ์ชื่อรายการมาได้เลย หรือกด “ใช้ชื่อนี้”' : 'พิมพ์ชื่อรายการมาได้เลย เช่น “ข้าวมันไก่”');
}
// The four questions about a slip or bank alert look different, so one can't be taken for another at a glance: each has
// its own coloured badge and a title saying what is asked. [colour (from the category colours), emoji, title]
// badge colour, badge emoji, title, and the hamster asking (public/chars), each in its own mood
const ASK = {
  shop: ['#86B2DE', '🏪', 'ชื่อร้านไม่ชัด', 'ask'],  // the payee's name doesn't say what the place is: suspicious
  item: ['#7FC4BD', '✏️', 'ค่าอะไรจ๊ะ?', 'cheeky'],  // there is no name at all: a cheeky "well?"
  category: ['#E8AC72', '🏷️', 'หมวดไหนดี?', 'chart'],  // it would otherwise stay in อื่นๆ: weighing it up
  share: ['#9F9DDA', '👥', 'แบ่งจ่ายไหม?', 'hug'],  // a big payment may have covered friends too: holding a little one
  bill: ['#DDC46A', '🧾', 'รอบิลก่อนนะ', 'calm'],  // a big payment: waiting for the bill split for it, eyes closed
};
const greyRow = (lines, lead) => ({type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', backgroundColor: FILL, cornerRadius: 'lg', paddingAll: '12px',
  contents: [...(lead ? [lead] : []), {type: 'box', layout: 'vertical', flex: 1, contents: lines}]});
// A question about one entry: the badge and title of its kind (ASK), the slip or alert it is about and its time, the
// thing asked about (row), then how to answer. question: the whole question as one line, for notifications and text replies.
async function askCard(env, origin, u, p, kind, question, quickReply, row, hint) {
  const s = settings(u);
  if (s.confirm === 'text') return {...textMsg(question), quickReply};
  const e = await q(env, 'SELECT amount, ts FROM entries WHERE id = ? AND user_id = ?', p.ids[0], u.id).first();
  const [colour, emoji, title, mood] = ASK[kind], sub = `${p.alert ? 'แจ้งเตือน' : 'สลิป'} ${money(s, e?.amount ?? 0)}${e?.ts ? ' · ' + e.ts.slice(11) : ''}`;
  // mega, a little wider than the saved card, so the title and the line under it fit beside the badge and the hamster
  return {...flex(question, [{type: 'bubble', size: 'mega', body: {type: 'box', layout: 'vertical', spacing: 'lg', paddingAll: '20px', backgroundColor: '#FFFFFF', contents: [
    cardHead(title, sub, character(origin, mood, '52px'), badge(colour, emoji, '36px')),
    ...(row ? [row] : []),
    T(hint, {size: 'sm', color: INK}),
  ]}}]), quickReply};
}

// A bank alert over SHARE_FROM may have paid for friends too: ask how much was the user's own, with quick splits.
const SHARE_FROM = 500;
// An alert over this isn't recorded at all (rent, a transfer to the user's own account): only said, like money in.
const ALERT_MAX = 5000;
function askShare(env, origin, u, p) {
  const s = settings(u), id = p.ids[0], all = p.amount, split = n => Math.round(all / n * 100) / 100;
  const question = `แจ้งเตือน ${money(s, all)} นี้ เป็นส่วนของหลานเท่าไหร่จ๊ะ? เผื่อจ่ายให้เพื่อนด้วย พิมพ์จำนวนเงินมาได้เลย หรือเลือกด้านล่าง`;
  const btn = (label, data, shown) => ({type: 'action', action: {type: 'postback', label, data, displayText: shown}});
  // the only question with the amount large: it is what is being split
  const row = greyRow([T('ยอดเต็ม', {size: 'xs', color: GREY}), bigAmount(s, all, RED, 'xxl')]);
  return askCard(env, origin, u, p, 'share', question, {items: [
    btn('จ่ายเองทั้งหมด', `share:${id}:1`, `ส่วนของฉัน ${money(s, all)}`),
    ...[2, 3, 4].map(n => btn(`หาร ${n} (${money(s, split(n))})`.slice(0, 20), `share:${id}:${n}`, `หาร ${n} ส่วนของฉัน ${money(s, split(n))}`)),
    dontRecord(id),
  ]}, row, 'เผื่อจ่ายให้เพื่อนด้วย เลือกหารด้านล่าง หรือพิมพ์ส่วนของหลานมาได้เลย');
}
// While ป้าคีน waits for a payment's Bill Splitter bill: says so, with the full amount, Bill Splitter a tap away, and the
// share buttons, any of which answers instead and ends the wait.
async function askBillWait(env, origin, u, p) {
  const s = settings(u), mins = Math.max(1, Math.round(billWait(env) / 6e4));
  const question = `แจ้งเตือน ${money(s, p.amount)} นี้ ป้ารอดูบิลใน Bill Splitter ${mins} นาที ถ้าแบ่งบิลไว้ ป้าจะใช้ชื่อร้านกับส่วนของหลานจากบิลให้เอง`;
  const row = greyRow([T('ยอดเต็ม', {size: 'xs', color: GREY}), bigAmount(s, p.amount, RED, 'xxl')]);
  const open = {type: 'action', action: {type: 'uri', label: 'เปิด Bill Splitter', uri: env.BILLS_ORIGIN || BILLS_ORIGIN}};
  return askCard(env, origin, u, p, 'bill', question, {items: [open, ...(await askShare(env, origin, u, p)).quickReply.items]}, row,
    `ถ้าแบ่งบิลไว้ ป้าจะใช้ชื่อร้านกับส่วนของหลานจากบิลให้เอง ป้ารอได้ ${mins} นาที หรือเลือกด้านล่างเลยก็ได้`);
}
// The user's share: an amount they typed, or the alert's amount split n ways. Only ever lowers it.
async function setShare(env, u, p, amount) {
  if (amount > 0 && amount < p.amount) await q(env, 'UPDATE entries SET amount = ? WHERE id = ? AND user_id = ?', Math.round(amount * 100) / 100, p.ids[0], u.id).run();
}

// Unsure of a category means it landed in อื่นๆ (or none): then the user picks one rather than it staying there.
async function unsureCategory(env, u, id) {
  const c = await q(env, 'SELECT c.name FROM entries e LEFT JOIN categories c ON c.id = e.category_id WHERE e.id = ? AND e.user_id = ?', id, u.id).first();
  return !!c && (!c.name || c.name === 'อื่นๆ');
}
async function askCategory(env, origin, u, p) {
  const id = p.ids[0], e = await q(env, 'SELECT kind, note FROM entries WHERE id = ? AND user_id = ?', id, u.id).first();
  // the ones the user files most under come first
  const cats = await all(env, `SELECT c.id, c.name, c.emoji FROM categories c LEFT JOIN entries x ON x.category_id = c.id AND x.user_id = c.user_id
    WHERE c.user_id = ? AND c.kind = ? AND c.name != 'อื่นๆ' GROUP BY c.id ORDER BY COUNT(x.id) DESC, c.sort, c.id`, u.id, e?.kind || 'expense');
  const question = `“${e?.note || 'รายการนี้'}” ควรอยู่หมวดไหนจ๊ะ? ป้าไม่แน่ใจ เลือกด้านล่างหรือพิมพ์ชื่อหมวดมาได้เลย`;
  // the entry as it is now, still in อื่นๆ
  const row = greyRow([T(e?.note || 'รายการนี้', {size: 'md', color: INK}), T('ตอนนี้อยู่หมวด อื่นๆ', {size: 'xs', color: GREY})], badge('#A9A9B0', catEmoji('อื่นๆ'), '36px'));
  return askCard(env, origin, u, p, 'category', question, {items: [  // LINE shows at most 13 quick replies
    ...cats.slice(0, 11).map(c => ({type: 'action', action: {type: 'postback', label: `${catEmoji(c.name, c.emoji)} ${c.name}`.trim().slice(0, 20), data: `cat:${id}:${c.id}`, displayText: c.name}})),
    skip(`catskip:${id}`), dontRecord(id),
  ]}, row, 'ป้าไม่แน่ใจ เลือกด้านล่างหรือพิมพ์ชื่อหมวดมาได้เลย');
}
async function setCategory(env, u, p, catId) {
  const c = await q(env, 'SELECT id FROM categories WHERE id = ? AND user_id = ?', catId, u.id).first();
  if (c) await q(env, 'UPDATE entries SET category_id = ?, memory = 0 WHERE id = ? AND user_id = ?', c.id, p.ids[0], u.id).run();  // later entries with this name follow it
  return !!c;
}

// Ask the pending entry's name, then (a big bank alert) the user's share, then its category if it landed in อื่นๆ; once
// all are answered or skipped, close the follow-up and show the saved card, with the payment channel's question. Returns
// the messages to send.
async function nextStep(env, origin, u, done, pending = settings(u).pending) {
  const p = {...pending, ...done, wait: undefined}, id = p.ids[0];  // answered or asked: no longer waiting for a bill
  const step = !p.named ? 'name' : p.share && !p.shared ? 'share' : !p.filed && await unsureCategory(env, u, id) ? 'category' : null;
  const [, card, channel] = await Promise.all([saveSettings(env, u, {pending: step ? p : null}),  // saved while the card is made
    step === 'name' ? askName(env, origin, u, p) : step === 'share' ? askShare(env, origin, u, p) : step === 'category' ? askCategory(env, origin, u, p) : entryCard(env, origin, u, id),
    step || p.paid ? [] : askChannel(env, u, [id])]);  // paid: the alert's bank said how
  return [card, ...channel];
}

// File a named slip by its name: a name used before keeps that category (when memory is on), otherwise the fast model
// picks one. If neither gives an answer, the category guessed from the slip itself stays. How that name was paid last time
// is filled in too, unless the slip or alert said how (a slip's cash is only a guess).
async function categoriseByName(env, u, id, name, items = '') {
  const e = await q(env, 'SELECT kind FROM entries WHERE id = ? AND user_id = ?', id, u.id).first();
  if (!e) return;
  const cats = await all(env, 'SELECT id, name FROM categories WHERE user_id = ? AND kind = ? ORDER BY sort, id', u.id, e.kind);
  if (settings(u).track_channel && e.kind === 'expense' && !settings(u).pending?.paid) {
    await q(env, `UPDATE entries SET channel_id = COALESCE((SELECT c.id FROM entries x JOIN channels c ON c.id = x.channel_id AND c.user_id = x.user_id
      WHERE x.user_id = ?1 AND x.kind = 'expense' AND x.note = ?2 COLLATE NOCASE AND x.id != ?3 ORDER BY x.id DESC LIMIT 1), channel_id)
      WHERE id = ?3 AND user_id = ?1 AND (channel_id IS NULL OR channel_id IN (SELECT id FROM channels WHERE user_id = ?1 AND type = 'cash'))`, u.id, name, id).run();
  }
  const seen = settings(u).memory && await q(env, 'SELECT category_id FROM entries WHERE user_id = ? AND kind = ? AND note = ? COLLATE NOCASE AND id != ? ORDER BY id DESC LIMIT 1',
    u.id, e.kind, name, id).first();
  let cat = cats.find(c => c.id === seen?.category_id), memory = cat ? 1 : 0;
  if (!cat) {
    const [guess] = await gemini(env, [{text: items ? `${name} (${items})` : name}], `The user names one ${e.kind === 'expense' ? 'expense' : 'income'} item (Thai or English)${items ? ', with what was on its bill in brackets' : ''}. `
      + `Return exactly one entry: kind '${e.kind}', amount 1, note the name as given, and the category that fits it best, one of: ${cats.map(c => c.name).join(', ')}.`)
      .catch(err => { console.error(err); return []; });
    cat = cats.find(c => c.name === guess?.category);
  }
  if (cat) await q(env, 'UPDATE entries SET category_id = ?, memory = ? WHERE id = ? AND user_id = ?', cat.id, memory, id, u.id).run();
}

// A tapped button. Returns the reply: plain text, or whole messages when the slip follow-up continues.
async function postback(env, origin, u, data) {
  const [action, a, b] = data.split(':'), slip = pendingOf(u), mine = slip && a === String(slip.ids[0]);
  if (action === 'del' && /^\d+$/.test(a)) {
    const {meta} = await q(env, 'DELETE FROM entries WHERE id = ? AND user_id = ?', +a, u.id).run();
    if (mine) await saveSettings(env, u, {pending: null});  // from a question's ไม่ต้องจด: nothing more to ask
    return !meta.changes ? 'ไม่พบรายการนี้แล้วจ้ะ' : mine ? 'ได้จ้ะ ป้าไม่จดรายการนี้' : 'ลบแล้วจ้ะ';
  }
  if (action === 'nameskip' && mine) return nextStep(env, origin, u, {named: true});
  if (action === 'nameok' && mine) {
    if (slip.shown) await rememberName(env, u, slip.shown, slip.shown);
    return nextStep(env, origin, u, {named: true});
  }
  if (action === 'share' && mine && slip.share && /^[1-4]$/.test(b)) {
    await setShare(env, u, slip, slip.amount / +b);
    return nextStep(env, origin, u, {shared: true});
  }
  if (action === 'cat' && mine && /^\d+$/.test(b)) {
    await setCategory(env, u, slip, +b);
    return nextStep(env, origin, u, {filed: true});
  }
  if (action === 'catskip' && mine) return nextStep(env, origin, u, {filed: true});
  if (action === 'chskip' && /^\d+(,\d+)*$/.test(a)) {
    const kept = await q(env, 'SELECT c.name FROM entries e JOIN channels c ON c.id = e.channel_id AND c.user_id = e.user_id WHERE e.id = ? AND e.user_id = ?', +a.split(',')[0], u.id).first();
    return kept ? `ได้จ้ะ จดเป็น ${kept.name} ตามเดิมนะ` : 'ได้จ้ะ ไม่ระบุช่องทางนะ';
  }
  if (action === 'ch' && /^\d+(,\d+)*$/.test(a) && /^\d+$/.test(b)) {
    const chan = await q(env, 'SELECT name FROM channels WHERE id = ? AND user_id = ?', +b, u.id).first();
    if (chan) {
      await env.DB.batch(a.split(',').map(id => q(env, 'UPDATE entries SET channel_id = ? WHERE id = ? AND user_id = ?', +b, +id, u.id)));
      return `จดช่องทาง ${chan.name} แล้วจ้ะ`;
    }
  }
  return HELP;
}

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// One LINE webhook event in, a list of LINE messages out.
// later: work that can wait until the reply has been sent; the webhook runs it afterwards, one at a time, so nothing
// here writes the user's settings at the same moment as the reply's own steps
async function handleEvent(env, origin, ev, later = []) {
  const m = ev.message, t0 = Date.now();
  const media = ev.type === 'message' && (['image', 'audio'].includes(m.type) || (m.type === 'file' && (m.fileName || '').toLowerCase().endsWith('.pdf')));
  // a slip, voice note or PDF starts downloading straight away, alongside the user lookup
  const download = media ? lineApi(env, `/v2/bot/message/${m.id}/content`, null, env.LINE_DATA_API || 'https://api-data.line.me') : null;
  download?.catch(() => {});  // handled where it's awaited
  // the user, their recurring entries and, for a message, the categories and channels it is filed under are read at the
  // same time: one wait for the database before the model is asked instead of three
  const uid = ev.source.userId;
  const lists = ev.type === 'message' ? early(env, () => readLists(env, uid)) : null;
  lists?.catch(() => {});  // handled where it's awaited
  const [known, recurring] = await early(env, () => Promise.all([getUser(env, uid), all(env, 'SELECT * FROM recurring WHERE user_id = ?', uid)]));
  const u = known || await getUser(env, uid, true);
  await applyRecurring(env, u, recurring);
  later.push(() => ensureMenu(env, origin, u));
  if (ev.type === 'follow') {
    return [flex('สวัสดีจ้ะหลาน ป้าคีนจะช่วยจดรายรับรายจ่ายให้เอง', [bubble('สวัสดีจ้ะหลาน', 'ป้าคีนจะช่วยจดรายรับรายจ่ายให้เอง', [T(HELP, {size: 'sm', color: INK})],
      [{type: 'uri', label: 'เปิดแอป', uri: await appUrl(env, origin, u.id)}], character(origin, 'hello', '80px'))])];
  }
  if (ev.type === 'postback') {
    if (ev.postback.data === 'sum') return [await summaryMsg(env, origin, u)];
    if (ev.postback.data === 'report') return [await reportMsg(env, origin, u)];
    const reply = await postback(env, origin, u, ev.postback.data);
    return [typeof reply === 'string' ? textMsg(reply) : reply].flat();
  }
  if (ev.type !== 'message') return [];
  let parts;
  if (m.type === 'text') {
    const text = m.text.trim();
    if (text.startsWith('สรุป')) return [await summaryMsg(env, origin, u)];
    if (/^รายงาน(ประจำเดือน|เดือนนี้|เดือนก่อน)?$/.test(text)) return [await reportMsg(env, origin, u, {'รายงานเดือนนี้': 0, 'รายงานเดือนก่อน': -1}[text])];
    if (text === 'แอป' || text === 'เปิดแอป') {
      return [flex('เปิดแอปป้าคีน', [bubble('ป้าคีน', 'ดูสรุป กราฟ งบ และแก้ไขรายการ', [T('ลิงก์นี้เป็นของหลานคนเดียว อย่าส่งต่อให้ใครนะจ๊ะ', {size: 'sm'})],
        [{type: 'uri', label: 'เปิดแอป', uri: await appUrl(env, origin, u.id)}], character(origin, 'smug', '72px'))])];
    }
    if (text === 'ลบ') {
      const last = await q(env, 'SELECT id FROM entries WHERE user_id = ? ORDER BY id DESC LIMIT 1', u.id).first();
      return [textMsg(last ? await postback(env, origin, u, `del:${last.id}`) : 'ไม่มีรายการให้ลบจ้ะ')];
    }
    // right after a slip, the next message is its name; after a big bank alert's name, it is the user's share
    const slip = pendingOf(u);
    if (slip && slip.named && !(slip.share && !slip.shared) && !slip.filed) {  // the category question: a typed category name
      const c = await q(env, 'SELECT id FROM categories WHERE user_id = ? AND name = ? COLLATE NOCASE', u.id, text).first();
      if (c && await setCategory(env, u, slip, c.id)) return await nextStep(env, origin, u, {filed: true});
    }
    // While waiting for a bill no question has been shown, so a message counts as an answer only if it reads like one:
    // a name without an amount, or just a number for the share. "กาแฟ 60" is a new entry, as usual.
    const share = Number(text.replace(/[,฿\s]|บาท/g, ''));
    if (slip && slip.named && slip.share && !slip.shared && !(slip.wait && !(share > 0))) {
      const n = share;
      if (!(n > 0)) return [{...textMsg(`พิมพ์เป็นตัวเลขนะจ๊ะ เช่น ${Math.round(slip.amount / 2)} หรือเลือกด้านล่าง`), quickReply: (await askShare(env, origin, u, slip)).quickReply}];
      await setShare(env, u, slip, n);
      return await nextStep(env, origin, u, {shared: true});
    }
    if (slip && !slip.named && !(slip.wait && /\d\s*(บาท|฿)?$/.test(text))) {
      await env.DB.batch(slip.ids.map(id => q(env, 'UPDATE entries SET note = ? WHERE id = ? AND user_id = ?', text.slice(0, 100), id, u.id)));
      await categoriseByName(env, u, slip.ids[0], text.slice(0, 100));
      if (slip.shown) await rememberName(env, u, slip.shown, text.slice(0, 100));
      return await nextStep(env, origin, u, {named: true});
    }
    parts = [{text}];
  } else if (media) {
    const r = await download;
    const bytes = new Uint8Array(await r.arrayBuffer());
    console.log(JSON.stringify({downloaded: m.type, kb: Math.round(bytes.length / 1024), ms: Date.now() - t0}));
    // ponytail: inline upload, capped for the free plan's CPU limit; use Gemini's Files API if bigger files matter
    if (bytes.length > 4_000_000) return [textMsg('ไฟล์ใหญ่เกินไปจ้ะ ส่งไฟล์ที่เล็กกว่า 4 MB นะ')];
    const mime = {audio: 'audio/mp4', file: 'application/pdf'}[m.type] || (r.headers.get('Content-Type') || 'image/jpeg').split(';')[0];
    parts = [{inline_data: {mime_type: mime, data: toBase64(bytes)}}, {text: 'จดรายการจากไฟล์นี้'}];
  } else {
    return [textMsg(HELP)];
  }
  let [cats, chans] = await lists;
  if (!cats.length) [cats, chans] = await readLists(env, u.id);  // a user getUser has only just added had none yet
  const saved = await record(env, u, parts, cats, chans, {auto: m.type === 'image'});
  console.log(JSON.stringify({recorded: m.type, entries: saved.length, ms: Date.now() - t0}));
  if (saved.length === 1 && saved[0].dup) return [textMsg('สลิปนี้ป้าจดไว้แล้วจ้ะ'), await entryCard(env, origin, u, saved[0].id)];
  if (m.type === 'image' && saved.length === 1) {  // a slip: paid in cash unless it was paid another way last time; ask the name (unless it went to a shop), then show the card
    const e = saved[0];
    let cash = e.kind === 'expense' && (chans.find(c => c.id === e.channel_id) || chans.find(c => c.type === 'cash'));
    if (e.kind === 'expense' && !cash) cash = {id: (await q(env, "INSERT INTO channels (user_id, name, type) VALUES (?, 'เงินสด', 'cash')", u.id).run()).meta.last_row_id};
    const paid = q(env, 'UPDATE entries SET channel_id = ? WHERE id = ? AND user_id = ?', cash ? cash.id : null, e.id, u.id).run();
    const named = ['business', 'unclear'].includes(e.party) && e.note;
    // a clear shop or restaurant name is name enough, and so is one the user has already said is right
    if (named && (e.renamed || settings(u).names?.[e.note] === e.note || (e.party === 'business' && !vagueName(e.note)))) {
      await Promise.all([paid, pendingOf(u) && saveSettings(env, u, {pending: null})]);  // an earlier slip's question would take the next message
      return Promise.all([entryCard(env, origin, u, e.id), askChannel(env, u, [e.id])]).then(msgs => msgs.flat());
    }
    const p = {ids: [e.id], until: Date.now() + 10 * 60e3, ...(named ? {shown: e.note} : {})};
    const [ask] = await Promise.all([askName(env, origin, u, p), saveSettings(env, u, {pending: p}), paid]);
    return [ask];
  }
  return saved.length ? confirm(env, origin, u, saved) : [textMsg(HELP)];
}

async function webhook(request, env, ctx) {
  const body = await request.arrayBuffer();
  if (!await validSignature(env, body, request.headers.get('X-Line-Signature') || '')) return new Response(null, {status: 403});
  const origin = new URL(request.url).origin;
  // answer LINE first; the model call can take a few seconds (the platform allows ~30s of work after the response)
  ctx.waitUntil((async () => {
    for (const ev of JSON.parse(new TextDecoder().decode(body)).events || []) {
      if (ev.source?.type !== 'user') continue;  // 1:1 chats only, never read group conversations
      try {
        const dots = ev.type === 'message' ? lineApi(env, '/v2/bot/chat/loading/start', {chatId: ev.source.userId, loadingSeconds: 20}).catch(() => {}) : null;
        let msgs;
        const later = [];
        try {
          msgs = await handleEvent(env, origin, ev, later);
        } catch (e) {
          console.error(e);
          msgs = [textMsg(e.status === 429 ? QUOTA : e.status === 503 ? BUSY : FAIL)];
        }
        await dots;
        if (msgs.length && ev.replyToken) {
          await lineApi(env, '/v2/bot/message/reply', {replyToken: ev.replyToken, messages: msgs.slice(0, 5)}).catch(async e => {
            // LINE rejected the layout: still answer, as plain text built from each message's summary
            if (e.status !== 400) throw e;
            console.error(e);
            await lineApi(env, '/v2/bot/message/reply', {replyToken: ev.replyToken, messages: [textMsg(msgs.map(m => m.altText || m.text).join('\n'))]});
          });
        }
        for (const job of later) await job().catch(console.error);
      } catch (e) {
        console.error(e);
      }
    }
  })());
  return new Response(null, {status: 200});
}

// Marks a once-a-period or once-a-day message as sent, in the database itself, and says whether this run was the one that
// did: two runs of the scheduled job at once (a slow one and the next) read the same settings, and would both send it.
const claim = async (env, u, key, value) => (await q(env, `UPDATE users SET settings = json_set(settings, '$.${key}', ?)
  WHERE id = ? AND json_extract(settings, '$.${key}') IS NOT ?`, value, u.id, value).run()).meta.changes > 0;  // key: from this file

async function remind(env) {
  for (const u of await all(env, 'SELECT * FROM users')) {
    // a new menu version reaches every user within one run, without waiting for them to message the bot
    const origin = settings(u).menu_origin || env.APP_ORIGIN;
    if (origin) await ensureMenu(env, origin, u).catch(console.error);
    if (origin && settings(u).alert_retry?.length) await retryAlerts(env, origin, u).catch(console.error);
    if (origin && settings(u).pending?.wait) await checkBillWait(env, origin, u).catch(console.error);
    const s = settings(u), now = localNow(s), today = now.slice(0, 10);
    // the first days of a new period (in case a run is missed), at the reminder time or else 09:00: last period's report
    const c = cycleOf(s);
    if (origin && s.report && today <= addDays(c.from, 2) && (today > c.from || now.slice(11) >= (s.remind || '09:00')) && s.last_report !== c.from && await claim(env, u, 'last_report', c.from)) {
      if (await hasEntries(env, u, cycleOf(s, -1))) await lineApi(env, '/v2/bot/message/push', {to: u.id, messages: [await reportMsg(env, origin, u, -1)]}).catch(console.error);
    }
    // this job runs on the 5-minute marks and the day's last is 23:55: a reminder set for after it would never come round
    if (!s.remind || now.slice(11) < (s.remind > '23:55' ? '23:55' : s.remind) || s.last_remind === today || !await claim(env, u, 'last_remind', today)) continue;
    if (!await hasEntries(env, u, {from: today, to: today})) {
      await lineApi(env, '/v2/bot/message/push', {to: u.id, messages: [textMsg('วันนี้จดรายรับรายจ่ายหรือยังจ๊ะหลาน พิมพ์มาบอกป้าได้เลย')]}).catch(console.error);
    }
  }
}

// ---------- web app API ----------

class Bad extends Error {}
const need = ok => { if (!ok) throw new Bad(); };
const num = v => { need(['number', 'string'].includes(typeof v) && v !== ''); return Math.round(Number(v) * 100) / 100; };
const vAmount = v => { v = num(v); need(v > 0 && v < 1e12); return v; };
const vChoice = (...options) => v => { need(options.includes(v)); return v; };
const vName = v => { need(typeof v === 'string' && v.trim()); return v.trim().slice(0, 40); };
const vNote = v => String(v ?? '').trim().slice(0, 100);
const vInt = v => { v = Number(v); need(Number.isInteger(v)); return v; };
const vId = v => v == null || v === '' ? null : vInt(v);
const vTs = v => { need(validTs(v)); return v; };
// the lower bound caps the catch-up loop in applyRecurring
const vStart = v => { need(validDate(v) && v >= addDays(iso(new Date()), -366)); return v; };
const vBool = v => { need(typeof v === 'boolean'); return v; };
const vDay = v => { v = vInt(v); need(v >= 1 && v <= 31); return v; };
const vTz = v => { try { new Intl.DateTimeFormat('en-US', {timeZone: v}); } catch { need(false); } need(typeof v === 'string'); return v; };
// Bill Splitter's private link (Me → ป้าคีน), or '' for none; only ever read from BILLS_ORIGIN (billsFeed)
const vBills = v => { need(typeof v === 'string' && (v === '' || /^https?:\/\/[\w.:-]+\/api\/feed\/[\w-]{43}$/.test(v.trim()))); return v.trim(); };
const vRemind = v => { need(v === '' || /^([01]\d|2[0-3]):[0-5]\d$/.test(v)); return v; };

const vColor = v => { need(typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)); return v; };
const vEmoji = v => { need(typeof v === 'string' && v.length <= 16 && /^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f]*$/u.test(v)); return v; };
const vKind = vChoice('expense', 'income');
const ENTRY = {kind: vKind, amount: vAmount, category_id: vId, note: vNote, channel_id: vId};
// table -> [writable columns and their validators, columns required on insert]
const TABLES = {
  entries: [{...ENTRY, ts: vTs}, ['ts', 'kind', 'amount']],
  categories: [{kind: vKind, name: vName, sort: vInt, color: vColor, emoji: vEmoji}, ['kind', 'name']],
  channels: [{name: vName, type: vChoice('cash', 'card', 'other')}, ['name']],
  recurring: [{...ENTRY, freq: vChoice('daily', 'weekly', 'monthly'), start: vStart}, ['kind', 'amount', 'freq', 'start']],
};
const SETTINGS = {
  memory: vBool, track_channel: vBool, theme: vChoice('auto', 'light', 'dark'), confirm: vChoice('card', 'text'), remind: vRemind, lang: vChoice('th', 'en'),
  currency: v => vName(v).slice(0, 3), tz: vTz, cycle_day: vDay, report: vBool, bills: vBills,
};
const validated = (rules, body) => Object.fromEntries(Object.entries(body).filter(([k]) => Object.hasOwn(rules, k)).map(([k, v]) => [k, rules[k](v)]));

// Everything the web app shows, in one trip to the database.
async function readState(env, uid) {
  const rows = (table, order = 'id') => q(env, `SELECT * FROM ${table} WHERE user_id = ? ORDER BY ${order}`, uid);
  // ponytail: ships every entry and the browser does the maths; paginate once a user passes ~20k rows
  return (await env.DB.batch([rows('categories', 'sort, id'), rows('channels'), rows('recurring'), rows('entries', 'ts DESC, id DESC')])).map(r => r.results);
}

// The whole web API. Throws Bad on a bad request. state: readState() already under way, for /api/state.
async function api(env, u, method, path, body, state) {
  need(body && typeof body === 'object' && !Array.isArray(body));
  const uid = u.id;
  if (method === 'GET' && path.join('/') === 'state') {
    let [categories, channels, recurring, entries] = await (state || readState(env, uid));
    if (await applyRecurring(env, u, recurring)) [categories, channels, recurring, entries] = await readState(env, uid);
    return {user: {name: u.name, picture: u.picture}, settings: settings(u), categories, channels, recurring, entries};
  }
  if (method === 'POST' && path.join('/') === 'notify-key') {  // a new link for the Shortcut; the old one stops working
    const notify_key = `${uid}.${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
    await writeSettings(env, uid, {notify_key});
    return {notify_key};
  }
  if (method === 'PUT' && path.join('/') === 'settings') {
    await writeSettings(env, uid, validated(SETTINGS, body));
    return {};
  }
  const [table, id, ...extra] = path;
  need(Object.hasOwn(TABLES, table) && !extra.length);
  const [columns, required] = TABLES[table];
  const vals = validated(columns, body), keys = Object.keys(vals);
  // a category or channel id must be one of the user's own; another user's would put its name on this user's LINE cards
  await Promise.all([['category_id', 'categories'], ['channel_id', 'channels']].map(async ([key, owner]) => {
    if (vals[key] != null) need(await q(env, `SELECT 1 FROM ${owner} WHERE id = ? AND user_id = ?`, vals[key], uid).first());
  }));
  // Several entries at once, for the app's select mode: one request and one statement however many are chosen (the ids
  // go to the database as one JSON list). `delete: true` removes them; otherwise the columns given are set on each.
  if (method === 'POST' && table === 'entries' && id === 'bulk') {
    const gone = body.delete === true;
    need(Array.isArray(body.ids) && body.ids.length && (gone || keys.length));
    await q(env, `${gone ? 'DELETE FROM entries' : `UPDATE entries SET ${keys.map(k => k + ' = ?').join(', ')}`} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
      ...(gone ? [] : Object.values(vals)), uid, JSON.stringify(body.ids.map(vInt))).run();
    return {};
  }
  if (method === 'POST' && id === undefined) {
    need(required.every(k => k in vals));
    if (table === 'channels') need((await q(env, 'SELECT COUNT(*) AS n FROM channels WHERE user_id = ?', uid).first()).n < 10);
    const {meta} = await q(env, `INSERT INTO ${table} (user_id, ${keys.join(', ')}) VALUES (?${', ?'.repeat(keys.length)})`, uid, ...Object.values(vals)).run();
    return {id: meta.last_row_id};
  }
  if (method === 'PUT' && id !== undefined && keys.length) {
    // renaming a slip's or alert's entry teaches its shop's name, as an answer in LINE does: the same name twice, then always
    const was = table === 'entries' && vals.note && await q(env, 'SELECT note, shop FROM entries WHERE id = ? AND user_id = ?', vInt(id), uid).first();
    await q(env, `UPDATE ${table} SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ? AND user_id = ?`, ...Object.values(vals), vInt(id), uid).run();
    if (was?.shop && vals.note !== was.note) await rememberName(env, u, was.shop, vals.note);
    return {};
  }
  if (method === 'DELETE' && id !== undefined) {
    await q(env, `DELETE FROM ${table} WHERE id = ? AND user_id = ?`, vInt(id), uid).run();
    return {};
  }
  if (method === 'DELETE' && table === 'entries') {
    await q(env, 'DELETE FROM entries WHERE user_id = ?', uid).run();
    return {};
  }
  need(false);
}

// An iPhone Shortcut sends LINE notifications here (ตั้งค่า → จดจากแจ้งเตือน), so a bank's payment alert is recorded
// without opening anything. Only text that mentions money goes on to the model, which records a bank, card or wallet
// alert of money spent and ignores the rest, money received included. The answer is plain text for the Shortcut to show as a notification.
const NOTIFY = ' This is the text of a phone notification, forwarded automatically. Record it only if it is a bank, credit card '
  + 'or e-wallet alert about money the user spent or sent out (a payment, card charge, transfer out or top-up); '
  + 'money received (เงินเข้า, a transfer in) is returned with kind \'income\' so it can be reported, and is not recorded; '
  + 'but a credit card alert (KTC, UOB and other cards: a card number, a merchant, an amount) is always a charge, kind \'expense\', '
  + 'even when it is headed รายการเงินเข้า, as KTC heads its card payments; '
  + 'a text saying that money left an account (จากบัญชี, โอนเงิน, ถอนเงิน, ชำระเงิน) or that a card was used (มีการใช้บัตร, บัตรเสริม) is always such an alert, '
  + 'even when it is short, cut off or names no payee: then `note` is \'\' and `party` is \'unknown\'; '
  + 'return an empty list for anything else, such as a chat, a promotion, a balance-only message or an OTP. '
  + '`note` is the payee or payer as shown (a shop without its branch, city or country), otherwise what the alert calls the transaction. '
  + 'If it says an earlier card payment was voided or cancelled, return that one payment with `cancel` true. '
  + 'Return an empty list for a declined payment, a statement or bill reminder, cashback, a refund, points or a promotion.';
// The model sometimes calls a real payment's alert nothing, above all LINE's banners, which cut a bank's message short and may
// name no payee; the payment was then lost without a word. If the text itself says money was spent, this is its entry: the
// amount with no name, so ป้าคีน asks in LINE what it was (and ไม่ต้องจด takes it out if it was nothing).
const SPENT = /จากบัญชี|บัตรเสริม|มีการใช้|ใช้จ่าย|ใช้บัตร|ชำระ|จ่าย|โอนเงิน|ถอนเงิน|spent|paid|payment|purchase/i;
const NOT_SPENT = /OTP|รหัส|ไม่สำเร็จ|ปฏิเสธ|ยกเลิก|declined|void|cancel|คืนเงิน|เงินคืน|refund|cashback|เงินเข้าบัญชี|รับโอน|ใบแจ้งยอด|ครบกำหนด|กำหนดชำระ|ขั้นต่ำ|statement|\bdue\b|โปรโมชั่น|ส่วนลด|รับสิทธิ์|รับฟรี/i;
function missedAlert(text) {
  if (!SPENT.test(text) || NOT_SPENT.test(text)) return;
  for (const m of text.matchAll(/(?:฿|THB|บาท)\s*(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s*(?:บาท|฿|THB|baht)/gi)) {
    const amount = Number((m[1] || m[2]).replaceAll(',', ''));
    // what is left in the account or on the card isn't what was spent
    if (amount > 0 && !/(คงเหลือ|วงเงิน|balance|available)[^\d]*$/i.test(text.slice(0, m.index))) return {kind: 'expense', amount, note: '', party: 'unknown'};
  }
}
// Which payment channel an alert's bank stands for: KBank (money out of the account) is เงินสด, a card is its own channel.
// The bank's name decides; without one, wording only that bank's alerts use. An unknown bank gives nothing, and is asked about.
const cashChannel = c => c.type === 'cash', KTC = c => /KTC/i.test(c.name), UOB = c => /UOB/i.test(c.name);
const BANKS = [[/KBank|\bK ?PLUS|กสิกร/i, cashChannel], [/\bKTC|เคทีซี/i, KTC], [/\bUOB|ยูโอบี/i, UOB], [/จากบัญชี|โอน\/ถอน/, cashChannel], [/บัตรเสริม/, KTC]];
const bankChannel = (text, chans) => chans.find(BANKS.find(([name]) => name.test(text))?.[1] || (() => false));
// A payment whose payee isn't clearly a shop is asked about in LINE, as a slip's is: the user's next message names it.
// One over SHARE_FROM is also asked how much of it was the user's own, and one that landed in อื่นๆ its category.
// It is a push message (there is no chat to reply in), so only when unsure; a failed push just leaves the name as shown.
// Returns 'asked' (a question went), 'wait' (waiting for a bill, see below), 'bill' (a bill answered it) or false.
async function askAboutAlert(env, origin, u, e) {
  const named = ['business', 'unclear'].includes(e.party) && e.note;
  const clear = named && (e.renamed || settings(u).names?.[e.note] === e.note || (e.party === 'business' && !vagueName(e.note)));
  const share = e.kind === 'expense' && e.amount > SHARE_FROM;
  if (clear && !share && !await unsureCategory(env, u, e.id)) return false;
  const p = {ids: [e.id], until: Date.now() + 60 * 60e3, alert: true, amount: e.amount, named: clear, share, ...(e.paid ? {paid: true} : {}), ...(named ? {shown: e.note} : {})};
  // A payment over SHARE_FROM (the one the share is asked about) may be a bill split in Bill Splitter, which answers the
  // name and the share: if one matching it is there, it is used straight away; if not, ป้าคีน waits for one
  // (checkBillWait, on the scheduled runs) before asking. Meanwhile the question is open as usual, so the user can still
  // answer by typing, which ends the wait. A smaller payment isn't looked up: its questions go at once.
  if (share && billsFeed(env, settings(u))) {
    const bill = await findBill(env, u, e.amount).catch(err => (console.error(err), null));
    await saveSettings(env, u, {pending: bill ? p : {...p, wait: Date.now() + billWait(env), until: Date.now() + billWait(env) + 60 * 60e3}});
    if (bill) return await applyBill(env, origin, u, bill) && 'bill';
    await lineApi(env, '/v2/bot/message/push', {to: u.id, messages: [await askBillWait(env, origin, u, p)]}).catch(console.error);  // says it waits
    return 'wait';
  }
  const ask = await nextStep(env, origin, u, {}, p);  // the first open question: name, share or category
  return lineApi(env, '/v2/bot/message/push', {to: u.id, messages: ask}).then(() => 'asked', err => (console.error(err), false));
}

// ---------- Bill Splitter (billsplitter-th): the bill the user split for a payment ----------
// With the private link from Bill Splitter's Me page (settings.bills), a bank alert whose name or share ป้าคีน would
// ask about is matched to the bill made there for it: the same amount paid at the shop (to ฿1), made in the last
// 3 hours and not matched before. The bill gives the entry its name and the user's own share, and the category comes
// from the bill's name and items; one still unsure is asked about. Then the saved card is sent.
const BILLS_ORIGIN = 'https://billsplitter-th.vercel.app';
const billWait = env => Number(env.BILL_WAIT_MS) || 20 * 60e3;  // how long to wait for a bill before asking
const billsFeed = (env, s) => typeof s.bills === 'string' && s.bills.startsWith(`${env.BILLS_ORIGIN || BILLS_ORIGIN}/api/feed/`) ? s.bills : null;
async function findBill(env, u, amount) {
  const s = settings(u), link = billsFeed(env, s);
  if (!link) return null;
  const {bills = []} = await (await call(`${link}?since=${Date.now() - 3 * 3600e3}`, {signal: AbortSignal.timeout(5000)})).json();
  return bills.find(b => !(s.bills_used || []).includes(b.id) && Math.abs(b.paid / 100 - amount) <= 1) || null;
}
// Fill the pending alert's entry from its bill, then go on: its category if still unsure, else the saved card.
async function applyBill(env, origin, u, bill) {
  const p = settings(u).pending, id = p.ids[0], note = String(bill.title || '').trim().slice(0, 100), mine = Math.round(bill.mine) / 100;
  const amount = mine > 0 && mine < p.amount ? mine : p.amount;  // the user's own share; never more than they paid
  await q(env, `UPDATE entries SET amount = ?${note ? ', note = ?' : ''} WHERE id = ? AND user_id = ?`, amount, ...(note ? [note] : []), id, u.id).run();
  if (note) await categoriseByName(env, u, id, note, (bill.items || []).slice(0, 15).join(', '));
  await saveSettings(env, u, {bills_used: [...(settings(u).bills_used || []), bill.id].slice(-30)});
  const msgs = await nextStep(env, origin, u, {named: true, shared: true, amount});
  return lineApi(env, '/v2/bot/message/push', {to: u.id, messages: msgs}).then(() => true, err => (console.error(err), false));
}
// On each scheduled run: the alert waiting for its bill gets it, or once the wait is over, the questions.
async function checkBillWait(env, origin, u) {
  const p = pendingOf(u);
  if (!p?.wait) return;
  const bill = await findBill(env, u, p.amount).catch(err => (console.error(err), null));
  if (bill) return applyBill(env, origin, u, bill);
  if (Date.now() < p.wait) return;
  const ask = await nextStep(env, origin, u, {});
  await lineApi(env, '/v2/bot/message/push', {to: u.id, messages: ask}).catch(console.error);
}

// Record one alert's text, then in LINE ask about it if needed, or else show its saved card (after first). Throws when the
// model fails. ctx: the card is sent after the Shortcut has its answer.
async function recordAlert(env, origin, u, text, {ctx, first} = {}) {
  const [cats, chans] = await readLists(env, u.id), bank = settings(u).track_channel && bankChannel(text, chans);
  const saved = await record(env, u, [{text}], cats, chans, {extra: NOTIFY, auto: true, spendOnly: true, missed: missedAlert(text), bank});
  // nothing recorded: which kind of text it was, never the text itself
  console.log(JSON.stringify({notify: saved.length, bank: bank?.name, ...(saved.length ? {} : {spent: SPENT.test(text), not_spent: NOT_SPENT.test(text), chars: text.length})}));
  const fresh = saved.filter(e => e.id && !e.dup && !('cancelled' in e));
  const asked = fresh.length === 1 && await askAboutAlert(env, origin, u, fresh[0]);
  if (fresh.length && !asked) {
    const sent = pushSaved(env, origin, u, fresh.map(e => e.id), {first, ask: !bank}).catch(console.error);
    ctx ? ctx.waitUntil(sent) : await sent;
  }
  return {saved, asked};
}
// Alerts the model was too busy for, tried again on each scheduled run; given up after 6 hours. A payment recorded this
// way is told in LINE (the Shortcut showed "try again" at the time), unless a question about it already went.
async function retryAlerts(env, origin, u) {
  const left = [];
  for (const a of settings(u).alert_retry) {
    try {
      await recordAlert(env, origin, u, a.text, {first: [textMsg('ป้าจดแจ้งเตือนที่ค้างไว้ให้แล้วจ้ะ')]});
    } catch (e) {
      console.error(e);
      if (Date.now() - a.at < 6 * 3600e3) left.push(a);
    }
  }
  await saveSettings(env, u, {alert_retry: left});
}

async function notify(request, env, url, ctx) {
  const key = url.searchParams.get('k') || (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  const u = request.method === 'POST' && key.includes('.') && await early(env, () => getUser(env, key.slice(0, key.lastIndexOf('.'))));
  const s = u && settings(u), a = enc.encode(s?.notify_key || ''), b = enc.encode(key);
  if (!a.length || a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) {
    return new Response('ลิงก์ไม่ถูกต้อง คัดลอกใหม่จากแอปป้าคีน → ตั้งค่า', {status: 401});
  }
  const raw = await request.text();
  let text = raw;
  try { text = JSON.parse(raw).text ?? raw; } catch { text = new URLSearchParams(raw).get('text') ?? raw; }
  text = String(text).trim().slice(0, 1000);
  const say = (msg, status = 200) => new Response(msg, {status, headers: {'Content-Type': 'text/plain; charset=utf-8'}});
  // everything else (a friend's chat) never leaves this worker
  // nothing recorded: an empty answer, so the Shortcut's "If Contents of URL has any value" stays quiet
  if (!/\d/.test(text) || !/บาท|฿|THB|baht/i.test(text)) return say('');
  // the same alert can come twice; an exact repeat within 10 minutes is skipped (only its hash is kept)
  const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  if (s.last_notify?.hash === hash && Date.now() - s.last_notify.at < 10 * 60e3) return say('รายการนี้จดไปแล้ว');
  const noted = saveSettings(env, u, {last_notify: {hash, at: Date.now()}}).catch(console.error);  // saved while the alert is read
  let saved, asked;
  try {
    [{saved, asked}] = await Promise.all([recordAlert(env, url.origin, u, text, {ctx}), noted]);
  } catch (e) {
    await noted;
    console.error(e);
    if (![429, 503].includes(e.status)) return say(FAIL, 503);
    // the model is busy: the alert is kept and the scheduled job tries it again, so the payment isn't lost
    await saveSettings(env, u, {alert_retry: [...(s.alert_retry || []), {text, at: Date.now()}].slice(-10)});
    return say('ตอนนี้ AI ไม่ว่างจ้ะ ป้าเก็บแจ้งเตือนนี้ไว้ จะลองจดให้อีกครั้งในไม่กี่นาทีนะ');
  }
  if (asked === 'bill') {  // the bill changed the entry's name, amount and category: say it as it is now
    const now = await q(env, 'SELECT e.note, e.amount, c.name AS category FROM entries e LEFT JOIN categories c ON c.id = e.category_id WHERE e.id = ? AND e.user_id = ?', saved.find(e => e.id).id, u.id).first();
    if (now) Object.assign(saved.find(e => e.id), {...now, category: now.category ?? 'อื่นๆ'});
  }
  const line = e => `${e.kind === 'expense' ? '-' : '+'}${money(s, e.amount)} ${e.note}`;
  // money received is only named ("เงินเข้า ฿500"), never recorded: just money out is
  return say(saved.map(e => e.received ? `เงินเข้า ${money(s, e.amount)}` : e.over ? `ไม่จด ${money(s, e.amount)} (เกิน ${money(s, ALERT_MAX)})` : e.cancelled ? `ป้าลบรายการที่ยกเลิกแล้ว: ${line(e)}` : 'cancelled' in e ? `แจ้งยกเลิก ${money(s, e.amount)} แต่ไม่พบรายการเดิม`
    : e.dup ? `รายการนี้จดไปแล้ว: ${line(e)}` : `ป้าจดแล้ว: ${line(e)} (${e.category})${{asked: ' · ป้าถามต่อใน LINE นะ', bill: ' · จากบิลใน Bill Splitter ดูใน LINE ได้เลย',
      wait: ` · ป้ารอดูบิลใน Bill Splitter ${Math.max(1, Math.round(billWait(env) / 6e4))} นาที จะบอกเองก็พิมพ์ใน LINE ได้เลย`}[asked] || ''}`).join('\n'));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // without the secrets, signatures and app links would be signed with a guessable key
    if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN || !env.GEMINI_API_KEY) return new Response('secrets not set', {status: 503});
    // the webhook answers LINE and starts the typing dots first, and checks the schema before its own work
    if (request.method === 'POST' && url.pathname === '/webhook') return webhook(request, env, ctx);
    if (!url.pathname.startsWith('/api/')) return new Response('not found', {status: 404});
    if (url.pathname === '/api/notify') return notify(request, env, url, ctx);
    const uid = await checkToken(env, (request.headers.get('Authorization') || '').replace(/^Bearer /, ''));
    // opening the app reads its data alongside the user: one wait for the database instead of two
    const state = uid && request.method === 'GET' && url.pathname === '/api/state' ? early(env, () => readState(env, uid)) : null;
    state?.catch(() => {});  // handled in api()
    const u = uid && await early(env, () => getUser(env, uid));
    if (!u) return new Response(null, {status: 401});
    // opening the app also refreshes the chat menu, so it does not depend on the user sending a message
    if (url.pathname === '/api/state') ctx.waitUntil(ensureMenu(env, url.origin, {...u}).catch(console.error));
    try {
      const text = await request.text();
      need(text.length < 1_000_000);
      const body = text ? JSON.parse(text) : {};
      const answer = await api(env, u, request.method, url.pathname.slice(5).split('/'), body, state);
      // an entry added in the web app shows its card in LINE too, and asks how it was paid unless that was picked in the app
      if (request.method === 'POST' && url.pathname === '/api/entries') ctx.waitUntil(pushSaved(env, url.origin, u, [answer.id], {ask: body.channel_id == null}).catch(console.error));
      return Response.json(answer);
    } catch (e) {
      if (e instanceof Bad || e instanceof SyntaxError) return new Response(null, {status: 400});
      throw e;
    }
  },

  async scheduled(event, env, ctx) {
    await init(env);
    ctx.waitUntil(remind(env));
  },
};
