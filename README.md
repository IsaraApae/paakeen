# ป้าคีน

[![CI](https://github.com/IsaraApae/paakeen/actions/workflows/ci.yml/badge.svg)](https://github.com/IsaraApae/paakeen/actions/workflows/ci.yml)

A LINE chatbot that records income and expenses, with a web app for summaries and charts. Type "กาแฟ 60", or send a slip, a voice note or a PDF, and ป้าคีน records it. Everything runs on free tiers: Cloudflare Workers with a D1 database, and Gemini's free API.

<p>
  <img src="docs/summary.jpg" width="400" alt="สรุป, light and dark">
  <img src="docs/report.jpg" width="400" alt="รายงานประจำเดือน, light and dark">
</p>
<p>
  <img src="docs/analysis-daily.jpg" width="400" alt="วิเคราะห์ รายวัน, light and dark">
</p>

## รายงานประจำเดือน

Every period gets a report: รวมรายจ่าย, รายรับทั้งหมด, เหลือเก็บ • อัตราการเก็บออม, เงินหมดไปกับอะไร and บทวิเคราะห์. The analysis compares the savings rate with a 20% goal and spending with the period before, and points out the biggest category, the one that grew most, and things bought again and again.

<p>
  <img src="docs/line-report.jpg" width="200" alt="The report card in LINE">
  <img src="docs/report-analysis.jpg" width="400" alt="บทวิเคราะห์ in the web app, light and dark">
</p>

## In the LINE chat

The cards and the chat menu are drawn in the web app's style: its white cards, grey boxes, category badges and red buttons, and the menu carries the app's own + button, rows and menu bar, at the size they have in the app. Cards also carry a hamster with a mood to match, from all 16 in the pack: writing an entry down (shocked at ฿1,000 or more), overjoyed at income, suspicious of an unclear shop name, cheeky when asking what a payment was for, weighing up a category, hugging a little one when asking about your share, calm while waiting for a Bill Splitter bill, smug or crying over the month, and so on. The web app stays plain, without the hamster.

<p>
  <img src="docs/line-cards.jpg" width="200" alt="LINE cards: a slip question and saved entries">
  <img src="docs/characters.png" width="420" alt="The sixteen hamsters">
</p>
<p>
  <img src="public/menu.jpg" width="420" alt="The chat menu: จดรายการ, สรุปในแชต, วิธีใช้ and the app's five tabs">
</p>

The hamsters are from [silly hamsters](https://store.line.me/stickershop/product/31413469/en) by shiba. Characters © shiba, used with permission.

- **Type an entry:** "กาแฟ 60", "ข้าว 50 น้ำ 20" (several items in one message) or "เงินเดือน 30000". The bot sorts each item into one of your categories.
- **Send a slip, voice note or PDF.** For a slip, ป้าคีน records the amount as cash (or as that name was paid last time, when payment channels are tracked) and shows the saved card. A slip paid to a clearly named shop or restaurant keeps that name. One paid to a person, or to a name that doesn't say what the place is (a code like QCS, an abbreviation like ก.กาแฟสด), first asks what it was, then files it into a category based on your answer. Your last answer for that name is offered as a button, and "ใช้ชื่อนี้" keeps the name and stops the question for it. If the category would still be อื่นๆ, ป้าคีน asks which category instead, with your categories as buttons.
- **Saved card:** each entry comes back as a card with a hamster, แก้ไข (opens it in the web app) and ลบ. In settings you can switch to a short text reply instead.
- **Category memory:** a name you've used before goes to the same category as last time.
- **Shop names:** a shop on a slip or a bank alert is recorded without its branch, city or store number: YOSHINOYA(CHAMCHURI SQ is YOSHINOYA, and a card's merchant line STARBUCKS - SIAM PARAGON BANGKOK TH is STARBUCKS. Rename a shop the same way twice in a row (answering ป้าคีน in LINE, or editing the entry in the app) and it comes in under your name from then on, without a question: AFTER YOU renamed อาฟเตอร์ยู twice is อาฟเตอร์ยู the third time. Naming it differently once starts over. A name that may stand for many places, such as a payment service (LINEPAY*PF_LINE MAN) or a merchant code, is still asked about, with your last answer offered as a button.
- **Payment channels (optional):** cash and credit cards. While tracking is on, ป้าคีน asks how every bill was paid, right under its saved card in LINE: typed entries, slips, bank alerts and entries added in the web app. The channel used last time for the same name is filled in already and offered first, and it stays if you skip the question. ป้าคีน doesn't ask when you say the channel in your message ("กาแฟ 60 KTC") or pick it in the app. A bank alert is filed by its bank without asking: KBank is เงินสด, KTC and UOB are the channels with those names. An alert from another bank is asked about.
- **รายงานประจำเดือน:** รวมรายจ่าย, รายรับทั้งหมด, เหลือเก็บ • อัตราการเก็บออม, เงินหมดไปกับอะไร and บทวิเคราะห์. It arrives by itself when a new period starts (at your reminder time, or 09:00; can be turned off in settings).
- **Commands:** "สรุป" for this period's totals, "รายงาน" for the last finished period's report ("รายงานเดือนนี้" for this one, "รายงานเดือนก่อน" for the last), "ลบ" to delete the last entry, "แอป" for a link to the web app.
- **Chat menu:** under the chat, จดรายการ opens a new entry in the web app, สรุปในแชต and วิธีใช้ answer in the chat, and the bar along the bottom opens each of the app's five tabs.
- **Daily reminder:** a message at your chosen time on days with nothing recorded.
- **Recurring entries:** daily, weekly or monthly, added automatically.
- **Bank alerts in LINE, recorded by themselves (iPhone, iOS 27+):** a Shortcuts automation (set up from ตั้งค่า → วิธีตั้งค่า, an English step-by-step page with drawings of each Shortcuts screen) sends each LINE notification to `/api/notify` with the link from ตั้งค่า (one trigger per bank or card, LINE filtered by the account's title such as KBank or KTC, so other chats never leave the phone and iPhone doesn't announce a run for each of them; card alerts sent by SMS are another trigger, Messages filtered by the sender's title such as UOBT; each trigger also has a Message filter for its payment alerts' wording, so money-in and other alerts don't start it: จากบัญชี for KBank Live, บัตรเสริม for a KTC supplementary card, มีการใช้ for UOB; for a LINE trigger the word must be one the notification itself shows, a short summary, not the heading inside the bank's card in the chat, which never matches). KTC heads its card payments รายการเงินเข้า, which ป้าคีน still records as spending. Shops are recorded without their branch: YOSHINOYA(CHAMCHURI SQ is YOSHINOYA). Text without an amount of money stops there and is not kept; the rest goes to Gemini, which records money spent (a bank, card or wallet payment, transfer out or top-up) and ignores chats, promotions, OTPs and declined payments. If the model finds nothing in a text that itself says money was spent (LINE's banners cut a bank's message short), the amount is recorded without a name and ป้าคีน asks in LINE what it was. Money received isn't recorded either; the Shortcut's notification just says "เงินเข้า ฿500". Nor is a payment over ฿5,000 (rent, a transfer to your own account), which it names as "ไม่จด ฿6,000 (เกิน ฿5,000)"; slips and typed entries are recorded at any amount. ป้าคีน then asks in LINE, one question at a time and only when needed: what it was, when the payee isn't clearly a shop (a code, a person, an unknown name); how much was yours, for a payment over ฿500 (buttons for all of it or split 2, 3 or 4 ways, or type an amount), since it may have covered friends too; and which category, when it would otherwise land in อื่นๆ (the categories you use most come first). Each question has a card of its own, so they can't be taken for one another: a coloured badge and a title saying what is asked (🏪 ชื่อร้านไม่ชัด with the name as shown, ✏️ ค่าอะไรจ๊ะ? when there is no name, 👥 แบ่งจ่ายไหม? with the full amount large, 🏷️ หมวดไหนดี? with the entry as it is in อื่นๆ), and the alert or slip it is about, with its time. Every question ends with a ไม่ต้องจด button, which takes that entry out and ends the questions. The category normally comes from the last entry with the same payee when category memory is on, otherwise from the model's guess, so an answer is remembered for that payee next time. With **Bill Splitter** connected (ตั้งค่า → Bill Splitter, the private link from [Bill Splitter](https://github.com/IsaraApae/billsplitter-th)'s Me page; step 5 of วิธีตั้งค่า shows both screens), an alert over ฿500 (the one whose share would be asked about) is first matched to the bill split there for it: the same amount paid at the shop (to ฿1), made in the last 3 hours and not matched before. The bill gives the entry its name and your own share, the category comes from the bill's name and items (asked if still unsure), and the saved card จดรายจ่ายแล้ว arrives in LINE. With no bill yet, ป้าคีน sends a รอบิลก่อนนะ card in LINE (the full amount, a button to open Bill Splitter, and the share buttons to answer straight away instead) and waits up to 20 minutes, checking on each scheduled run, then asks as usual; the Shortcut says it is waiting. An alert of ฿500 or less isn't looked up, so its questions come at once. Meanwhile the question is open, so typing the name (or the share) answers it and ends the wait, while a new entry such as "กาแฟ 60" is still recorded as one. An alert with nothing to ask sends its saved card to LINE instead, so every recorded alert shows up in the chat. An entry added in the web app sends its card too. These questions and cards are push messages, so they count toward the official account's monthly limit (300 on LINE's free plan). A card's void alert removes the matching payment, and a payment already recorded (the same amount and name within 2 hours, such as its slip and then its alert) isn't added twice. The Shortcut also shows what was recorded as a notification.

<p>
  <img src="docs/notify.jpg" width="400" alt="จดจากแจ้งเตือน LINE in ตั้งค่า, with Bill Splitter เชื่อมแล้ว, light and dark">
  <img src="docs/line-questions.jpg" width="200" alt="The questions in LINE: ชื่อร้านไม่ชัด, หมวดไหนดี?, ค่าอะไรจ๊ะ?, แบ่งจ่ายไหม? and รอบิลก่อนนะ (waiting for a Bill Splitter bill), each ending with a ไม่ต้องจด button">
</p>

## Web app

Opened from the chat menu with a personal signed link. No password needed. Opened without a link, the page says what ป้าคีน is and how to get one. Amounts are typed on the app's own number pad, drawn in its light or dark theme, rather than the phone's keyboard.

| Tab | What it shows |
|---|---|
| สรุป | Income, expenses and what's left for the current period (starts on your chosen day of the month), today's spending and how this period's spending compares with the same days of the last one, a link to รายงานประจำเดือน, spending by category, totals per payment channel, latest entries |
| วิเคราะห์ | Six months of income and expense bars (tap a month to open its days); daily bars for spending or income with the daily spending average; spending by category for any month or all time |
| หมวดหมู่ | Add, rename, recolour and reorder categories, and give each one an emoji; set the day each period starts |
| รายการ | Every entry, filtered by type, period and category (only categories used in that period, biggest spend first); select several to recategorise or delete; export to Excel or CSV |
| ตั้งค่า | Category memory, reply style, recurring entries, payment channels and cards, reminder time, the monthly report on or off, theme (light, dark or match device), Thai or English, currency, time zone |

<p>
  <img src="docs/entries.jpg" width="400" alt="รายการ, light and dark">
  <img src="docs/analysis-monthly.jpg" width="400" alt="วิเคราะห์ รายเดือน, light and dark">
</p>
<p>
  <img src="docs/categories.jpg" width="400" alt="หมวดหมู่, light and dark">
  <img src="docs/edit-entry.jpg" width="400" alt="แก้ไขรายการ, light and dark">
</p>

## How it works

- `src/index.js`: one Cloudflare Worker handles the LINE webhook (with signature check), calls Gemini, stores data in D1, serves the web app's API, and runs a cron every 5 minutes for reminders and chat-menu refreshes.
- `public/index.html`: the web app, a single file with no build step. Chart.js and SheetJS load from cdnjs with an integrity hash, so the browser refuses a file that has changed (Chart.js only when there is a link to open, SheetJS only when someone exports to Excel); to update one, change its address and take the new hash from [cdnjs.com](https://cdnjs.com).
- **Gemini:** typed messages, slips, voice notes and PDFs all try the fastest model first. If a model is busy or out of free quota, the next one in the list is used, and if it is slow, the next one is started alongside it. Flash-Lite is listed twice, since a single request can hang while the next one answers in a second. Every failed try is logged with its model, reason and time, and the worker's logs are kept for a few days. A bank alert the models were all too busy for is kept and tried again on each scheduled run for up to 6 hours, then told in LINE once recorded. Both lists are in `wrangler.toml`.
- **Privacy:** only 1:1 chats are read, never group chats. Each user's web app link is signed and expires, and the API only accepts a user's own categories and payment channels. `public/_headers` stops other sites from showing the app in a frame and from receiving its address.
- **Chat menu:** each user has their own, because its tiles carry their signed link. It is rebuilt every 20 days, well before the 45-day link in it runs out. LINE keeps at most 1000 menus for a bot, so a menu that can't be finished (its picture, or giving it to a user who has left LINE) is taken down again and tried an hour later.
- **Reading and reach:** red and green text is at least 4.5:1 against what it sits on in both themes; the light theme writes it in a darker red and green than its buttons. Entries are buttons, and every sheet and dialog carries its heading as its name, so the keyboard and screen readers get to them.
- `public/report.js`: the monthly report's numbers and analysis, one copy used by both the web app and the worker. The analysis is written by rules, so it costs no AI quota.
- `public/categories.js`: the category colours and the built-in categories' emoji, shared the same way, so the LINE cards and the web app always match. Phones keep this file and `report.js` for good, so `index.html` asks for each with its hash (`?v=`); after an edit, `npm run check` says the new one.
- `public/chars/*.png`: the hamsters for the LINE cards, one per mood, all 16 stickers of the pack (© shiba, used with permission). After replacing one, bump `CHAR_VERSION` in `src/index.js`, because LINE caches images by address.
- **Speed:** the tables are indexed per user, so a query reads only that user's rows, which also keeps D1's free daily reads for real use. Reads that don't depend on each other go to D1 together rather than one after another, and the web app asks for its data from the top of the page, so it doesn't wait for the rest of the page first. It draws the page once when it opens, and when Chart.js arrives it draws only the charts, on canvases already sized for them. Recategorising or deleting several chosen entries is one request, however many there are.
- **Logs:** `wrangler.toml` turns on Workers Logs, so errors and each reply's timings can be read in the Cloudflare dashboard for a few days afterwards, not only while `wrangler tail` is running.
- `make-menu.py`: draws the chat menu as `menu-source.svg` on any system, and on macOS also renders it to `public/menu.jpg`; elsewhere, render the SVG with a headless browser (see the script's note). Its tile boxes must match `MENU_TILES` in `src/index.js`, and `MENU_VERSION` there is bumped with every new menu.
- `test.mjs`: an end-to-end check that runs the worker locally against a mock LINE and Gemini (`npm test`).
- `seed.mjs`: fills a local `wrangler dev` with a test user and a few months of sample entries, and prints a link to open the web app as that user (`npm run seed`).
- `check.mjs`: a syntax check of the worker, the scripts and the web app's inline scripts (`npm run check`, which then bundles the worker without deploying).

## Local development

Needs Node.js 20 or newer.

1. `npm install`
2. `cp .dev.vars.example .dev.vars`. Its `dev` values are enough to open the web app locally; put real ones in to talk to LINE and Gemini.
3. `npm run dev` starts the worker on http://localhost:8787 with a local D1 database.
4. In a second terminal, `npm run seed` adds a test user with a few months of entries and prints a link that opens the web app as that user.

`npm run check` and `npm test` also run in CI on every push to main and every pull request. `main` takes changes only through a pull request whose CI is green.

## Settings

| Name | Kind | Set in | What it's for |
|---|---|---|---|
| `LINE_CHANNEL_SECRET` | secret | `wrangler secret put`, or `.dev.vars` locally | checks LINE's webhook signature and signs the web app links |
| `LINE_CHANNEL_ACCESS_TOKEN` | secret | same | calls the LINE Messaging API |
| `GEMINI_API_KEY` | secret | same | calls Gemini |
| `APP_ORIGIN` | variable | `wrangler.toml` | the worker's own address, for the scheduled job, which has no request to read it from |
| `GEMINI_MODEL` | variable | `wrangler.toml` | models tried in order for slips, voice notes and PDFs |
| `GEMINI_FAST_MODEL` | variable | `wrangler.toml` | models tried in order for typed messages |
| `BILLS_ORIGIN`, `BILL_WAIT_MS` | optional | `wrangler.toml` or `.dev.vars` | where Bill Splitter links may point (default `https://billsplitter-th.vercel.app`) and how long to wait for a bill (default 20 minutes); `test.mjs` sets both |
| `LINE_API`, `LINE_DATA_API`, `GEMINI_API` | optional | `.dev.vars` | send those calls to a mock instead of the real APIs; `test.mjs` uses them |

## Run your own

1. Create a LINE Messaging API channel and get a Gemini API key.
2. `npm install`, then `npx wrangler d1 create paakeen`, put the database id in `wrangler.toml`, and set `APP_ORIGIN` to your worker's URL. Change the link-preview image's address (`og:image`, near the top of `public/index.html`) to it as well.
3. `npx wrangler secret put LINE_CHANNEL_SECRET`, then the same for `LINE_CHANNEL_ACCESS_TOKEN` and `GEMINI_API_KEY`.
4. `npm run deploy`, then set the LINE webhook URL to `https://<your worker>/webhook`.

## Security

Found a way into someone else's entries, or around the signed link? Please report it privately: see [SECURITY.md](SECURITY.md).

## License

The code is under the [MIT License](LICENSE). The hamster pictures are not: `public/chars/*.png`, `docs/characters.png` and the hamsters in `docs/line-cards.jpg`, `docs/line-questions.jpg` and `docs/line-report.jpg` are from [silly hamsters](https://store.line.me/stickershop/product/31413469/en) by shiba, © shiba, used here with permission, and may not be reused without shiba's own permission.
