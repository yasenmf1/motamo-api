// Guest PICKUP checkout → Barsy POS (Каравелов 101).
//
// The browser never talks to Barsy directly. It posts a minimal cart here
// ({article_id, amount} only) and this function decides what the order costs:
// it re-fetches the live menu and prices every line server-side. Anything the
// client says about money is ignored.
//
// Orders arrive as an open Barsy account ("сметка") — the owner's staff work
// from that list, and Barsy drives its statuses („Чака одобрение" → „За
// обслужване" → …) from the register's „Режим на одобрение", which their admin
// configures. This is Barsy's „работен сценарий 2".
//
// It uses the AUTHENTICATED `Accounts_create` rather than the public
// `Publicorders_place` that produces the same kind of account without
// credentials, because only the authenticated call can carry the three things
// this checkout needs:
//   * `client_id` 2 („НА МЯСТО") — the one client the −15% pricelist lists, so
//     the discount actually applies;
//   * `uuid` — Barsy's own key for "избягване на дублиране на сметка", real
//     protection against a double submit rather than a disabled button;
//   * `account_alias` — a title, so web orders are identifiable at a glance in
//     the accounts list.
// `Accounts_place` is the wrong sibling: it runs the whole scenario including
// payment and closing, and these orders are paid on collection.
//
// Host note: the tenant lives at motamoshop.barsy.online. The .barsyonline.menu
// host is only the public menu frontend and authenticates *clients* (loyalty
// cards), which is why staff credentials are rejected there.

const crypto = require("crypto");

const BARSY_API = "https://motamoshop.barsy.online";
const BARSY_PUBLIC = "https://motamoshop.barsyonline.menu/public/endpoints/json?";
const ALLOWED_ORIGIN = "https://motamo.bg";

// MOTAMO SHOP === Каравелов 101; the two names are the same place.
const BARSY_ID = 1;

// Client 7 „Онлайн", created for this channel. Web orders used to go to client 1
// „Анонимен", Barsy's built-in guest, but that is a system record: its name,
// phone and e-mail are locked, and Barsy refuses to issue a public payment link
// for an account whose client has no e-mail — „Липсват задължителни данни за
// email на клиента!". Client 7 is an ordinary client, so it carries one, and the
// owner put it in the same −15% pricing rule — without that rule Barsy would
// price the rows at full catalogue price and reject the order.
const PICKUP_CLIENT_ID = 7;

// ---------- ДОСТАВКА ДО АДРЕС (Wolt Drive) ----------
// Сайтът праща mode:"delivery" + address{lat,lon,formatted,details} + promise_id
// (доказателство, че Wolt може до адреса). Таксата за клиента е ФИКСИРАНА (4 €,
// безплатна ≥ 30 €) и влиза като ред „Доставка" (артикул WOLT_FEE_ARTICLE_ID в
// Barsy, цена 4,00). Самата доставка в Wolt се създава след плащането (карта →
// api/pay-return.js) или веднага (в брой, само ако WOLT_CASH=1). Огледало на
// DELIVERY_* в index.html. Виж docs/WOLT_DRIVE_API.md в motamo_site.
const wolt = require("../lib/wolt");
const woltOrder = require("../lib/wolt-order");
const GRP = require("../lib/orders-group.js");
// Собствена куриерска фирма (S36): COURIER_DELIVERY=1 включва доставка БЕЗ Wolt —
// без promise_id, наложен платеж на куриера позволен; поръчката влиза в Barsy с
// адреса в бележката, а предаването на куриера става ръчно (бутон в инструмента).
// Изключено по подразбиране — на живо доставка няма, докато не се включи.
const COURIER_MODE = process.env.COURIER_DELIVERY === "1";
const DELIVERY_ENABLED = COURIER_MODE || process.env.WOLT_DELIVERY === "1";
const DELIVERY_CASH = COURIER_MODE || process.env.WOLT_CASH === "1";
const DELIVERY_FEE_EUR = 3.00;
// Кв. Зора е далечна дестинация (огледало на index.html): фиксирана такса 6 € (без безплатна доставка).
const DELIVERY_FEE_ZORA_EUR = 6.00;
const DLV_ZONES = [
  { k: "zora", lat: 42.4267, lon: 25.6867, r: 700 }
];
function dlvZoneOf(hint, lat, lon) {
  if (hint === "zora") return hint;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "";
  for (const z of DLV_ZONES) {
    const x = (lat - z.lat) * Math.PI / 180, y = (lon - z.lon) * Math.PI / 180 * Math.cos(z.lat * Math.PI / 180);
    if (Math.sqrt(x * x + y * y) * 6371000 <= z.r) return z.k;
  }
  return "";
}
const DELIVERY_FREE_FROM_EUR = 30.00;
const DELIVERY_MIN_EUR = 15.00;   // минимална поръчка за доставка, без таксата
const DELIVERY_FEE_ARTICLE_ID = Number(process.env.COURIER_FEE_ARTICLE_ID || process.env.WOLT_FEE_ARTICLE_ID) || 0;
const DLV_LABEL = COURIER_MODE ? "ДОСТАВКА КУРИЕР" : "ДОСТАВКА WOLT";
const DELIVERY_CUTOFF_MIN = 18 * 60 + 50;   // последна поръчка (доставка и вземане) до 18:50 (20:30 е за ноември)

// Kept in sync with the pricelist so the site can show the price the POS will
// charge. Barsy rounds half-up at two decimals — verified against every computed
// price in its own pricelist screen — so the arithmetic is done in integer
// cents to avoid binary-float surprises (4.675 * 100 is 467.49999… in JS).
// 0 от 24.08.2026. Дотогава каталогът носеше „доставъчната" цена, а ценоразпис
// „- 15%" при клиент 7 правеше цената за вземане. Сега в Барси стои самата цена
// за вземане и правилото е махнато, така че тук няма какво да се смъква — но
// сметките остават в цели стотинки, за да върне цената 0 % непроменена.
const PICKUP_DISCOUNT_PCT = 0;

function discountedCents(baseCents) {
  return Math.floor((baseCents * (100 - PICKUP_DISCOUNT_PCT) + 50) / 100);
}

// ИТТ (промо код, −30 %): същото правило като в брошурата — цяло евро нагоре (ceil(0,7×цена)), но не повече от
// редовната цена; под 2,50 € (сосове, добавки, напитки) — точно −30 % до цент. Клиент 5 „ITT служител“ в Barsy.
// Огледало на `cartTotals` в index.html — двете трябва да дават едно и също число.
const ITT_CLIENT_ID = 5;
function ittCents(baseCents, pct) {
  const k = 100 - pct;
  if (baseCents < 250) return Math.floor((baseCents * k + 50) / 100);
  return Math.min(baseCents, Math.ceil(baseCents * k / 10000) * 100);
}

// Barsy accepts orders Mon–Fri 11:00–20:30 Europe/Sofia. Checked here rather
// than in the browser: a visitor's clock is not evidence, and the static site
// can sit in LiteSpeed's cache after the hours change.
const SATURDAY_OPEN = process.env.SATURDAY_OPEN === "1";
const OPEN_DAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

// Отделни неработни дни — обектът е затворен, макар да е делник. Датите са по
// Europe/Sofia. Същият списък стои и в `index.html`, но решението е тук: там
// сменя надписа, тук затваря вратата. Стара отворена страница иначе би пратила
// поръчка в ден, в който няма кой да я приготви, и клиентът щеше да дойде за
// нея. 28.08.2026 беше първият такъв ден и е махнат оттук, след като мина.
const CLOSED_DAYS = new Set(["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-31", "2027-01-01"]);   // Коледа: не работим 24–28.12 (отново от вт 29.12); 31.12 — Нова година, не работим
const OPEN_FROM_MIN = 11 * 60;
const PICKUP_LAST_MIN = 19 * 60;   // най-късен час на вземане, който клиентът може да избере
const OPEN_TO_MIN = 18 * 60 + 50;   // 20:30 е подготвено за ноември, не е пуснато

// Caps stop fat-fingered quantity steppers and casual pranks from reaching the
// kitchen. Not a security boundary — Barsy's own storefront is public with the
// same capability — but they keep this channel from being the easy way to do
// damage.
// Таван на бройката от един артикул. Различен по категория, по искане на
// собственика: поке върви на по-големи порции, сушито — не. Всичко извън поке пада
// на 7. Проверява се СЛЕД като знаем категорията (тя идва от менюто), затова тук
// стои и общ абсолютен таван за ранната валидация на входа.
const PER_LINE_POKE = 10;
const PER_LINE_DEFAULT = 7;
const POKE_CATEGORY = /поке|poke/i;
const MAX_PER_LINE = PER_LINE_POKE;      // абсолютният таван на входа = най-високият по категория
const MAX_TOTAL_ITEMS = 20;
const MAX_ORDER_EUR = 250;
const MAX_NAME_LEN = 60;
const MAX_NOTE_LEN = 300;

// Колко от този артикул е позволено — по категорията му.
function perLineLimit(category) {
  return POKE_CATEGORY.test(category || "") ? PER_LINE_POKE : PER_LINE_DEFAULT;
}

// The −15% pickup pricelist covers food only. Alcohol is sold across the counter
// but is not offered online: quoting it at −15% makes Barsy reject the whole order
// („Подадената цена … се различава от очакваната"), and quoting it at full price next to
// discounted food is a different price rule on one screen. The owner's call: keep it
// off the site entirely.
const HIDDEN_CATEGORY = /алкохол/i;

// Online card payment is off unless Vercel says otherwise. Barsy's ДСК settings are
// still on „Тестова среда", so a link produced today points at the bank's sandbox:
// a customer would „pay" with no money moving and the account would be marked paid.
// Flip ONLINE_CARD to "1" only once the merchant contract is live and Barsy is out
// of test mode.
const ONLINE_CARD = process.env.ONLINE_CARD === "1";

// ONLINE_CARD being off is a decision someone has to keep making. The failure it
// guards against is quiet and expensive: while Barsy's ДСК settings say
// „Тестова среда", every payment link points at the bank's sandbox, where a
// customer completes a payment, no money moves, and Barsy still marks the account
// settled. Whoever flips the flag one day will not be reading the comment above
// it, so the code checks the link itself rather than trusting the flag.
const SANDBOX_PAYMENT_HOSTS = [
  "uat.dskbank.bg",
  "vpostest.dskbank.bg",
  "test.dskbank.bg"
];

/* Спирачка срещу наводняване на касата.
 *
 * Всяка приета поръчка вдига „Чака одобрение" на екрана в кухнята. Скрипт, който
 * праща валидни поръчки в цикъл, не краде нищо — просто затрупва хората, докато
 * престанат да различават истинската поръчка от боклука.
 *
 * Помни се в паметта на инстанцията. Vercel вдига по няколко и ги приспива, така
 * че това НЕ е точен глобален лимит: разпределена атака или студен старт минават
 * покрай него. Хваща обаче случая, който реално се случва — един източник в
 * серия — и не струва нито външна услуга, нито ключ. Ако някой ден потрябва
 * твърда гаранция, тя се слага пред функцията (Vercel Firewall), не в нея.
 */
const RATE_WINDOW_MS = 10 * 60 * 1000;
// Офисите по Каравелов излизат в интернет през един адрес, така че обедът на
// цял етаж е десетина поръчки от „един" IP за няколко минути. Затова лимитът по
// адрес е висок — той цели скрипт, който би пратил стотици, не колеги, които
// поръчват заедно. Тесният лимит е по телефон: три поръчки от един номер за
// десет минути вече не е обяд.
const MAX_PER_IP = 20;
const MAX_PER_PHONE = 3;
const RATE_MAX_KEYS = 5000;          // таван на паметта, ако някой обикаля IP-та
const rateHits = new Map();

function rateCheck(key) {
  if (!key) return true;
  const now = Date.now();
  if (rateHits.size > RATE_MAX_KEYS) rateHits.clear();
  const fresh = (rateHits.get(key) || []).filter(function (t) { return now - t < RATE_WINDOW_MS; });
  rateHits.set(key, fresh);
  return fresh;
}

function rateExceeded(key, limit) {
  const fresh = rateCheck(key);
  return fresh === true ? false : fresh.length >= limit;
}

function rateRecord(key) {
  if (!key) return;
  const fresh = rateCheck(key);
  if (fresh !== true) fresh.push(Date.now());
}

function clientIp(req) {
  const fwd = req.headers && req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length) return fwd.split(",")[0].trim();
  return (req.headers && req.headers["x-real-ip"]) || null;
}

function sandboxHostOf(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch (err) {
    return null;
  }
  return SANDBOX_PAYMENT_HOSTS.find(function (h) {
    return host === h || host.endsWith("." + h);
  }) || null;
}

function isSandboxPaymentUrl(url) {
  return sandboxHostOf(url) !== null;
}

// The shop is not operating yet — the POS equipment is not installed and the
// packaging has not arrived — so the site must not take orders nobody can fill.
// Set ORDERS_OPEN=1 to open. PREVIEW_TOKEN lets the owner order anyway, so the
// checkout can be tested while the door is shut; the repository is public, so the
// token lives only in the environment.
const ORDERS_OPEN = process.env.ORDERS_OPEN === "1";
const PREVIEW_TOKEN = process.env.PREVIEW_TOKEN || "";

// „Карта site" — the only payment method the „Линк за плащане" public access offers.
// Naming it means Barsy skips its own chooser page, which is a dark generic screen
// with clip-art that the customer has no reason to see when there is nothing to
// choose between. Without it the link lands there first.
const CARD_PAYMETHOD_ID = 8;

// Колко дълго живее линкът за плащане. Barsy оставя 7 дни по подразбиране, което е
// далеч отвъд деня, в който някой е на касата. Поръчки се приемат до 18:50, а щандът
// затваря в 19:00: линк с недѐлен живот значи, че някой може да плати в 23:00 или на
// другата сутрин — звънецът за одобрение звъни в празен магазин и сметката стои
// платена, но неприключена. Един час стига на всеки, който наистина плаща (пренасочваме
// го веднага), и затваря опашката. Изтече ли линкът, поръчката не се губи — човекът
// плаща на касата, точно както при отказан линк.
const PAYMENT_LINK_EXP_HOURS = 1;

// „Вариант 1" — картовата поръчка влиза като КЛИЕНТСКА ЗАЯВКА, не като отворена
// сметка. Зад собствен флаг, за да е обратимо със смяна на env, без да пипа нито
// поръчките в брой, нито стария картов път.
//
// Защо: „Карта site" е фискален, затова плащането по отворена сметка печата
// фискален бон веднага, а по-късното затваряне на вече нулевия остатък печата
// СЛУЖЕБЕН бон — недопустим при продажба (писмо на БИМ до производителите на ФУ) и
// маркер за проверка пред НАП, при това по един на всяка картова поръчка.
// Клиентската заявка не е фискална операция; тя става сметка чак при
// `Accounts_createfromclientorder` с `flag_close_account=1` — сметката се ражда
// платена и затворена в едно действие и печата ЕДИН фискален бон. Второто го върши
// `api/order-settle.js`, след като плащането по заявката е потвърдено.
const ONLINE_CARD_V2 = process.env.ONLINE_CARD_V2 === "1";

// ── Директна ДСК интеграция (зад собствен флаг) ─────────────────────────────
// Заменя Barsy „Accounts_getpaymentlink" с директно register.do към ДСК. Barsy
// линкът фискализира плащането ОТДЕЛНО (оттам служебният бон при по-късното
// закриване). Директният път оставя плащането нефискализирано в Barsy до
// връщането, където api/pay-return.js закрива сметката ЕДНОВРЕМЕННО с плащането
// (Accounts_place) → един фискален бон, нула служебни. Изключено по подразбиране:
// без флага картовият път е непокътнатият стар Barsy линк.
const DIRECT_DSK = process.env.DIRECT_DSK === "1";
const DSK_API = "https://epg.dskbank.bg/payment/rest/";
const DSK_CURRENCY = "978"; // EUR (ISO 4217). Терминалът е в евро (потвърдено).
const PAY_RETURN_URL = "https://motamo-api.vercel.app/api/pay-return";

const BARSY_TIMEOUT_MS = 8000;

function fail(res, status, code, message) {
  res.status(status).json({ ok: false, code: code, message: message });
}

async function withTimeout(run, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || BARSY_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function readResponse(barsyRes) {
  const text = await barsyRes.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    parsed = null;
  }
  return { status: barsyRes.status, ok: barsyRes.ok, data: parsed, raw: text };
}

// Public endpoint: action in the JSON envelope, no credentials.
// 10.09.2026: from Vercel the public host (*.barsyonline.menu) hung for an hour (10 s
// timeouts → every order 503) while the authenticated host answered. The same envelope
// posted to the authenticated ROOT endpoint (/endpoints/json?bid=1, Basic auth) returns
// the same tree (ids, current_price, article_name_public, categories), so it is the
// fallback: public first (4.5 s), then authenticated (4.5 s) — both fit Vercel's 10 s.
const PUBLIC_MS = 4500;
async function publicCall(action, params) {
  try {
    const r = await withTimeout(async function (signal) {
      const barsyRes = await fetch(BARSY_PUBLIC, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ [action]: params }),
        signal: signal
      });
      return readResponse(barsyRes);
    }, PUBLIC_MS);
    if (r.ok && r.data && r.data[action]) return r;
    throw new Error("public host answered " + r.status);
  } catch (err) {
    const user = process.env.BARSY_USER, pass = process.env.BARSY_PASS;
    console.error(JSON.stringify({ event: "public_host_fallback", action: action, error: String(err && err.message).slice(0, 120), has_creds: !!(user && pass) }));
    if (!user || !pass) throw err;
    const auth = Buffer.from(`${user}:${pass}`).toString("base64");
    return withTimeout(async function (signal) {
      const barsyRes = await fetch(`${BARSY_API}/endpoints/json?bid=${BARSY_ID}`, {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ [action]: params }),
        signal: signal
      });
      return readResponse(barsyRes);
    }, PUBLIC_MS);
  }
}

// Authenticated endpoint: action in the URL path, bare params as the body.
// A different shape from the public one — sending the envelope here answers
// "Няма подаден екшън".
function authedCall(action, params, user, pass) {
  const auth = Buffer.from(`${user}:${pass}`).toString("base64");
  return withTimeout(async function (signal) {
    const barsyRes = await fetch(`${BARSY_API}/endpoints/json/${action}?bid=${BARSY_ID}`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify(params),
      signal: signal
    });
    return readResponse(barsyRes);
  });
}

// HMAC подпис на данните, които пътуват през браузъра в returnUrl (референция,
// сметка, сума), за да не може клиентът да ги подправи. Същата тайна и същият
// ред на полетата се проверяват в api/pay-return.js.
function paySign(parts) {
  const secret = process.env.PAY_HMAC_SECRET || "";
  return crypto.createHmac("sha256", secret).update(parts.join("|")).digest("hex");
}

// ДСК register.do — регистрира плащане и връща формата на банката (formUrl).
// НЕ таксува нищо: таксуването става, когато клиентът плати на formUrl, затова е
// безопасна проба дори в продукция. amount е в центове (минорни единици).
// Връща { ok, formUrl, orderId } или { ok:false, error, raw }.
async function dskRegister({ ref, amountCents, returnUrl, failUrl, description }) {
  const dskUser = process.env.DSK_API_USER;
  const dskPass = process.env.DSK_API_PASS;
  if (!dskUser || !dskPass) return { ok: false, error: "dsk_not_configured" };
  const form = new URLSearchParams({
    userName: dskUser,
    password: dskPass,
    orderNumber: ref,
    amount: String(amountCents),
    currency: DSK_CURRENCY,
    returnUrl: returnUrl,
    failUrl: failUrl,
    description: description,
    language: "bg",
    sessionTimeoutSecs: String(PAYMENT_LINK_EXP_HOURS * 3600)
  });
  return withTimeout(async function (signal) {
    const r = await fetch(DSK_API + "register.do", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: signal
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    const formUrl = data && typeof data.formUrl === "string" ? data.formUrl : "";
    const orderId = data && typeof data.orderId === "string" ? data.orderId : "";
    // RBS/ДСК: успех = върнат formUrl + orderId (errorCode „0" или липсва).
    // Иначе errorCode/errorMessage назовава причината (напр. returnUrl извън
    // whitelist-а, невалидни кредити, грешна валута).
    if (formUrl && orderId) return { ok: true, formUrl: formUrl, orderId: orderId };
    return {
      ok: false,
      error: data && (data.errorMessage || data.errorCode) ? String(data.errorMessage || data.errorCode) : "register_failed",
      raw: text.slice(0, 600)
    };
  });
}

function sofiaNow() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Sofia",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date());
  const get = function (type) {
    const found = parts.find((p) => p.type === type);
    return found ? found.value : "";
  };
  return {
    weekday: get("weekday"),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
    date: get("year") + "-" + get("month") + "-" + get("day")
  };
}

// Ранно затваряне за отделен ден: последна онлайн поръчка в зададената минута (огледало на TODAY_SPECIAL в сайта).
const SPECIAL_CLOSE = { "2026-12-02": 14 * 60 + 30 };

function isOpen(toMin, isDlv) {
  const now = sofiaNow();
  if (CLOSED_DAYS.has(now.date)) return false;
  if (SPECIAL_CLOSE[now.date] != null && now.minutes > SPECIAL_CLOSE[now.date]) return false;
  // Проба със събота (Вера сама): само вземане, 12:30–18:30 — включва се със SATURDAY_OPEN=1.
  if (now.weekday === "Sat" && SATURDAY_OPEN) return !isDlv && now.minutes >= 12 * 60 + 30 && now.minutes <= 18 * 60 + 30;
  if (!OPEN_DAYS.has(now.weekday)) return false;
  return now.minutes >= OPEN_FROM_MIN && now.minutes <= (toMin || OPEN_TO_MIN);
}

// Bulgarians type their mobile every which way: 0888 123 456, +359 88 812 3456,
// 00359…, with spaces, dashes and slashes. Normalise, then judge. This filters
// typos, not liars.
function normalizePhone(raw) {
  if (typeof raw !== "string") return null;
  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("359")) digits = "0" + digits.slice(3);
  // 087/088/089 (Vivacom, Yettel) and 098/099 (A1) — 0988… was refused before 17.12.
  if (/^(08\d|09[89])\d{7}$/.test(digits)) return digits;
  return null;
}

function sanitizeText(value, maxLen) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, maxLen);
}

function hasLetters(value) {
  return /\p{L}/u.test(value);
}

// The browser generates the reference before sending, so it still knows the code
// when our response is lost on a flaky connection. We only sanity-check the
// shape and fall back to our own.
// `W-7K3QD` today. The old `WEB-…-…` shape is still accepted because a copy of the
// previous page can sit in LiteSpeed's cache for a while after a deploy.
// ── Източник на поръчката (UTM/реклама) → Supabase `order_attribution` ─────────
// Само маркетинг-данни + номер и сума — БЕЗ име и телефон. Best-effort: никога не
// бави и не чупи поръчката (кратък таймаут, грешката само се логва).
const SB_URL = "https://ptzgxreojfvdltbavlop.supabase.co";
const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB0emd4cmVvamZ2ZGx0YmF2bG9wIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYyNjIxNzksImV4cCI6MjEwMTgzODE3OX0.o4i60i2Q9eCEhEOjw8OLmNqAkXVXpnqYYvx9_9BrkPs";
function cleanAttr(a) {
  if (!a || typeof a !== "object") return null;
  const t = (v, n) => (typeof v === "string" && v.trim()) ? v.trim().slice(0, n || 120) : null;
  const ts = Number(a.ts); 
  return { utm_source: t(a.utm_source), utm_medium: t(a.utm_medium), utm_campaign: t(a.utm_campaign), utm_content: t(a.utm_content), utm_term: t(a.utm_term),
    fbclid: !!a.fbclid, gclid: !!a.gclid, referrer: t(a.referrer, 200), landing: t(a.landing, 200),
    first_seen: Number.isFinite(ts) && ts > 1.7e12 && ts < Date.now() + 864e5 ? new Date(ts).toISOString() : null };
}
async function saveAttribution(ref, total, pay, attr) {
  const last = cleanAttr(attr && attr.last), first = cleanAttr(attr && attr.first);
  const a = last || first; if (!a) return;
  const row = { ref: String(ref), total: Number(total) || null, pay: pay || null, touch: last ? "last" : "first", ...a };
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const r = await fetch(`${SB_URL}/rest/v1/order_attribution`, { method: "POST", signal: ctrl.signal,
      headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(row) });
    if (!r.ok) console.error(JSON.stringify({ event: "attribution_failed", ref, status: r.status }));
  } catch (e) { console.error(JSON.stringify({ event: "attribution_error", ref, message: String(e && e.message) })); }
  finally { clearTimeout(timer); }
}

const REF_PATTERN = /^([WMD]-[A-Z0-9]{4,8}|WEB-[A-Z0-9]{4,12}-[A-Z0-9]{2,8})$/;

// M-XXXXX = вземане от място, D-XXXXX = доставка (старите W- от кеширани страници минават).
function makeRef(clientRef, isDelivery) {
  const prefix = isDelivery ? "D" : "M";
  if (typeof clientRef === "string" && REF_PATTERN.test(clientRef)) {
    // Клиентът може да е пратил „W-“ или грешната буква — буквата следва режима.
    return /^[WMD]-/.test(clientRef) ? prefix + clientRef.slice(1) : clientRef;
  }
  const stamp = Math.floor(Date.now() / 60000).toString(36).toUpperCase().slice(-2);
  const rand = ("00" + Math.floor(Math.random() * 46656).toString(36).toUpperCase()).slice(-3);
  return `${prefix}-${stamp}${rand}`;
}

// Barsy validates `uuid` as a real UUID — handing it our own reference earns
// "Некоректна дата … (id:UUID)". Derive one from the reference instead of
// generating a random one, so a retry carrying the same reference produces the
// same uuid and Barsy's duplicate guard actually catches it.
function refToUuid(ref) {
  // Scoped to the day. A short reference is readable but its space is small, and
  // two orders months apart landing on the same code would otherwise hash to the
  // same uuid and be merged by Barsy's duplicate guard. Within one day a repeat is
  // vanishingly unlikely, and a retry seconds later still produces the same uuid,
  // which is the whole point of deriving it.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Sofia" }).format(new Date());
  const hex = crypto.createHash("sha1").update(`${day}|${ref}`).digest("hex");
  const version = "5" + hex.slice(13, 16);              // version nibble
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20);
  return [hex.slice(0, 8), hex.slice(8, 12), version, variant, hex.slice(20, 32)].join("-");
}

// Flatten Barsy's category tree into article_id → {name, price, category}. Same
// dedupe as api/menu.js: subcategory articles are repeated at root level. The
// category rides along so the per-line limit can differ by it (поке vs суши).
function buildPriceMap(tree) {
  const map = new Map();

  // Anything the site does not sell must not be orderable either, whatever a
  // crafted request asks for. Barsy repeats subcategory articles in the root
  // list, so collect the hidden ids first and skip them in both passes.
  const hiddenIds = new Set();
  (tree.categories || []).forEach(function (entry) {
    const name = (entry.category && entry.category.cat_name) || "";
    if (!HIDDEN_CATEGORY.test(name)) return;
    (entry.articles || []).forEach(function (a) {
      if (a && a.article_id != null) hiddenIds.add(a.article_id);
    });
  });

  const add = function (a, category) {
    if (!a || a.article_id == null || map.has(a.article_id)) return;
    if (hiddenIds.has(a.article_id)) return;
    const price = Number(a.current_price);
    if (!Number.isFinite(price) || price <= 0) return;
    const name = typeof a.article_name_public === "string" ? a.article_name_public.trim() : "";
    if (!name) return;
    map.set(a.article_id, { name: name, price: price, category: category || "" });
  };
  // First the categorised pass, so each article keeps its own category; the root
  // pass only mops up anything a category did not already claim (dupes are skipped
  // by map.has, so they never overwrite the category set here).
  (tree.categories || []).forEach(function (entry) {
    const cat = (entry.category && entry.category.cat_name) || "";
    (entry.articles || []).forEach((a) => add(a, cat));
  });
  (tree.articles || []).forEach((a) => add(a, ""));
  return map;
}

// ── Статус на поръчка (GET ?status=1&ref=W-XXXXX&acct=<account_id>) ──
// Екранът с потвърждението пита периодично „къде е поръчката ми". Няма база:
// сметката в Barsy Е записът. Двойката ref+acct е ключът — сметката се връща
// само ако нейната бележка/надпис носи същия код, така никой не може да разгледа
// чужда сметка, като налучква номера ѝ. Гледаме само сметки от последното
// денонощие (старите са без значение и само шумят).
const REF_LOOKUP = /([WMD]-[A-Z0-9]{4,8}|WEB-[A-Z0-9]{4,12}-[A-Z0-9]{2,8})/;
const STATUS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function pickAccount(data, acct) {
  // Accounts_get връща или самата сметка, или {account:{...}}; getlist — списък.
  if (!data) return null;
  if (Array.isArray(data)) return data.find(a => a && Number(a.account_id) === acct) || null;
  if (data.account && typeof data.account === "object") return data.account;
  if (data.account_id != null) return data;
  if (Array.isArray(data.list)) return data.list.find(a => a && Number(a.account_id) === acct) || null;
  return null;
}

// Състояние за клиента. Касата движи сметката „Чака одобрение" → „Обслужена"
// (готви се) → затворена (платена/взета). Затварянето е единственият сигурен
// факт (close_date); останалото четем от името на статуса, ако Barsy го дава.
// Проверено на живо (S15, сметка 304): кухненският статус е `service_status_id` /
// `service_status_name` („Чака одобрение" → „Обслужена"), НЕ `status` (той е 1 и за
// отворена, и за затворена). Картовата сметка (`paymethod_id` 8 „Карта site") се затваря
// още при плащането, затова за нея `close_date` не значи „готова" — гледаме само
// кухненския статус; при плащане в брой затварянето = взета и платена.
const CARD_PAYMETHOD = 8;
function isCardAccount(a) {
  return Number(a.paymethod_id) === CARD_PAYMETHOD || /карта/i.test(String(a.payment_name || ""));
}
// S28 (06.10): статусите на Barsy (Accounts_servicestatusgetlist): 0 Нова · 1 Чака плащане ·
// 2 Чака одобрение · 3 За обслужване · 4 Обслужена · 5 В куриер · 6 Доставена · 100 Отказана.
// Таблетът „Модул каса“ ги мести; клиентът вижда: pending → preparing → ready → done / cancelled;
// при доставка 5 „В куриер“ = courier (предадена на куриера), 6 „Доставена“ = done.
function accountState(a) {
  const card = isCardAccount(a);
  const sid = a.service_status_id != null ? Number(a.service_status_id) : null;
  const svc = String(a.service_status_name || "");
  if (sid === 100 || /отказ|анулир/i.test(svc)) return "cancelled";
  if (!card && a.close_date) return "done";
  if (sid === 3 || /за обслужване|готв|приготв/i.test(svc)) return "preparing";
  if (sid === 6 || /достав/i.test(svc)) return "done";
  if (sid === 5 || /куриер/i.test(svc)) return "courier";
  if (sid === 4 || /обслужена|готов|изпълн|прикл/i.test(svc)) return "ready";
  if (sid === 0 || sid === 1 || sid === 2 || /одобр|чака|нов/i.test(svc)) return "pending";
  return a.close_date ? "ready" : "accepted";
}
// Сметка по кода ѝ (ref) в последните сметки — за поръчка в брой клиентът няма account_id
// (заявката става сметка чак когато касата я одобри).
function findByRef(data, ref) {
  let list = Array.isArray(data) ? data : (data && Array.isArray(data.list) ? data.list : (data ? Object.values(data) : []));
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    const m = REF_LOOKUP.exec(a.description || "") || REF_LOOKUP.exec(a.account_alias || "");
    if (m && m[1].toUpperCase() === ref) return a;
  }
  return null;
}

async function orderStatus(req, res, user, pass) {
  const q = req.query || {};
  const ref = String(q.ref || "").trim().toUpperCase();
  const acct = q.acct != null && q.acct !== "" ? Number(q.acct) : null;
  if (!REF_PATTERN.test(ref) || (acct != null && (!Number.isInteger(acct) || acct <= 0))) {
    fail(res, 400, "bad_request", "ref is required");
    return;
  }
  let a = null, src = null;
  try {
    if (acct) {
      const r = await authedCall("Accounts_get", { account_id: acct }, user, pass);
      if (r.ok) { a = pickAccount(r.data, acct); if (a) src = "get"; }
    }
    if (!a) {
      const l = await authedCall("Accounts_getlist", { order_by: "account_id desc", length: 300 }, user, pass);
      if (l.ok) { a = acct ? pickAccount(l.data, acct) : findByRef(l.data, ref); if (a) src = "list"; }
    }
  } catch (err) {
    fail(res, 504, "barsy_unreachable", "No response from Barsy");
    return;
  }
  // Още няма сметка с този код = заявката чака одобрение на касата (режим „Ръчен“).
  if (!a) { res.status(200).json({ ok: true, ref: ref, state: "pending", found: false }); return; }
  const m = REF_LOOKUP.exec(a.description || "") || REF_LOOKUP.exec(a.account_alias || "");
  if (!m || m[1].toUpperCase() !== ref) { fail(res, 404, "not_found", "No such order"); return; }
  const created = Date.parse(String(a.create_date || "").replace(" ", "T"));
  if (created && (Date.now() - created) > STATUS_MAX_AGE_MS) { fail(res, 404, "not_found", "No such order"); return; }
  // Персоналът движи статуса от Каса → Сметки → Текущи поръчки, ред по ред. Ходът в Barsy на точката:
  // Поръчано (1) → Приготвя се (10) → Очаква куриер (11) → Изпълнено. Клиентът вижда най-ранния етап
  // от редовете (без реда „Доставка“ — таксата не е храна и персоналът не я движи).
  // Приготвя се → „preparing“; Очаква куриер → „ready“ (за доставка: готова, чака куриера);
  // Изпълнено → „courier“ при доставка (предадена на куриера) и „ready“ при вземане.
  // Четенето е по възможност: при грешка остава статусът на сметката.
  let state = accountState(a), lines = null, handoff = false;
  try {
    const ol = await authedCall("Orders_getlist", { filters: { account_id: a.account_id } }, user, pass);
    const rows = (ol.ok && Array.isArray(ol.data) ? ol.data : []).filter(r => Number(r.article_id) !== DELIVERY_FEE_ARTICLE_ID);
    if (rows.length) {
      const stage = r => {
        const t = String(r.order_status_title || "");
        if (/изпълн|обслужен|сервиран|предадена/i.test(t)) return 4;   // „Предадена на Куриер“ (код 12) = предадена на куриера
        if (/очаква куриер|готов/i.test(t)) return 3;
        if (/приготв/i.test(t)) return 2;
        return 1;
      };
      const min = Math.min.apply(null, rows.map(stage));
      lines = { total: rows.length, stage: min };
      if (/^D-/.test(ref)) {
        // Доставка: редовете са единственият източник — затварянето на сметката (плащане/наложен платеж)
        // не бива да изпреварва „Очаква куриер“. Изключение: отказана сметка и ръчно сложен статус 6.
        if (state !== "cancelled" && !(Number(a.service_status_id) === 6)) {
          state = min === 4 ? "courier" : min === 3 ? "ready" : min === 2 ? "preparing" : (state === "pending" ? "pending" : "accepted");
        }
      } else if (state === "pending" || state === "accepted" || state === "preparing") {
        if (min === 4) state = "ready";
        else if (min === 3) state = "ready";
        else if (min === 2) state = "preparing";
      }
    }
  } catch (err) { /* остава статусът на сметката */ }
  // Бутонът „Предадена на куриера“ в групата „МОТАМО поръчки“ (записва се при нас, не в Barsy) — най-високият етап за доставка.
  if (/^D-/.test(ref) && state !== "cancelled" && state !== "courier" && state !== "done") {
    try { if (await GRP.handoffGet(ref)) { state = "courier"; handoff = true; } } catch (err) { /* без бутон — остава статусът от редовете */ }
  }
  // Доставка: затварянето на сметката е вътрешно (плащане в брой/карта при куриера) и не значи „доставена“ —
  // не знаем кога куриерът е стигнал. Най-високото, което клиентът вижда, е „предадена на куриера“;
  // „Доставена“ само ако персоналът изрично е сложил статус 6.
  if (/^D-/.test(ref) && state === "done" && Number(a.service_status_id) !== 6) state = "courier";
  res.status(200).json({
    ok: true,
    ref: ref,
    state: state,
    lines: lines,
    handoff: handoff || undefined,
    closed: !!a.close_date,
    card: isCardAccount(a),
    service_status_id: a.service_status_id != null ? a.service_status_id : null,
    service_status_name: a.service_status_name || null,
    paid: isCardAccount(a) ? !!a.close_date : !!(a.total_paid && Number(a.total_paid) > 0),
    // ?debug=1 — само служебните полета (без име/телефон), за да сверим как Barsy
    // описва статуса и затварянето; ref+acct пак са задължителни.
    debug: q.debug === "1" ? {
      src: src, keys: Object.keys(a),
      close_date: a.close_date, create_date: a.create_date, ref_date: a.ref_date,
      status: a.status, service_status_id: a.service_status_id, service_status_name: a.service_status_name,
      payment_name: a.payment_name, paymethod_id: a.paymethod_id, total_paid: a.total_paid, total_remain: a.total_remain
    } : undefined
  });
}

module.exports = async function handler(req, res) {
  { const o = String((req.headers && req.headers.origin) || ""); res.setHeader("Access-Control-Allow-Origin", (o === ALLOWED_ORIGIN || o === "https://www.motamo.bg") ? o : ALLOWED_ORIGIN); res.setHeader("Vary", "Origin"); } // www.motamo.bg се отваря без пренасочване → без това менюто не се зарежда там
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  const user = process.env.BARSY_USER;
  const pass = process.env.BARSY_PASS;
  if (!user || !pass) {
    fail(res, 500, "not_configured", "Barsy credentials are not configured");
    return;
  }

  if (req.method === "GET" && req.query && req.query.status) {
    await orderStatus(req, res, user, pass);
    return;
  }
  // ★ 04.11 — push известия: публичният VAPID ключ за абонамент на браузъра
  if (req.method === "GET" && req.query && req.query.vapid) {
    try { res.status(200).json({ ok: true, key: require("../lib/push.js").vapid().pub }); } catch (e) { fail(res, 500, "no_key", "push unavailable"); }
    return;
  }
  if (req.method !== "POST") {
    fail(res, 405, "method_not_allowed", "Method not allowed");
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (err) {
      fail(res, 400, "bad_json", "Malformed request body");
      return;
    }
  }
  if (!body || typeof body !== "object") {
    fail(res, 400, "bad_request", "Missing request body");
    return;
  }

  // --- push абонамент за статуса на поръчка (04.11) ---------------------------
  if (body.action === "push_subscribe") {
    try { const r = await require("../lib/push.js").subscribe(body); res.status(r.status).json(r.body); } catch (e) { fail(res, 502, "push_failed", "could not save"); }
    return;
  }
  // --- промо код ИТТ: проверка (без поръчка) ---------------------------------
  if (body.action === "promo") {
    const pct = require("../lib/promo.js").pctFor(body.code);
    res.status(200).json({ ok: true, valid: pct > 0, pct: pct });
    return;
  }
  // --- who is ordering -----------------------------------------------------
  const name = sanitizeText(body.name, MAX_NAME_LEN);
  if (name.length < 2 || !hasLetters(name)) {
    fail(res, 400, "invalid_name", "Invalid name");
    return;
  }

  const phone = normalizePhone(body.phone);
  if (!phone) {
    fail(res, 400, "invalid_phone", "Invalid phone number");
    return;
  }

  // The site shows the terms and privacy checkboxes; refuse if they did not
  // actually come back ticked.
  if (body.consent !== true) {
    fail(res, 400, "consent_required", "Terms must be accepted");
    return;
  }

  const note = sanitizeText(body.note, MAX_NOTE_LEN);

  // --- доставка до адрес? ----------------------------------------------------
  const mode = body.mode === "delivery" ? "delivery" : "pickup";
  let dlv = null;
  if (mode === "delivery") {
    if (!DELIVERY_ENABLED || (!COURIER_MODE && !wolt.configured())) {
      fail(res, 409, "delivery_unavailable", "Delivery is not available");
      return;
    }
    const a = body.address && typeof body.address === "object" ? body.address : {};
    const lat = Number(a.lat), lon = Number(a.lon);
    const text = sanitizeText(a.formatted || a.text, 160);
    const details = sanitizeText(a.details, 80);
    const coordsOk = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
    if ((!coordsOk && !COURIER_MODE) || text.length < 5) {
      fail(res, 400, "delivery_invalid_address", "Invalid delivery address");
      return;
    }
    if (!COURIER_MODE && (typeof body.promise_id !== "string" || body.promise_id.length < 4)) {
      fail(res, 400, "delivery_quote_expired", "Address check missing or expired");
      return;
    }
    const zone = dlvZoneOf(String(a.zone || ""), coordsOk ? lat : NaN, coordsOk ? lon : NaN);
    dlv = { zone: zone, street: sanitizeText(a.street, 120), number: sanitizeText(a.number, 12), lat: coordsOk ? lat : null, lon: coordsOk ? lon : null, text: text, details: details,
            promise_id: typeof body.promise_id === "string" ? body.promise_id.slice(0, 80) : "" };
  }

  // Cash or card, both paid at the counter — nothing is charged online yet. The
  // kitchen needs to know which, so the terminal is ready when the customer
  // arrives. A cached copy of the old page sends nothing; treat that as cash
  // rather than refusing an otherwise valid order.
  const pay = body.pay === "card" ? "card" : "cash";
  if (body.pay != null && body.pay !== "card" && body.pay !== "cash") {
    fail(res, 400, "invalid_payment", "Invalid payment method");
    return;
  }
  // Доставка в брой = наложен платеж на куриера; само ако Wolt го е включил.
  if (dlv && pay === "cash" && !DELIVERY_CASH) {
    fail(res, 400, "invalid_payment", "Delivery orders are paid by card");
    return;
  }

  // --- what is being ordered ----------------------------------------------
  const items = Array.isArray(body.items) ? body.items : null;
  if (!items || items.length === 0) {
    fail(res, 400, "empty_cart", "Cart is empty");
    return;
  }
  if (items.length > MAX_TOTAL_ITEMS) {
    fail(res, 400, "cart_too_large", "Too many distinct items");
    return;
  }

  const wanted = new Map();
  for (const item of items) {
    const articleId = Number(item && item.article_id);
    const amount = Number(item && item.amount);
    if (!Number.isInteger(articleId) || articleId <= 0) {
      fail(res, 400, "invalid_item", "Invalid item");
      return;
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_PER_LINE) {
      fail(res, 400, "invalid_amount", "Invalid quantity");
      return;
    }
    const running = (wanted.get(articleId) || 0) + amount;
    if (running > MAX_PER_LINE) {
      fail(res, 400, "invalid_amount", "Invalid quantity");
      return;
    }
    wanted.set(articleId, running);
  }

  let totalItems = 0;
  wanted.forEach((amount) => (totalItems += amount));
  if (totalItems > MAX_TOTAL_ITEMS) {
    fail(res, 400, "cart_too_large", "Too many items");
    return;
  }

  const previewing = PREVIEW_TOKEN !== "" && body.preview === PREVIEW_TOKEN;

  // Промо код ИТТ: непразен, но невалиден код → отказ (по-добре, отколкото тихо пълна цена).
  const promoPct = body.promo ? require("../lib/promo.js").pctFor(body.promo) : 0;
  if (body.promo && !promoPct) {
    fail(res, 409, "promo_invalid", "Promo code is not valid");
    return;
  }
  const CLIENT_ID = promoPct ? ITT_CLIENT_ID : PICKUP_CLIENT_ID;

  if (!ORDERS_OPEN && !previewing) {
    fail(res, 409, "not_launched", "Online ordering has not started yet");
    return;
  }

  if (!isOpen(dlv ? DELIVERY_CUTOFF_MIN : 0, !!dlv) && !previewing) {
    fail(res, 409, "closed", "Online ordering is closed right now");
    return;
  }
  if (dlv && !previewing && sofiaNow().minutes > DELIVERY_CUTOFF_MIN) {
    fail(res, 409, "delivery_cutoff", "Delivery orders are closed for today");
    return;
  }

  // Час на вземане (по желание, само при вземане от място): HH:MM днес, не в миналото и не след 19:00.
  let pickupTime = "";
  if (!dlv && body.pickup_time) {
    const m = /^(\d{1,2}):([0-5]\d)$/.exec(String(body.pickup_time));
    const mins = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
    if (!(mins <= PICKUP_LAST_MIN && (previewing || mins >= sofiaNow().minutes - 2))) {
      fail(res, 400, "invalid_pickup_time", "Pickup time is not possible");
      return;
    }
    pickupTime = m[1] + ":" + m[2];
  }

  // Проверява се СЛЕД валидацията и ПРЕДИ Барси: боклукът пада по-рано и на
  // по-евтино, а бройката се вдига само за заявка, която иначе би станала
  // поръчка. Собственикът в режим на преглед не се брои — той тества.
  const ip = clientIp(req);
  if (!previewing && (rateExceeded(ip, MAX_PER_IP) || rateExceeded(phone, MAX_PER_PHONE))) {
    console.error(JSON.stringify({ event: "rate_limited", client_ref: String(body.ref || "").slice(0, 20) }));
    fail(res, 429, "too_many_orders", "Too many orders in a short time");
    return;
  }

  // --- price it from the live menu, never from the browser ------------------
  let menuRes;
  try {
    menuRes = await publicCall("Categories_getalltree", {});
  } catch (err) {
    fail(res, 503, "barsy_unreachable", "Could not reach Barsy");
    return;
  }
  if (!menuRes.ok || !menuRes.data || !menuRes.data.Categories_getalltree) {
    fail(res, 503, "barsy_unreachable", "Could not read the menu from Barsy");
    return;
  }

  const priceMap = buildPriceMap(menuRes.data.Categories_getalltree);

  const rows = [];
  const unavailable = [];
  const overLimit = [];
  let baseCentsTotal = 0;
  let dueCentsTotal = 0;

  wanted.forEach(function (amount, articleId) {
    const article = priceMap.get(articleId);
    if (!article) {
      unavailable.push(articleId);
      return;
    }
    // Таван на бройката по категория (поке 10, останалото 7). Прилага се тук,
    // защото категорията идва от менюто, което вече е изтеглено. Входната
    // валидация вече е спряла всичко над абсолютния таван; това стяга под него.
    const lineMax = perLineLimit(article.category);
    if (amount > lineMax) {
      overLimit.push({ article_id: articleId, name: article.name, max: lineMax });
      return;
    }
    const unitBaseCents = Math.round(article.price * 100);
    const unitDueCents = promoPct ? ittCents(unitBaseCents, promoPct) : discountedCents(unitBaseCents);
    baseCentsTotal += unitBaseCents * amount;
    dueCentsTotal += unitDueCents * amount;

    // Barsy expects the price its own pricelist computes for this client and
    // refuses the order otherwise ("Вашата роля няма право да променя
    // продажната цена"), quoting both figures. That refusal is a feature: the
    // price the site showed and the price the POS charges cannot silently
    // diverge — if our arithmetic ever drifts from the pricelist, the order
    // fails loudly instead of charging the customer something else.
    rows.push({
      article_id: articleId,
      amount: amount,
      original_current_price: unitDueCents / 100
    });
  });

  // A stale localStorage cart from days ago is the common case. Refuse the whole
  // order and let the customer re-confirm rather than silently dropping a line.
  if (unavailable.length) {
    res.status(409).json({
      ok: false,
      code: "cart_out_of_date",
      message: "Some items are no longer available",
      unavailable: unavailable
    });
    return;
  }

  // Твърде много от един артикул — казваме кой и колко е таванът, за да свали
  // бройката вместо да гадае. Сървърна преграда: и да е пипана количката в
  // браузъра, тук не минава.
  if (overLimit.length) {
    res.status(400).json({
      ok: false,
      code: "quantity_over_limit",
      message: "Too many of an item",
      over_limit: overLimit
    });
    return;
  }

  // Такса за доставка — сметната ТУК, не от браузъра: 3 € под 30 € храна, иначе 0.
  // Ред с артикула „Доставка" (цена 3,00 в ценоразписа на Barsy, иначе Barsy отказва).
  let feeEur = 0;
  const foodDueTotal = Number((dueCentsTotal / 100).toFixed(2));
  if (dlv && !previewing && foodDueTotal < DELIVERY_MIN_EUR) {
    fail(res, 409, "delivery_min", "Delivery needs a minimum order of " + DELIVERY_MIN_EUR + " EUR");
    return;
  }
  if (dlv) {
    feeEur = dlv.zone === "zora" ? DELIVERY_FEE_ZORA_EUR : (foodDueTotal >= DELIVERY_FREE_FROM_EUR ? 0 : DELIVERY_FEE_EUR);
    if (feeEur > 0) {
      if (!DELIVERY_FEE_ARTICLE_ID) {
        console.error(JSON.stringify({ event: "delivery_fee_article_missing" }));
        fail(res, 503, "delivery_unavailable", "Delivery fee article is not configured");
        return;
      }
      // артикулът „Доставка“ е с цена 3,00 в Barsy — 6 € = 2 × 3,00
      rows.push({ article_id: DELIVERY_FEE_ARTICLE_ID, amount: Math.max(1, Math.round(feeEur / DELIVERY_FEE_EUR)), original_current_price: DELIVERY_FEE_EUR });
      baseCentsTotal += Math.round(feeEur * 100);
      dueCentsTotal += Math.round(feeEur * 100);
    }
  }

  const baseTotal = Number((baseCentsTotal / 100).toFixed(2));
  const dueTotal = Number((dueCentsTotal / 100).toFixed(2));
  if (dueTotal <= 0) {
    fail(res, 400, "empty_cart", "Cart is empty");
    return;
  }
  if (baseTotal > MAX_ORDER_EUR) {
    fail(res, 400, "order_too_large", "Order total is too large");
    return;
  }

  // --- place it ------------------------------------------------------------
  const ref = makeRef(body.ref, !!dlv);
  const payLabel = pay === "card" ? "С КАРТА" : "В БРОЙ";
  // При доставка адресът стои ПЪРВИ в бележката на сметката — персоналът го вижда
  // в касата и без Wolt; после — каквото клиентът е написал.
  const orderNotes = dlv
    ? [`ДОСТАВКА: ${dlv.text}${dlv.details ? " · " + dlv.details : ""}`, note].filter(Boolean).join("\n")
    : [pickupTime ? `ВЗЕМАНЕ В ${pickupTime} ч.` : "", note].filter(Boolean).join("\n");

  // Печата се на фискалния бон: при доставка и адрес + телефон, за да ги вижда куриерът. Номерът е ПЪРВИ (търсенето по него).
  function receiptDesc() {
    // 02.11: името, което клиентът е попълнил в сайта, се печата и на бона — иначе всички ИТТ поръчки са „ITT служител" и се бъркат
    const who = String(name || "").trim().slice(0, 24);
    if (!dlv) return `Поръчка ${ref}${who ? " · " + who : ""} · ВЗЕМАНЕ ОТ МЯСТО${pickupTime ? " В " + pickupTime + " ч." : ""}`;
    const addr = [dlv.street ? dlv.street + (dlv.number ? " " + dlv.number : "") : dlv.text, dlv.details].filter(Boolean).join(", ");
    return `Поръчка ${ref}${who ? " · " + who : ""} · ${DLV_LABEL} · ${addr} · тел. ${phone}`.slice(0, 250);
  }

  // Адресът отива и в полето „Адрес за доставка“ на Barsy (да може да се взима оттам).
  function deliveryAddress() {
    if (!dlv) return { delivery_type: "no" };
    return {
      delivery_type: "address",
      address: dlv.street || dlv.text,
      address_number: dlv.number || "",
      address_floor: dlv.details || ""
    };
  }

  // ── Вариант 1: картовата поръчка като клиентска заявка (зад ONLINE_CARD_V2) ──
  // Само за карта; в брой продължава надолу като отворена сметка, платена на
  // касата. Заявката не е фискална операция — фискализацията идва чак при
  // превръщането ѝ в сметка в `api/order-settle.js`, така служебният бон отпада.
  if (ONLINE_CARD_V2 && pay === "card") {
    // Редът на заявката носи `original_price` (сметката ползва
    // `original_current_price` — различно поле, същата стойност).
    const orderRows = rows.map(function (r) {
      return { article_id: r.article_id, amount: r.amount, original_price: r.original_current_price };
    });
    const orderObj = {
      client_id: CLIENT_ID,
      // Нашият W-XXXXX като външен номер на заявката.
      order_num: ref,
      contact_name: name,
      client_tel: phone,
      // Печата се на фискалната бележка при превръщането в сметка.
      description: receiptDesc(),
      // Бележката на клиента — не се печата.
      public_notes: orderNotes,
      // Вземане от място, без доставка — както при отворената сметка.
      delivery_address: deliveryAddress()
    };

    let zayavka;
    try {
      zayavka = await authedCall("Clientorders_create", { order: orderObj, rows: orderRows }, user, pass);
    } catch (err) {
      res.status(504).json({
        ok: false, code: "uncertain",
        message: "No response from Barsy — the order may have been placed", ref: ref
      });
      return;
    }
    if (!zayavka.ok) {
      console.error(JSON.stringify({
        event: "clientorder_rejected", ref: ref, status: zayavka.status,
        due_total: dueTotal, rows: orderRows,
        barsy: typeof zayavka.raw === "string" ? zayavka.raw.slice(0, 600) : null
      }));
      res.status(502).json({
        ok: false, code: "barsy_rejected",
        message: typeof zayavka.raw === "string" ? zayavka.raw.slice(0, 300) : "Barsy rejected the order", ref: ref
      });
      return;
    }

    if (!previewing) {
      rateRecord(ip);
      rateRecord(phone);
    }

    const clientOrderId = typeof zayavka.data === "number"
      ? zayavka.data
      : (zayavka.data && (zayavka.data.client_order_id || zayavka.data.id)) || null;

    // Линк за плащане по заявката — същият механизъм като по сметка, само
    // адресиран към `client_order_id`. `paymethod_id` 8 „Карта site" пропуска
    // избора; `exp_hours` 1 — линкът умира до час.
    let paymentUrl = null;
    if (clientOrderId) {
      try {
        const link = await authedCall(
          "Clientorders_getpaymentlink",
          { client_order_id: clientOrderId, paymethod_id: CARD_PAYMETHOD_ID, exp_hours: PAYMENT_LINK_EXP_HOURS },
          user, pass
        );
        const url = typeof link.data === "string" ? link.data.trim() : "";
        if (link.ok && /^https:\/\//.test(url) && !isSandboxPaymentUrl(url)) {
          paymentUrl = url;
        } else if (link.ok && isSandboxPaymentUrl(url)) {
          console.error(JSON.stringify({
            event: "clientorder_paymentlink_sandbox_refused", ref: ref,
            client_order_id: clientOrderId, host: sandboxHostOf(url)
          }));
        } else {
          console.error(JSON.stringify({
            event: "clientorder_paymentlink_failed", ref: ref, client_order_id: clientOrderId,
            status: link.status, barsy: typeof link.raw === "string" ? link.raw.slice(0, 1500) : null
          }));
        }
      } catch (err) {
        console.error(JSON.stringify({
          event: "clientorder_paymentlink_error", ref: ref, client_order_id: clientOrderId, message: String(err && err.message)
        }));
      }
    }

    // Тук линкът НЕ е по избор, за разлика от отворената сметка: заявка без
    // плащане не влиза в списъка със сметки и кухнята не я вижда. Без линк не
    // потвърждаваме поръчката — заявката стои неплатена (безвредна, не е фискална
    // операция) и клиентът опитва пак. (Заслужава по-мек резерв — превръщане в
    // отворена сметка за плащане на касата — но не преди пътят да е доказан.)
    if (!paymentUrl) {
      res.status(502).json({
        ok: false, code: "paymentlink_required",
        message: "Card order needs an online payment link, which could not be created", ref: ref
      });
      return;
    }

    // Логваме id-то на заявката — успехът иначе не оставя следа, а то ни трябва,
    // за да превърнем платената заявка в сметка (`api/order-settle.js`).
    console.error(JSON.stringify({
      event: "clientorder_placed", ref: ref, client_order_id: clientOrderId, due_total: dueTotal
    }));

    await saveAttribution(ref, dueTotal, pay, body.attr);
    res.status(200).json({
      ok: true,
      ref: ref,
      total: dueTotal,
      base_total: baseTotal,
      discount_pct: promoPct || PICKUP_DISCOUNT_PCT,
      payment: pay,
      client_order_id: clientOrderId,
      online_payment_url: paymentUrl
    });
    return;
  }

  const payload = {
    account: {
      // Barsy's own duplicate guard. Two requests carrying the same uuid are one
      // account, which is stronger than anything the browser can promise on a
      // dropped connection.
      uuid: refToUuid(ref),
      client_id: CLIENT_ID,
      contact_name: name,
      phone: phone,
      // The title in the accounts list. It carries the customer's name so staff
      // know whose order it is without opening it; the „ОНЛАЙН" prefix keeps web
      // orders recognisable at a glance. The reference stays in `description`,
      // which is what prints on the receipt.
      // Barsy's own „начин на плащане" cannot be set here: the only way to name
      // one is the `payments` array, which settles and closes the account on
      // creation. So the choice is written where staff will read it — the title
      // in the accounts list, and the first line of the notes.
      account_alias: `ОНЛАЙН${promoPct ? " ИТТ" : ""} ${name} · ${payLabel}${dlv ? " · ДОСТАВКА" : ""}${pickupTime ? " · ЗА " + pickupTime : ""}`,
      // Prints on the fiscal receipt, so it is short and says what it is.
      description: receiptDesc(),
      // Само това, което клиентът е написал в „Забележка" на сайта — нищо друго.
      // Начинът на плащане вече стои в колона „Начин" на касата, затова „Плащане:
      // …" тук е излишно и цапа Бележката. Празно, ако няма забележка.
      notes: orderNotes,
      delivery_address: deliveryAddress()
    },
    rows: rows
    // No payments: the customer pays on collection. Sending one settles and
    // closes the account the moment it is created.
  };

  let placed;
  try {
    placed = await authedCall("Accounts_create", payload, user, pass);
  } catch (err) {
    // The order may or may not have landed. The client must be told to call
    // rather than blindly retry.
    res.status(504).json({
      ok: false,
      code: "uncertain",
      message: "No response from Barsy — the order may have been placed",
      ref: ref
    });
    return;
  }

  if (!placed.ok) {
    // The customer only ever sees „Кухнята не отговаря", which tells us nothing an
    // hour later. Barsy names the reason — a price that no longer matches its
    // pricelist, a missing article, a right the API user lost — so put it in the
    // function log. The reference and the priced lines go with it; the customer's
    // name and phone deliberately do not.
    console.error(JSON.stringify({
      event: "barsy_rejected",
      ref: ref,
      status: placed.status,
      client_id: CLIENT_ID,
      due_total: dueTotal,
      rows: rows,
      barsy: typeof placed.raw === "string" ? placed.raw.slice(0, 600) : null
    }));
    res.status(502).json({
      ok: false,
      code: "barsy_rejected",
      message: typeof placed.raw === "string" ? placed.raw.slice(0, 300) : "Barsy rejected the order",
      ref: ref
    });
    return;
  }

  // Броим чак сега, когато поръчката наистина е в касата. Отказана от Барси не
  // е натоварила никого и не бива да изяжда квотата на човек, който после ще
  // поръча както трябва.
  if (!previewing) {
    rateRecord(ip);
    rateRecord(phone);
  }

  // Accounts_create answers with the new account id.
  const accountId = typeof placed.data === "number"
    ? placed.data
    : (placed.data && placed.data.account_id) || null;

  // `Accounts_getpaymentlink` returns a one-off public URL for the remaining amount
  // on the account. The payment method is left unset on purpose: the public access
  // record offers only „Карта site", so there is nothing to choose between.
  //
  // A failure here must not fail the order — the account already exists and the food
  // will be made. The customer simply gets the ordinary confirmation and pays at the
  // counter, which is what every order did until now.
  // Доставка: записваме реда (адрес, получател) — pay-return.js създава доставката
  // след плащането. В брой (наложен платеж) — създаваме я веднага.
  let trackingUrl = null;
  let deliveryStatus = null;
  if (dlv && COURIER_MODE) {
    deliveryStatus = "courier_pending";   // предаването на куриера е ръчно (инструмента)
  } else if (dlv) {
    await woltOrder.saveRow({
      ref: ref, account_id: accountId, status: pay === "card" ? "pending_payment" : "creating", pay: pay,
      name: name, phone: phone, address: dlv.text, details: dlv.details || null, lat: dlv.lat, lon: dlv.lon,
      promise_id: dlv.promise_id, fee: feeEur, subtotal: foodDueTotal
    });
    deliveryStatus = pay === "card" ? "pending_payment" : "creating";
    if (pay === "cash") {
      const made = await woltOrder.createDeliveryForRef(ref);
      if (made.ok) { trackingUrl = made.tracking_url || null; deliveryStatus = "created"; }
      else { deliveryStatus = "failed"; }   // сметката стои; персоналът звъни на клиента
    }
  }

  // Доставка със собствен куриер: адресът, телефонът и номерът отиват в Telegram групата „МОТАМО поръчки“ (lib/orders-group.js).
  // 14.12: ВСЯКА доставка отива веднага, независимо от плащането (клиент с карта, който не се върне от банката, оставаше без съобщение).
  // Платена с карта → api/pay-return.js добавя кратко „✅ платена“.
  const groupInfo = dlv && COURIER_MODE ? { ref: ref, accountId: accountId, address: dlv.text, details: dlv.details, lat: dlv.lat, lon: dlv.lon, phone: phone, name: name, total: dueTotal, pay: pay, note: note } : null;
  if (groupInfo) await GRP.notify(groupInfo);

  let paymentUrl = null;
  if (ONLINE_CARD && pay === "card" && accountId && DIRECT_DSK) {
    // Директен ДСК път: register.do → formUrl. returnUrl носи референцията,
    // сметката и сумата (в центове), подписани с HMAC, за да не се подправят;
    // ДСК добавя своя orderId при връщането. Закриването става в pay-return.js.
    const sig = paySign([ref, String(accountId), String(dueCentsTotal)]);
    const q = new URLSearchParams({
      ref: ref, acct: String(accountId), amt: String(dueCentsTotal), sig: sig
    });
    const returnUrl = `${PAY_RETURN_URL}?${q.toString()}`;
    const failUrl = `${PAY_RETURN_URL}?${q.toString()}&fail=1`;
    try {
      const reg = await dskRegister({
        ref: ref,
        amountCents: dueCentsTotal,
        returnUrl: returnUrl,
        failUrl: failUrl,
        description: `MOTAMO ${ref}`
      });
      if (reg.ok && /^https:\/\//.test(reg.formUrl) && !isSandboxPaymentUrl(reg.formUrl)) {
        paymentUrl = reg.formUrl;
      } else if (reg.ok && isSandboxPaymentUrl(reg.formUrl)) {
        console.error(JSON.stringify({
          event: "dsk_register_sandbox_refused", ref: ref, account_id: accountId,
          host: sandboxHostOf(reg.formUrl)
        }));
      } else {
        console.error(JSON.stringify({
          event: "dsk_register_failed", ref: ref, account_id: accountId,
          error: reg.error || null, raw: reg.raw || null
        }));
      }
    } catch (err) {
      console.error(JSON.stringify({
        event: "dsk_register_error", ref: ref, account_id: accountId, message: String(err && err.message)
      }));
    }
  } else if (ONLINE_CARD && pay === "card" && accountId) {
    try {
      const link = await authedCall(
        "Accounts_getpaymentlink",
        {
          account_id: accountId,
          paymethod_id: CARD_PAYMETHOD_ID,
          exp_hours: PAYMENT_LINK_EXP_HOURS
        },
        user, pass
      );
      const url = typeof link.data === "string" ? link.data.trim() : "";
      if (link.ok && /^https:\/\//.test(url) && !isSandboxPaymentUrl(url)) {
        paymentUrl = url;
      } else if (link.ok && isSandboxPaymentUrl(url)) {
        // Barsy is still on „Тестова среда": this link leads to the bank's
        // sandbox, where a customer „pays" and the account is marked settled
        // with no money moving. Refuse it and let them pay at the counter —
        // the order itself is already placed and the food gets made.
        console.error(JSON.stringify({
          event: "paymentlink_sandbox_refused",
          ref: ref,
          account_id: accountId,
          host: sandboxHostOf(url)
        }));
      } else {
        console.error(JSON.stringify({
          event: "paymentlink_failed",
          ref: ref,
          account_id: accountId,
          status: link.status,
          barsy: typeof link.raw === "string" ? link.raw.slice(0, 1500) : null
        }));
      }
    } catch (err) {
      console.error(JSON.stringify({
        event: "paymentlink_error", ref: ref, account_id: accountId, message: String(err && err.message)
      }));
    }
  }

  await saveAttribution(ref, dueTotal, pay, body.attr);
  res.status(200).json({
    ok: true,
    ref: ref,
    total: dueTotal,
    base_total: baseTotal,
    discount_pct: promoPct || PICKUP_DISCOUNT_PCT,
    payment: pay,
    account_id: accountId,
    online_payment_url: paymentUrl,
    ...(dlv ? { mode: "delivery", delivery_fee: feeEur, delivery_status: deliveryStatus, tracking_url: trackingUrl } : {})
  });
};
module.exports.accountState = accountState;
module.exports.findByRef = findByRef;
