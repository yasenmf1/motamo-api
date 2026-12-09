// api/transfer.js — ПРЕХВЪРЛЯНЕ ЦЕХ → ТОЧКА (Фаза 1).
//
// Защо: стоките се заприходяват САМО в цеха (`motamo.barsy.online`). Точката
// (Каравелов, `motamoshop.barsy.online`) е ОТДЕЛЕН Barsy акаунт, който СЛЕДИ
// наличност и вади по рецепта при всяка продажба → без зареждане тя върви на
// минус. За БАБХ всяко движение иска ДОКУМЕНТ.
//
// Потокът (Фаза 1):
//   1. Точката отваря `?view=shop&k=<token>` → 35-те продукта с ТЕКУЩАТА си
//      наличност, въвежда количества → ЗАЯВКА (Supabase `transfer_requests`).
//   2. Цехът отваря `?view=cex&k=<token>` → вижда чакащите заявки, преглежда,
//      натиска „Изпълни" → 2 документа (цех goods-out + шоп goods-in).
//
// Двата документа (цехът и точката са ЕДНА фирма, затова това НЕ е продажба —
// продажбен документ би надул оборота и ДДС):
//   1) ЦЕХ  — прехвърляне Основен(1) → Точка(2), `Storemoves_save`. Документът
//      за БАБХ. Редът иска партида във формат „партида(количество)" (FIFO).
//   2) ТОЧКА — зареждане в `motamoshop` от доставчик „Мотамо - цех",
//      `Storeloads_save`, по мапнатите id-та и по себестойност от цеха.
// „Преглед" сглобява без да пише; „Издай документите" записва (`dry:false`).

const CEX_API = "https://motamo.barsy.online";
const SHOP_API = "https://motamoshop.barsy.online";
const BID = 1;
const TIMEOUT_MS = 9000;

// ── Supabase (същият проект като кухненския snapshot) ────────────────────────
const SB_URL = "https://ptzgxreojfvdltbavlop.supabase.co";
const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB0emd4cmVvamZ2ZGx0YmF2bG9wIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYyNjIxNzksImV4cCI6MjEwMTgzODE3OX0.o4i60i2Q9eCEhEOjw8OLmNqAkXVXpnqYYvx9_9BrkPs";
const SB_TABLE = "transfer_requests";
const sbHeaders = () => ({ apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, "Content-Type": "application/json" });

// ── ★ ЗАКЛЮЧЕН МАПИНГ ЦЕХ_ID → ТОЧКА_ID (35 артикула) ────────────────────────
// Двата Barsy-а ползват РАЗЛИЧНИ id-та за един и същ продукт → мапингът е
// фиксирана таблица (решение на собственика — по-сигурно от съвпадение по име).
// Ръчни съответствия (имената се разминават): 165 Тон филе→307 „Риба Тон";
// 85 Уасаби прах→319 „Уасаби Кинджируши"; 166 Сладък чили→298 „Сос Дракон"
// (точката прави драгон соса от чили-базата); 167 Сусамо олио-люто→149
// „Сусамово олио" (потвърдено от собственика 24.09.2026).
const MAP = {
  29: 124, 36: 112, 38: 154, 39: 140, 44: 133, 51: 99, 52: 98, 53: 159,
  54: 163, 56: 111, 59: 283, 60: 147, 61: 155, 64: 135, 65: 289, 67: 287,
  68: 288, 85: 319, 86: 104, 87: 156, 91: 103, 94: 115, 97: 122, 98: 148,
  103: 100, 104: 138, 123: 136, 127: 130, 131: 290, 144: 118, 146: 294,
  148: 151, 165: 307, 166: 298, 167: 149,
  // ★ 24.09: точката ползва ДВА вида соев сос — наливен (39→140) И пакетче
  // 10 мл (145 „Соев сос 10 мл" → 141 „Соев сос САШЕ", беше на −1162).
  145: 141
};
// ★ ОПАКОВКИ. Някои артикули се водят в кг/литри, но в точката се БРОЯТ на
// опаковки (Маки Еби скаридите идват в тарелки по 180 г). Момичетата пишат
// „2 тарелки", а не „0.36 кг" — полето е в опаковки, а в заявката и в
// документите влиза винаги базовата единица, за да не се разминава със склада.
// `size` = колко базови единици е ЕДНА опаковка.
const PACK = {
  51: { name: "тарелка", plural: "тарелки", size: 0.18 } // Бланширани скариди Маки Еби (Фиш Експрес 180 г; Алекс 240 г — виж ebiTray)
};
// ★ 15.10 (собственикът): тарелката на Маки Еби е различна по доставчик — Фиш Експрес 180 г,
// Алекс Фиш 240 г („Суши еби 240 гр Minh phu", партидата = сертификатът VN…). Коя е в склада
// се вижда от ПЪРВАТА партида по FIFO (lotsByArticle) → size/подсказка се сменят сами.
const EBI_TRAY = { fish: { size: 0.18, who: "Фиш Експрес" }, alex: { size: 0.24, who: "Алекс Фиш" } };
// Доставчикът се познава по ДОКУМЕНТА НА ЗАРЕЖДАНЕ (партидният регистър: ред LD → ref_id =
// store_load_id → Storeloads_get → supplier_name), не по номера на партидата (15.10: партидите
// LIO/…, LTHP-… са на Фиш; сертификатът VN… е на Алекс, но Алекс често влиза без партида).
async function ebiTray() {
  try {
    const lots = (await lotsByArticle([51]))[51] || []; const l = lots[0];
    if (!l) return { ...EBI_TRAY.fish, lot: null };
    const lot = String(l.lot_value);
    let who = "";
    for (let pg = 1; pg <= 6 && !who; pg++) {
      const r = await cexCall("Reports_lot_list_details", { active_struct_id: "eStructList_1", action_type: "values", page_num: pg, filters: { lot_value: lot } }).catch(() => null);
      const rows = r && r.data && Array.isArray(r.data.rows) ? r.data.rows : [];
      const ld = rows.find(x => String(x.article_id) === "51" && x.operation_ref_type === "LD" && x.ref_id);
      if (ld) { const g = await cexCall("Storeloads_get", { id: ld.ref_id, store_load_id: ld.ref_id }).catch(() => null); who = String((g && g.data && (g.data.supplier_name || g.data.client_name)) || ""); }
      if (rows.length < 50) break;
    }
    const t = /АЛЕКС|ALEX/i.test(who) ? EBI_TRAY.alex : (/VN/i.test(lot) ? EBI_TRAY.alex : EBI_TRAY.fish);
    return { ...t, lot, who: who || t.who };
  } catch (e) { return { ...EBI_TRAY.fish, lot: null }; }
}


// ★ S25 — ШАБЛОН на точката (собственикът, 29.09): при тези продукти вместо свободно поле
// има МЕНЮ с разрешените количества, в опаковките, в които идват. size = колко базови
// единици (кг/л/бр в Barsy) е една опаковка; choices = разрешените бройки опаковки
// (последната = максимумът). Сървърът също не пуска повече от максимума.
const TEMPLATE = {
  59:  { name: "поша", plural: "поша", size: 1, choices: [1, 2, 3] },          // заг. рулца раци (поша ≈ 1 кг; собственикът 15.10: „поша", не „поши")
  68:  { name: "кофа", plural: "кофи", size: 3, choices: [1, 2] },             // заг. соево-чеснова майонеза: кофа 3 кг (собственикът 15.10, не поша)
  131: { name: "кг", plural: "кг", size: 1, choices: [1, 2, 3, 4, 5] },        // зеле овкусено
  65:  { name: "кг", plural: "кг", size: 0.5, choices: [1, 2] },              // сос манго с мед: 0,5 / 1
  127: { name: "плик", plural: "плика", size: 0.5, choices: [3, 4, 5, 6, 7, 8, 9, 10] }, // пиле панирано
  36:  { name: "кофа", plural: "кофи", size: 3, choices: [1, 2] },             // крема сирене (кофа 3 кг)
  52:  { name: "торба", plural: "торби", size: 1, choices: [1, 2, 3] },        // авокадо половинки
  87:  { name: "торба", plural: "торби", size: 1, choices: [1, 2] },           // уакаме
  44:  { name: "кг", plural: "кг", size: 1, choices: [1, 2, 3] },              // пушена сьомга
  51:  { name: "тарелка", plural: "тарелки", size: 0.18, choices: [1, 2, 3, 4, 5, 6, 7] }, // Маки Еби
  64:  { name: "кутия", plural: "кутии", size: 40, choices: [1, 2] },          // Торпедо: 1 кутия = 1 кг = 40 бр
  123: { name: "плик", plural: "плика", size: 1, choices: [1, 2, 3] },         // царевица
  60:  { name: "плик", plural: "плика", size: 0.5, choices: [1, 2, 3] },       // сурими/рулца от раци
  86:  { name: "плик", plural: "плика", size: 0.5, choices: [1, 2, 3, 4, 5] }, // едамаме зърна
  56:  { name: "кг", plural: "кг", size: 1, choices: [1, 2, 3, 4] }            // краставици
};

// Кратка бележка до името — само за да знаят момичетата в какво идва продуктът.
// За разлика от PACK тук НЕ се променя единицата за въвеждане: полето си остава
// в кг/л, а текстът само подсказва (собственикът: „сложи го като описание").
const HINT = {
  52: "1 торба = 1 кг",           // Авокадо половинки (собственикът, 15.10)
  87: "1 торба = 1 кг",           // Уакаме (собственикът, 15.10)
  127: "1 пакет = 0,5 кг",        // Пиле панирано (собственикът, 15.10)
  123: "1 плик = 1 кг",           // Сладка царевица (собственикът, 15.10)
  60: "1 плик = 0,5 кг",          // Сурими / рулца от раци (собственикът, 15.10)
  86: "пакет 500 г",              // Едамаме зърна
  64: "1 кг = 40 бр × 25 г"       // Пържена скарида Торпедо
};

// Ред на показване в листа — заготовките първо, после суровините в реда, който
// собственикът подаде (24.09, по неговия лист): върви по вида продукт, както се
// обикаля хладилникът, а не по азбука или по id. Каквото не е в списъка му, пада
// накрая — така новият артикул се вижда, вместо да изчезне.
const ZAG = [59, 67, 68, 65, 131];
// ★ S26 — производство от склада: срок на годност (дни) на всяка заготовка (собственикът,
// от колоната „Срок" в Barsy — тя не се чете през публичното API). При производство слагаме
// партида = датата + този срок. Промяна → тук. Заготовки без срок тук → партида без срок.
const SHELF_LIFE = { 67: 3, 66: 7, 59: 3, 68: 3, 65: 3, 70: 3, 69: 2, 78: 2, 131: 3 };
// Заготовките, които Данчето произвежда от екрана „Производство". (Сладка Царевица 123 е
// готова/купена — не се произвежда, затова я няма тук.)
const PRODUCE_ZAG = [67, 66, 59, 68, 65, 70, 69, 78, 131];
const RAW_ORDER = [
  36,  // Крема сирене
  52,  // Авокадо
  56,  // Краставици
  86,  // Едамаме зърна
  87,  // Уакаме
  127, // Пиле Панирано
  44,  // Пушена сьомга
  51,  // Бланширани скариди Маки Еби
  64,  // Пържена скарида Торпедо
  148, // Сьомга Сурова
  165, // Тон филе - охладено
  123, // Сладка Царевица
  60,  // Сурими/рулца от раци
  144, // Манго кубчета
  53,  // Унаги сос
  54,  // Хайвер масаго червен
  103, // Джинджифил маринов
  98,  // Сусам бял, печен 1
  29,  // Олио
  146, // Фурикаке Микс Мотамо
  97,  // Нори 1/2 половин лист
  167, // Сусамо олио-люто
  91,  // ДЪРВЕНИ Пръчици
  166  // Сладък чили сос → в точката „Сос Дракон"
];
const ORDERED = ZAG
  .concat(RAW_ORDER.filter(id => MAP[id]))
  .concat(Object.keys(MAP).map(Number).filter(id => !ZAG.includes(id) && !RAW_ORDER.includes(id)));

function withTimeout(run) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), TIMEOUT_MS);
  return Promise.resolve(run(c.signal)).finally(() => clearTimeout(t));
}
function barsyCall(base, action, params, user, pass) {
  const auth = Buffer.from(`${user}:${pass}`).toString("base64");
  return withTimeout(async (signal) => {
    const r = await fetch(`${base}/endpoints/json/${action}?bid=${BID}`, {
      method: "POST", headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify(params || {}), signal
    });
    const text = await r.text(); let d = null; try { d = JSON.parse(text); } catch (e) {}
    return { ok: r.ok, status: r.status, data: d, raw: text };
  });
}
const cexCall = (a, p) => barsyCall(CEX_API, a, p, process.env.BARSY_CEX_USER, process.env.BARSY_CEX_PASS);
const shopCall = (a, p) => barsyCall(SHOP_API, a, p, process.env.BARSY_USER, process.env.BARSY_PASS);

// Недокументираните записващи методи на Barsy се пращат на /endpoints/json (БЕЗ
// действие в пътя), с тяло обвито под ключа на метода — както Storeproductions_save
// и Invoices_create в `cex-plan.js`. Същият канал зарежда и ФОРМИТЕ (…_edit), от
// които се четат очакваните полета.
function callRoot(base, bodyObj, user, pass) {
  const auth = Buffer.from(`${user}:${pass}`).toString("base64");
  return withTimeout(async (signal) => {
    const r = await fetch(`${base}/endpoints/json?bid=${BID}`, {
      method: "POST", headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify(bodyObj || {}), signal
    });
    const text = await r.text(); let d = null; try { d = JSON.parse(text); } catch (e) {}
    return { ok: r.ok, status: r.status, data: d, raw: text };
  });
}
const cexRoot = (b) => callRoot(CEX_API, b, process.env.BARSY_CEX_USER, process.env.BARSY_CEX_PASS);
const shopRoot = (b) => callRoot(SHOP_API, b, process.env.BARSY_USER, process.env.BARSY_PASS);

// Обхожда формата и събира полетата (name→value); обект-стойност се разгъва.
function formValues(node) {
  const values = {};
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (typeof n.name === "string" && Object.prototype.hasOwnProperty.call(n, "value")) {
      const v = n.value;
      if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(values, v);
      else if (!(n.name in values) || values[n.name] == null) values[n.name] = v;
    }
    for (const k in n) if (k !== "data_source" && k !== "elements") walk(n[k]);
  })(node);
  return values;
}

let SUGG_CACHE = { key: "", at: 0, units: null };   // продажбите за „Предложение" се пазят 10 мин (топъл инстанс)
function isoMinusDays(n) { const d = new Date(Date.parse(sofiaToday() + "T12:00:00Z") - n * 864e5); return d.toISOString().slice(0, 10); }
function sofiaToday() {
  const f = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Sofia", year: "numeric", month: "2-digit", day: "2-digit" });
  return f.format(new Date());
}
function artList(r) {
  const d = (r && r.data) || {};
  let L = d.list || d.data || d;
  if (!Array.isArray(L)) L = (L && typeof L === "object") ? Object.values(L) : [];
  return L.filter(x => x && typeof x === "object" && x.article_id != null);
}

// ── Артикулите за листа: име/мярка от ЦЕХА (той е източникът), наличност от
// ТОЧКАТА (по мапнатото id) + наличност в цеха (има ли изобщо какво да даде).
async function buildList() {
  const [cr, sr] = await Promise.all([
    cexCall("Articles_getlistobject", { filters: { depot_id: CEX_DEPOT_FROM }, extra_properties: ["store_amount"] }),
    shopCall("Articles_getlistobject", { filters: { depot_id: SHOP_DEPOT }, extra_properties: ["store_amount"] })
  ]);
  const cex = {}, shop = {};
  for (const a of artList(cr)) cex[Number(a.article_id)] = a;
  for (const a of artList(sr)) shop[Number(a.article_id)] = a;
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  return ORDERED.map(id => {
    const c = cex[id] || {}, sid = MAP[id], s = shop[sid] || {};
    return {
      cex_id: id, shop_id: sid,
      name: c.article_name || s.article_name || ("#" + id),
      shop_name: s.article_name || null,
      unit: c.amount_type_name_short || s.amount_type_name_short || "бр",
      shop_stock: num(s.store_amount),
      cex_stock: num(c.store_amount),
      pack: PACK[id] || null,
      hint: HINT[id] || null,
      missing: !cex[id] ? "цех" : (!shop[sid] ? "точка" : null)
    };
  });
}

// ── Supabase helpers ─────────────────────────────────────────────────────────
async function sbInsert(row) {
  return withTimeout(async (signal) => {
    const r = await fetch(`${SB_URL}/rest/v1/${SB_TABLE}`, {
      method: "POST", headers: { ...sbHeaders(), Prefer: "return=representation" },
      body: JSON.stringify([row]), signal
    });
    const t = await r.text(); let d = null; try { d = JSON.parse(t); } catch (e) {}
    return { ok: r.ok, row: Array.isArray(d) ? d[0] : null, raw: r.ok ? "" : t.slice(0, 300) };
  });
}
async function sbSelect(qs) {
  return withTimeout(async (signal) => {
    const r = await fetch(`${SB_URL}/rest/v1/${SB_TABLE}?${qs}`, { headers: sbHeaders(), signal });
    return r.ok ? await r.json() : [];
  });
}
// Атомичен преход на статус: PATCH … WHERE id=… AND status=<from>. Върне 0 реда
// → някой друг вече е взел заявката (двойно натискане) → не правим нищо.
async function sbClaim(id, from, patch) {
  return withTimeout(async (signal) => {
    const r = await fetch(`${SB_URL}/rest/v1/${SB_TABLE}?id=eq.${encodeURIComponent(id)}&status=eq.${from}`, {
      method: "PATCH", headers: { ...sbHeaders(), Prefer: "return=representation" },
      body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }), signal
    });
    const t = await r.text(); let d = null; try { d = JSON.parse(t); } catch (e) {}
    return { ok: r.ok && Array.isArray(d) && d.length > 0, row: Array.isArray(d) ? d[0] : null, raw: r.ok ? "" : t.slice(0, 300) };
  });
}
// 18.11 — съобщение „Заредено в точката" (+ сметка за ориза) към собственика и групата, след като заявката е изпълнена.
async function notifyLoaded(itemsSent, mvId, ldId, hasRest) {
  const NL = String.fromCharCode(10);
  const fq = x => String(Math.round(Number(x) * 1000) / 1000).replace(".", ",");
  const today = TG.sofiaDate();
  const ls = (itemsSent || []).filter(it => Number(it.sent) > 0 || Number(it.qty) > 0).map(it => "• " + TG.escHtml(it.name) + " — <b>" + fq(it.sent) + " " + TG.escHtml(it.unit || "") + "</b>" + (Number(it.sent) < Number(it.qty) ? " <i>(поискано " + fq(it.qty) + (Number(it.sent) <= 0 ? ", в цеха няма" : "") + ")</i>" : ""));
  let rice = "";
  try { rice = NL + NL + (await require("../lib/rice.js").morning(shopCall, new Date())).text; } catch (e) { rice = ""; }
  const text = "📦 <b>Заредено в точката</b> (цех №" + (mvId || "?") + " → точка №" + (ldId || "?") + ")" + NL + NL + ls.join(NL) + (hasRest ? NL + NL + "Остатъкът е в нова заявка." : "") + rice;
  await TG.tgSend(text, TG.OWNER_CHAT_ID, today).catch(() => null);
  await TG.tgSend(text, TG.CEX_CHAT_ID, today).catch(() => null);
  return text;
}
async function sbPatch(id, patch) {
  return withTimeout(async (signal) => {
    const r = await fetch(`${SB_URL}/rest/v1/${SB_TABLE}?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH", headers: { ...sbHeaders(), Prefer: "return=representation" },
      body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }), signal
    });
    const t = await r.text(); let d = null; try { d = JSON.parse(t); } catch (e) {}
    return { ok: r.ok, row: Array.isArray(d) ? d[0] : null, raw: r.ok ? "" : t.slice(0, 300) };
  });
}


// ── СКЛАДОВО ТАБЛО ───────────────────────────────────────────────────────────
// Кой доставчик носи коя суровина — изведено от редовете на 103 фактури (юни–
// септември 2026); взет е този, който я е носил най-често.
const SUPPLIER = {
  26:"FOODEX", 27:"БРАДЪРС", 28:"БРАДЪРС", 29:"БРАДЪРС", 30:"FOODEX", 31:"ФИШ",
  36:"БРАДЪРС", 37:"БРАДЪРС", 39:"FOODEX", 40:"МЕТРО", 42:"МЕТРО", 44:"АЛЕКС",
  49:"АЛЕКС", 50:"ФИШ", 51:"ФИШ", 52:"АЙСБОКС", 53:"ФИШ", 54:"ФИШ",
  56:"Анонимен", 58:"АЛЕКС", 60:"ФИШ", 61:"ФИШ", 64:"ФИШ", 84:"FOODEX",
  85:"FOODEX", 86:"ФИШ", 87:"ФИШ", 88:"FOODEX", 89:"FOODEX", 90:"FOODEX",
  91:"FOODEX", 92:"FOODEX", 93:"FOODEX", 97:"ФИШ", 98:"ФИШ", 103:"FOODEX",
  110:"FOODEX", 120:"МЕТРО", 121:"МЕТРО", 123:"АЙСБОКС", 125:"Анонимен", 127:"БРАДЪРС",
  144:"АЙСБОКС", 145:"FOODEX", 146:"Анонимен", 148:"ФИШ", 149:"FOODEX", 150:"FOODEX",
  151:"FOODEX", 152:"FOODEX", 153:"FOODEX", 154:"FOODEX", 155:"FOODEX", 156:"FOODEX",
  157:"FOODEX", 158:"FOODEX", 159:"FOODEX", 160:"FOODEX", 161:"FOODEX", 162:"FOODEX",
  163:"FOODEX", 164:"FOODEX", 165:"ФИШ", 166:"АЛЕКС", 167:"АЛЕКС"
};

// Графикът, по който идват.  са дните от седмицата (1=пон … 6=съб);
// доставчик без график се чака  дни (Foodex е внос).
const DELIVERY = {
  "БРАДЪРС":  { n: "Брадърс",        d: [1,2,3,4,5,6] },
  "ФИШ":      { n: "Фиш Експрес",    d: [2,5] },
  "АЛЕКС":    { n: "Алекс Фиш",      d: [1,4] },
  "АЙСБОКС":  { n: "Айсбокс",        d: [3] },
  "МЕТРО":    { n: "Метро",          d: [1,2,3,4,5,6] },
  "FOODEX":   { n: "Foodex (внос)",  d: null, lead: 21 },
  "СИБИЕС":   { n: "Сибиес",         d: [1,2,3,4,5,6] },
  "КЕРАНОВ":  { n: "Керанов",        d: [1,2,3,4,5,6] },
  "ЕМИ":      { n: "Еми Фрут",       d: [1,2,3,4,5,6] },
  "Тони":     { n: "Тони 93",        d: null, lead: 7 },
  "Анонимен": { n: "на място",       d: [1,2,3,4,5,6] }
};
const CEXDATA = require("../lib/_cexdata.js");
const TG = require("../lib/telegram.js");
const DRV = require("../lib/driver.js");
const QC = require("../lib/quality.js");
const TC = require("../lib/timeclock.js");
const SAL = require("../lib/salary.js");

// Дни до следващата доставка от този доставчик (0 не се връща — днешният ден е
// изпуснат). Доставчик без седмичен график чака фиксиран срок.
function daysToDelivery(key, from) {
  const s = DELIVERY[key];
  if (!s) return 3;
  if (!s.d) return s.lead || 14;
  const dow = from.getDay();
  for (let i = 1; i <= 7; i++) if (s.d.includes((dow + i) % 7)) return i;
  return 7;
}

// Разходът се смята от РЕАЛНИТЕ производства, разгънати по рецепта — същият
// метод, който одитът на 22.09 свери срещу реално изписаното. Анулираните
// производства не влизат. Две скорости: 7 дни (какво става сега) и 28 дни
// (стабилната база); покритието е по по-бързата, защото е по-скъпо да закъснееш.
async function stockReport() {
  // ★ S24 — ЗА ПОРЪЧКИ към доставчиците гледаме ДВАТА склада: цеха + точката (живата
  // наличност на Каравелов, по мапнатото id). Разходът = цеховото производство + каквото
  // точката реално е взела (изпълнените заявки за прехвърляне). ПРОИЗВОДСТВОТО (cex-plan)
  // продължава да гледа САМО цеха — там е стоката, от която се произвежда.
  const [ar, pr, sr, tq] = await Promise.all([
    cexCall("Articles_getlistobject", { filters: { depot_id: CEX_DEPOT_FROM }, extra_properties: ["store_amount", "avg_delivery_price"] }),
    cexCall("Storeproductions_getlist", { filters: {}, extra_properties: ["all", "details"], length: 5000, limit: 5000 }),
    shopCall("Articles_getlistobject", { filters: { depot_id: SHOP_DEPOT }, extra_properties: ["store_amount"] }).catch(() => null),
    sbSelect(`status=in.(done,partial)&for_date=gte.${isoMinusDays(28)}&order=created_at.asc&limit=500`).catch(() => [])
  ]);
  const A = {}; for (const a of artList(ar)) A[Number(a.article_id)] = a;
  const SHOPA = {}; if (sr) for (const a of artList(sr)) SHOPA[Number(a.article_id)] = a;
  const pointStock = id => (MAP[id] && SHOPA[MAP[id]]) ? (Number(SHOPA[MAP[id]].store_amount) || 0) : 0;
  // скорост на точката: прехвърленото за последните 7 дни ÷ дните (от първата заявка насам, макс. 7)
  const reqs = Array.isArray(tq) ? tq : [];
  const d7iso = isoMinusDays(7);
  const firstIso = reqs.length ? String(reqs[0].for_date) : null;
  const pDays = firstIso ? Math.max(1, Math.min(7, Math.round((Date.parse(sofiaToday()) - Date.parse(firstIso > d7iso ? firstIso : d7iso)) / 864e5) + 1)) : 7;
  const pUse = {};
  for (const q of reqs) { if (String(q.for_date) < d7iso) continue; for (const it of (q.items || [])) { const id = Number(it.cex_id), n = Number(it.qty); if (id && n > 0) pUse[id] = (pUse[id] || 0) + n; } }
  let P = (pr && pr.data) || [];
  if (!Array.isArray(P)) P = P && typeof P === "object" ? Object.values(P) : [];

  const now = new Date();
  const d7 = new Date(now - 7 * 864e5), d28 = new Date(now - 28 * 864e5);
  const u7 = {}, u28 = {}; let prods = 0, annulled = 0; const days = new Set();
  for (const p of P) {
    if (Number(p.anulate_flag)) { annulled++; continue; }
    const raw = String(p.doc_date || p.date || "").replace(" ", "T");
    const dt = new Date(raw);
    if (isNaN(dt) || dt < d28) continue;
    prods++; days.add(raw.slice(0, 10));
    for (const it of (p.details || [])) {
      const rec = CEXDATA.articles[String(it.article_id)];
      if (!rec || !rec.components) continue;
      for (const c of rec.components) {
        const q = Number(c.qty) * Number(it.amount);
        if (!(q > 0)) continue;
        u28[c.id] = (u28[c.id] || 0) + q;
        if (dt >= d7) u7[c.id] = (u7[c.id] || 0) + q;
      }
    }
  }

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const r3 = (n) => Math.round(n * 1000) / 1000;
  const raw = [], made = [];
  const keys = new Set(Object.keys(u28));
  for (const k of Object.keys(pUse)) { const c = (CEXDATA.articles[k] || {}).cat; if (c === "Суровини" || c === "Консумативи") keys.add(k); }
  // ★ S25 — всеки артикул с доставчик влиза в списъка, дори без разход (за „Поръчка към доставчик");
  // артикули, които ги няма в _cexdata (по-нови, напр. 166 чили сос, 167 люто сусамово олио), се броят за суровини.
  for (const k of Object.keys(SUPPLIER)) if (A[Number(k)]) keys.add(k);
  for (const key of keys) {
    const id = Number(key), a = A[id] || {}, rec = CEXDATA.articles[key] || {};
    const cat = rec.cat || (SUPPLIER[id] ? "Суровини" : "");
    const isRaw = cat === "Суровини" || cat === "Консумативи";
    const vp = isRaw ? (pUse[id] || 0) / pDays : 0;
    const v28 = (u28[id] || 0) / 28, v7 = (u7[id] || 0) / 7, v = Math.max(v28, v7) + vp;
    const sc = num(a.store_amount), sp = isRaw ? pointStock(id) : 0, stock = sc + sp, cost = num(a.avg_delivery_price);
    const base = {
      id, n: rec.name || a.article_name || ("#" + id), u: a.amount_type_name_short || "",
      s: r3(stock), sc: r3(sc), sp: r3(sp), vp: r3(vp), v7: r3(v7), v28: r3(v28), c: v > 0 ? Math.round(stock / v * 10) / 10 : null,
      val: Math.round(stock * cost)
    };
    if (cat === "Суровини" || cat === "Консумативи") {
      const k = SUPPLIER[id] || null;
      raw.push({ ...base, sup: k ? (DELIVERY[k] || {}).n || k : "—", lead: k ? daysToDelivery(k, now) : 3 });
    } else if (cat === "Заготовки" || cat === "МЕНЮ") {
      made.push({ n: base.n, u: base.u, s: base.s, v: Math.round(v * 100) / 100, c: base.c });
    }
  }

  // Наличност без НИТО грам разход за 28 дни: или наистина стои, или се движи
  // извън рецептите. Тези, които се прехвърлят в точката, се отделят — там
  // разходът им е реален, просто не минава през цехово производство.
  const moving = new Set([...keys].map(Number));
  const toPoint = [], rest = [];
  for (const a of artList(ar)) {
    const id = Number(a.article_id), rec = CEXDATA.articles[String(id)] || {};
    if (rec.cat !== "Суровини" && rec.cat !== "Консумативи") continue;
    if (moving.has(id)) continue;
    const stock = num(a.store_amount);
    if (stock <= 0) continue;
    const row = { n: rec.name || a.article_name, s: r3(stock), u: a.amount_type_name_short || "", val: Math.round(stock * num(a.avg_delivery_price)) };
    (MAP[id] ? toPoint : rest).push(row);
  }
  const byVal = (x, y) => y.val - x.val;
  toPoint.sort(byVal); rest.sort(byVal);

  return { for_date: sofiaToday(), prods, annulled, work_days: days.size, raw, made, toPoint, rest, point: { ok: !!sr, requests: reqs.length, days: pDays } };
}

// ── ПАРТИДИ ──────────────────────────────────────────────────────────────────
// Прехвърлянето в цеха иска партида на реда, във формата „партида(количество)"
// (виж ръчното прехвърляне №2). Партидите с наличност се четат от
// `Lots_GetListAvailability` — същия източник, който UI-ят ползва за полето.
// Артикулите БЕЗ следене на партида (заготовките) просто не връщат редове →
// редът минава с празно `lot_value`.
const CEX_DEPOT_FROM = 1;   // Основен
const CEX_DEPOT_TO = 2;     // Точка
const SHOP_DEPOT = 1;       // Основен (точката има само един)
const SHOP_SUPPLIER_ID = 4; // „Мотамо - цех" (вече заведен от собственика)

async function lotsByArticle(ids) {
  const out = {};
  const chunks = [];
  for (let i = 0; i < ids.length; i += 8) chunks.push(ids.slice(i, i + 8));
  for (const ch of chunks) {
    const rs = await Promise.all(ch.map(id =>
      cexRoot({ Lots_GetListAvailability: { filters: { has_amount_real_or_reserved: 1, article_id: id }, params: { bid: BID, article_id: id } } })
        .then(r => ({ id, rows: (r.data && r.data.Lots_GetListAvailability) || [] }))
        .catch(() => ({ id, rows: [] }))
    ));
    for (const r of rs) {
      // само партидите в склада, от който даваме, и само с реална наличност
      out[r.id] = (Array.isArray(r.rows) ? r.rows : [])
        .filter(x => Number(x.depot_id) === CEX_DEPOT_FROM && Number(x.amount_real) > 0)
        // FIFO: първо изтичащите, после по номер на партида
        .sort((a, b) => String(a.lot_exp_date || "9999").localeCompare(String(b.lot_exp_date || "9999"))
          || String(a.lot_value).localeCompare(String(b.lot_value)));
    }
  }
  return out;
}

// Разпределя исканото количество по партиди (FIFO) → по ЕДИН ред на партида,
// както прави и ръчното прехвърляне. Без партиди → един ред с празно lot_value.
//
// ⚠ `lot_value` при ЗАПИС е САМО номерът на партидата („04032026"). Видът
// „партида(количество)", с който Barsy ВРЪЩА реда при четене, е форматиране за
// екрана — подаден обратно при запис дава „не съществува партида
// „04032026(0.0095)"" (пада и с точната стойност, значи не е закръгляване).
// Количеството си живее в `amount`. Полето е autocomplete към
// `Lots_GetListAvailability` с field_key `lot_value` — пак самият номер.
function allocate(qty, lots) {
  if (!lots || !lots.length) return { rows: [{ lot_value: "", amount: fmtQty(qty) }], short: 0 };
  const rows = []; let left = Number(qty);
  for (const l of lots) {
    if (left <= 1e-9) break;
    const real = Number(l.amount_real);
    const take = left >= real ? real : left; // цялата партида → точната ѝ стойност
    if (take <= 1e-9) continue;
    rows.push({ lot_value: String(l.lot_value), amount: fmtQty(take), lot_exp: l.lot_exp_date || null });
    left = Number((left - take).toFixed(9));
  }
  return { rows, short: round3(Math.max(0, left)) };
}
const round3 = (n) => Math.round(Number(n) * 1000) / 1000;
// Число за Barsy: без научна нотация, без влачещи нули, без закръгляне нагоре.
function fmtQty(n) {
  const s = Number(n).toFixed(9);
  return s.indexOf(".") < 0 ? s : s.replace(/0+$/, "").replace(/\.$/, "");
}

// ── СТРАНИЦИ ─────────────────────────────────────────────────────────────────
// Фирменият вид на MOTAMO: червеното слънце (#FF0000 / #CC0000), мастилено
// #111, мача зелено за „готово", дърво за акценти; шрифтове Unbounded (заглавия)
// и Manrope (текст) — същите като на motamo.bg. Светла и тъмна тема според
// настройката на телефона (решение на собственика).
// Хоризонталното лого на MOTAMO — същият SVG, който стои и на motamo.bg
// (изваден от вградения там base64). Бялото е сменено с `currentColor`, за да
// работи и на светъл, и на тъмен фон.
const LOGO = `<svg version="1.1" id="Layer_1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px" viewBox="0 0 409.6 110.1" style="enable-background:new 0 0 409.6 110.1;" xml:space="preserve"> <style type="text/css"> .st0{fill:currentColor;} .st1{fill:#E30613;} </style> <g> <path class="st0" d="M124.4,81.1c-0.4-0.4-0.8-0.7-1.3-1c-0.5-0.3-1-0.5-1.6-0.8c-0.8-0.3-1.4-0.5-1.9-0.7 c-0.5-0.2-0.9-0.5-1.2-0.8c-0.3-0.3-0.4-0.6-0.4-1c0-0.4,0.1-0.7,0.4-0.9c0.3-0.2,0.7-0.4,1.3-0.4c0.4,0,0.8,0.1,1.2,0.2 c0.4,0.2,0.7,0.4,1,0.7c0.3,0.3,0.6,0.6,0.8,1l3-1.7c-0.3-0.6-0.7-1.1-1.2-1.6c-0.5-0.5-1.2-1-2-1.3c-0.8-0.4-1.7-0.5-2.8-0.5 c-1.1,0-2,0.2-2.9,0.5c-0.9,0.4-1.5,0.9-2,1.6c-0.5,0.7-0.8,1.5-0.8,2.5c0,0.8,0.1,1.5,0.4,2.1c0.3,0.6,0.7,1,1.1,1.4 c0.4,0.4,0.9,0.7,1.4,1c0.5,0.2,0.9,0.4,1.3,0.6c0.8,0.3,1.4,0.6,1.9,0.8c0.5,0.2,0.8,0.5,1,0.7c0.2,0.3,0.3,0.6,0.3,1 c0,0.5-0.2,0.9-0.6,1.2c-0.4,0.3-0.8,0.4-1.4,0.4c-0.5,0-1.1-0.1-1.5-0.3c-0.5-0.2-0.9-0.6-1.3-1c-0.4-0.4-0.8-0.9-1.1-1.5l-2.7,2 c0.4,0.8,0.9,1.5,1.6,2.1c0.7,0.6,1.5,1.2,2.4,1.5c0.9,0.4,1.9,0.6,2.9,0.6c0.8,0,1.5-0.1,2.2-0.3c0.7-0.2,1.4-0.6,1.9-1 c0.6-0.4,1-1,1.3-1.6c0.3-0.6,0.5-1.4,0.5-2.2c0-0.7-0.1-1.3-0.3-1.8C125.1,82,124.8,81.5,124.4,81.1z"/> <path class="st0" d="M137.3,83.3c0,0.8-0.2,1.5-0.6,2c-0.4,0.5-1.1,0.8-2,0.8c-0.9,0-1.5-0.3-1.9-0.8c-0.4-0.5-0.6-1.2-0.6-2V72.7 h-3.9v10.9c0,1,0.2,1.9,0.5,2.7c0.3,0.8,0.8,1.4,1.4,1.9c0.6,0.5,1.3,0.9,2.1,1.1c0.8,0.2,1.6,0.4,2.6,0.4c0.9,0,1.8-0.1,2.6-0.4 c0.8-0.2,1.5-0.6,2.1-1.1c0.6-0.5,1.1-1.1,1.4-1.9c0.3-0.8,0.5-1.6,0.5-2.7V72.7h-3.9V83.3z"/> <path class="st0" d="M155.2,81.1c-0.4-0.4-0.8-0.7-1.3-1c-0.5-0.3-1-0.5-1.6-0.8c-0.8-0.3-1.4-0.5-1.9-0.7 c-0.5-0.2-0.9-0.5-1.2-0.8c-0.3-0.3-0.4-0.6-0.4-1c0-0.4,0.1-0.7,0.4-0.9c0.3-0.2,0.7-0.4,1.3-0.4c0.4,0,0.8,0.1,1.2,0.2 c0.4,0.2,0.7,0.4,1,0.7c0.3,0.3,0.6,0.6,0.8,1l3-1.7c-0.3-0.6-0.7-1.1-1.2-1.6c-0.5-0.5-1.2-1-2-1.3c-0.8-0.4-1.7-0.5-2.8-0.5 c-1.1,0-2,0.2-2.9,0.5c-0.9,0.4-1.5,0.9-2,1.6c-0.5,0.7-0.8,1.5-0.8,2.5c0,0.8,0.1,1.5,0.4,2.1c0.3,0.6,0.7,1,1.1,1.4 c0.4,0.4,0.9,0.7,1.4,1c0.5,0.2,0.9,0.4,1.3,0.6c0.8,0.3,1.4,0.6,1.9,0.8c0.5,0.2,0.8,0.5,1,0.7c0.2,0.3,0.3,0.6,0.3,1 c0,0.5-0.2,0.9-0.6,1.2c-0.4,0.3-0.8,0.4-1.4,0.4c-0.5,0-1.1-0.1-1.5-0.3c-0.5-0.2-0.9-0.6-1.3-1c-0.4-0.4-0.8-0.9-1.1-1.5l-2.7,2 c0.4,0.8,0.9,1.5,1.6,2.1c0.7,0.6,1.5,1.2,2.4,1.5c0.9,0.4,1.9,0.6,2.9,0.6c0.8,0,1.5-0.1,2.2-0.3c0.7-0.2,1.4-0.6,1.9-1 c0.6-0.4,1-1,1.3-1.6c0.3-0.6,0.5-1.4,0.5-2.2c0-0.7-0.1-1.3-0.3-1.8C155.8,82,155.5,81.5,155.2,81.1z"/> <polygon class="st0" points="169.9,78.6 162.9,78.6 162.9,72.7 159,72.7 159,88.9 162.9,88.9 162.9,82.1 169.9,82.1 169.9,88.9 173.8,88.9 173.8,72.7 169.9,72.7 "/> <rect x="177.3" y="72.7" class="st0" width="4" height="16.2"/> <path class="st0" d="M204.6,85.1c0.7-0.8,1.3-1.5,1.8-2.2L204,81c-0.5,0.7-1,1.4-1.5,2c-0.2,0.2-0.3,0.4-0.5,0.5l-2.9-3.1 c0.4-0.3,0.7-0.5,1.1-0.7c0.5-0.3,0.9-0.7,1.3-1c0.3-0.3,0.6-0.7,0.8-1.1c0.2-0.4,0.3-0.9,0.3-1.4c0-0.6-0.2-1.3-0.5-1.9 c-0.4-0.6-0.9-1.1-1.6-1.5c-0.7-0.4-1.6-0.6-2.6-0.6s-1.9,0.2-2.7,0.6c-0.8,0.4-1.3,0.9-1.7,1.5c-0.4,0.6-0.6,1.3-0.6,1.9 c0,0.6,0.1,1.1,0.3,1.5c0.2,0.4,0.5,0.9,0.9,1.3c0.2,0.3,0.5,0.6,0.8,0.9c-0.3,0.1-0.6,0.3-0.9,0.4c-0.5,0.3-1,0.6-1.5,1 c-0.5,0.4-0.8,0.8-1.1,1.4c-0.3,0.5-0.4,1.2-0.4,1.9c0,1,0.3,1.8,0.8,2.5c0.5,0.7,1.2,1.2,2.1,1.6c0.9,0.4,1.8,0.6,2.8,0.6 c1.1,0,2.2-0.2,3.2-0.6c0.7-0.3,1.4-0.6,2.1-1.1l1.2,1.3h4l-3-3.2C204.2,85.5,204.4,85.3,204.6,85.1z M196.6,75.5 c0.3-0.3,0.7-0.5,1.2-0.5c0.3,0,0.6,0.1,0.8,0.2c0.2,0.1,0.4,0.3,0.5,0.5c0.1,0.2,0.2,0.4,0.2,0.7c0,0.4-0.2,0.9-0.7,1.3 c-0.3,0.3-0.7,0.6-1.1,0.9c-0.3-0.3-0.5-0.6-0.7-0.8c-0.4-0.5-0.6-0.9-0.6-1.4C196.2,76.2,196.4,75.8,196.6,75.5z M198.9,85.9 c-0.6,0.3-1.3,0.4-2,0.4c-0.5,0-1-0.1-1.3-0.3c-0.4-0.2-0.6-0.4-0.8-0.7c-0.2-0.3-0.3-0.6-0.3-1c0-0.5,0.1-0.9,0.4-1.2 c0.3-0.3,0.6-0.6,1-0.8c0.2-0.1,0.4-0.2,0.7-0.4l3.2,3.5C199.5,85.6,199.2,85.7,198.9,85.9z"/> <path class="st0" d="M225.2,73.3c-0.9-0.4-2.1-0.6-3.5-0.6H220h-1.5h-2.5v16.2h3.9v-5.6h1.7c1.4,0,2.5-0.2,3.5-0.6 c0.9-0.4,1.6-1,2.1-1.8c0.5-0.8,0.7-1.7,0.7-2.8c0-1.1-0.2-2.1-0.7-2.9C226.8,74.4,226.1,73.7,225.2,73.3z M223.6,79.5 c-0.4,0.4-1.1,0.5-1.9,0.5H220v-4.2h1.7c0.8,0,1.4,0.2,1.9,0.5c0.4,0.4,0.7,0.9,0.7,1.6C224.2,78.7,224,79.2,223.6,79.5z"/> <path class="st0" d="M244.6,74.7c-0.8-0.8-1.7-1.3-2.8-1.8c-1.1-0.4-2.2-0.6-3.5-0.6c-1.2,0-2.4,0.2-3.5,0.6c-1.1,0.4-2,1-2.8,1.8 c-0.8,0.8-1.4,1.7-1.8,2.7c-0.4,1-0.7,2.2-0.7,3.4c0,1.3,0.2,2.4,0.6,3.5c0.4,1.1,1,2,1.8,2.7c0.8,0.8,1.7,1.4,2.8,1.8 c1.1,0.4,2.2,0.6,3.5,0.6c1.3,0,2.4-0.2,3.5-0.6c1.1-0.4,2-1,2.8-1.8c0.8-0.8,1.4-1.7,1.8-2.7c0.4-1.1,0.6-2.2,0.6-3.5 c0-1.3-0.2-2.4-0.6-3.4C246,76.3,245.4,75.4,244.6,74.7z M242.3,83.4c-0.4,0.7-0.9,1.3-1.6,1.7c-0.7,0.4-1.5,0.6-2.4,0.6 c-0.9,0-1.7-0.2-2.4-0.6c-0.7-0.4-1.2-1-1.6-1.7c-0.4-0.7-0.6-1.6-0.6-2.5c0-1,0.2-1.8,0.6-2.5c0.4-0.7,0.9-1.3,1.6-1.7 c0.7-0.4,1.5-0.6,2.4-0.6c0.9,0,1.8,0.2,2.4,0.6c0.7,0.4,1.2,1,1.6,1.7c0.4,0.7,0.6,1.6,0.6,2.5C242.9,81.8,242.7,82.6,242.3,83.4z "/> <polygon class="st0" points="263.8,72.7 259.2,72.7 253.6,79.1 253.6,72.7 249.6,72.7 249.6,88.9 253.6,88.9 253.6,81.8 259.3,88.9 264.1,88.9 257.2,80.3 "/> <polygon class="st0" points="276.6,75.9 276.6,72.7 269.6,72.7 268.4,72.7 265.8,72.7 265.8,88.9 268.4,88.9 269.6,88.9 276.6,88.9 276.6,85.7 269.6,85.7 269.6,82 276.1,82 276.1,78.8 269.6,78.8 269.6,75.9 "/> </g> <g> <path class="st0" d="M143.6,41.9l-11.4,15.2L121,41.9v20.5h-9V24.1h7.1l13.1,19.2l13.3-19.2h7.1v38.3h-9V41.9z"/> </g> <g> <path class="st0" d="M185.1,63.5c-3.4,0-6.5-0.5-9.3-1.5c-2.8-1-5.2-2.5-7.2-4.3c-2-1.8-3.6-4-4.7-6.4c-1.1-2.5-1.7-5.1-1.7-8 c0-2.9,0.6-5.6,1.7-8c1.1-2.4,2.7-4.5,4.7-6.3c2-1.8,4.5-3.2,7.2-4.2c2.8-1,5.9-1.5,9.3-1.5c3.4,0,6.5,0.5,9.3,1.5 c2.8,1,5.3,2.4,7.3,4.1c2,1.8,3.6,3.9,4.7,6.3c1.1,2.5,1.7,5.2,1.7,8.1s-0.6,5.6-1.7,8.1c-1.1,2.5-2.7,4.6-4.7,6.4 c-2,1.8-4.5,3.2-7.3,4.2C191.6,63,188.5,63.5,185.1,63.5z M185.1,31.8c-2.1,0-4,0.3-5.7,0.9c-1.7,0.6-3.1,1.4-4.2,2.5 c-1.1,1.1-2,2.3-2.6,3.6c-0.6,1.4-0.9,2.8-0.9,4.3c0,1.6,0.3,3.1,0.9,4.5c0.6,1.4,1.5,2.6,2.6,3.7c1.1,1.1,2.5,1.9,4.2,2.5 c1.7,0.6,3.6,0.9,5.7,0.9c2.2,0,4.1-0.3,5.8-1c1.7-0.6,3.1-1.5,4.2-2.5c1.1-1,2-2.2,2.6-3.6c0.6-1.4,0.9-2.9,0.9-4.5 c0-1.5-0.3-3-0.9-4.3c-0.6-1.4-1.5-2.6-2.6-3.6c-1.2-1-2.6-1.9-4.2-2.5C189.1,32.1,187.2,31.8,185.1,31.8z"/> </g> <g> <path class="st0" d="M330.5,41.9l-11.4,15.2l-11.2-15.2v20.5h-9V24.1h7.1l13.1,19.2l13.3-19.2h7.1v38.3h-9V41.9z"/> </g> <g> <path class="st0" d="M371.9,63.5c-3.4,0-6.5-0.5-9.3-1.5c-2.8-1-5.2-2.5-7.2-4.3c-2-1.8-3.6-4-4.7-6.4c-1.1-2.5-1.7-5.1-1.7-8 c0-2.9,0.6-5.6,1.7-8c1.1-2.4,2.7-4.5,4.7-6.3c2-1.8,4.4-3.2,7.2-4.2c2.8-1,5.9-1.5,9.3-1.5c3.4,0,6.5,0.5,9.3,1.5 c2.8,1,5.2,2.4,7.3,4.1c2,1.8,3.6,3.9,4.7,6.3c1.1,2.5,1.7,5.1,1.7,8.1c0,2.9-0.6,5.6-1.7,8.1c-1.1,2.5-2.7,4.6-4.7,6.4 c-2,1.8-4.5,3.2-7.3,4.2C378.4,63,375.3,63.5,371.9,63.5z M371.9,31.8c-2.1,0-4,0.3-5.7,0.9c-1.7,0.6-3.1,1.4-4.2,2.5 c-1.1,1.1-2,2.3-2.6,3.6c-0.6,1.4-0.9,2.8-0.9,4.3c0,1.6,0.3,3.1,0.9,4.5c0.6,1.4,1.5,2.6,2.6,3.7c1.1,1.1,2.5,1.9,4.2,2.5 c1.7,0.6,3.6,0.9,5.7,0.9c2.2,0,4.1-0.3,5.8-1c1.7-0.6,3.1-1.5,4.2-2.5c1.1-1,2-2.2,2.6-3.6c0.6-1.4,0.9-2.9,0.9-4.5 c0-1.5-0.3-3-0.9-4.3c-0.6-1.4-1.5-2.6-2.6-3.6c-1.2-1-2.6-1.9-4.2-2.5C375.9,32.2,374,31.8,371.9,31.8z"/> </g> <g> <path class="st1" d="M185.1,36.4c-1.3,0-2.5,0.2-3.5,0.6c-1,0.4-1.9,0.9-2.6,1.5c-0.7,0.7-1.2,1.4-1.6,2.2 c-0.4,0.8-0.6,1.7-0.6,2.7c0,1,0.2,1.9,0.6,2.7c0.4,0.9,0.9,1.6,1.6,2.3c0.7,0.7,1.5,1.2,2.6,1.5c1,0.4,2.2,0.6,3.5,0.6 c1.3,0,2.5-0.2,3.5-0.6c1-0.4,1.9-0.9,2.6-1.5c0.7-0.6,1.2-1.4,1.6-2.2c0.4-0.9,0.6-1.8,0.6-2.7c0-0.9-0.2-1.8-0.6-2.7 c-0.4-0.8-0.9-1.6-1.6-2.2c-0.7-0.6-1.6-1.1-2.6-1.5C187.6,36.5,186.4,36.4,185.1,36.4z"/> </g> <g> <path class="st1" d="M371.9,36.4c-1.3,0-2.5,0.2-3.5,0.6c-1,0.4-1.9,0.9-2.6,1.5c-0.7,0.7-1.2,1.4-1.6,2.2 c-0.4,0.8-0.6,1.7-0.6,2.7c0,1,0.2,1.9,0.6,2.7c0.4,0.9,0.9,1.6,1.6,2.3c0.7,0.7,1.5,1.2,2.6,1.5c1,0.4,2.2,0.6,3.5,0.6 c1.3,0,2.5-0.2,3.5-0.6c1-0.4,1.9-0.9,2.6-1.5c0.7-0.6,1.2-1.4,1.6-2.2c0.4-0.9,0.6-1.8,0.6-2.7c0-0.9-0.2-1.8-0.6-2.7 c-0.4-0.8-0.9-1.6-1.6-2.2c-0.7-0.6-1.6-1.1-2.6-1.5C374.4,36.6,373.2,36.4,371.9,36.4z"/> </g> <g> <path class="st0" d="M235.3,62.4h-9.4V33h-14.5v-8.8h38.4V33h-14.5V62.4z"/> </g> <g> <path class="st0" d="M278.2,54.1h-16l-4.2,8.3h-10.3l19.6-38.3h5.8l19.7,38.3h-10.4L278.2,54.1z M266.1,46.4h8.2l-4.1-8.6 L266.1,46.4z"/> </g> <g> <path class="st0" d="M33.9,57.1l8.7,0c0-8.9,7.3-16.1,16.2-16s16.1,7.3,16,16.2l8.7,0c0.1-13.7-11-24.9-24.7-24.9 S34,43.4,33.9,57.1z"/> </g> <g> <path class="st0" d="M33.7,73c9.3,0,18.1-3.4,25-9.6c6.8,6.3,15.5,9.8,24.9,9.9l0-8.7c-7.5,0-14.5-3-19.7-8.3l-5.1-5.2l-5.2,5.1 c-5.3,5.3-12.4,8.1-19.8,8.1L33.7,73z"/> </g> <g> <path class="st0" d="M19.7,56c0.1-21.5,17.7-38.9,39.2-38.8s38.9,17.7,38.8,39.2l-0.2,31.5l-78-0.4L19.7,56z M89,56.3 C89.1,39.6,75.6,26,58.9,25.9C42.2,25.8,28.5,39.3,28.4,56l-0.1,22.8l60.6,0.3L89,56.3z"/> </g> </svg>`;

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Montserrat:wght@600;700;800&display=swap" rel="stylesheet">`;

// Слагане на началния екран: с манифеста иконата се отваря като приложение — без
// адресна лента и без ключа пред очите. Ключът пътува в `start_url`, затова
// манифестът се генерира за всеки ключ поотделно.
const PWA = (k) => `<link rel="manifest" href="?view=manifest&k=${encodeURIComponent(k)}">
<link rel="apple-touch-icon" href="https://motamo.bg/icons/icon-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="MOTAMO Цех">
<meta name="theme-color" content="#FF0000">`;

function manifest(k, owner) {
  const enc = encodeURIComponent(k);
  const isPoint = TG.pointKey() && k === TG.pointKey();
  const isSklad = (TG.skladKey() && k === TG.skladKey()) || isStaff(k);
  // Инсталираното приложение тръгва към ЕКРАНА НА РОЛЯТА: собственик → хъб; точка → формата;
  // склад/персонал → началната на склада. (Преди всички не-собственици отиваха към view=shop,
  // затова складът се инсталираше на грешен екран и „искаше токен".)
  const start = owner ? "/api/transfer?k=" + enc
    : isPoint ? "/api/transfer?view=shop&k=" + enc
    : isSklad ? "/api/transfer?view=home&k=" + enc
    : "/api/transfer?k=" + enc;
  return {
    name: owner ? "MOTAMO Цех" : isSklad ? "MOTAMO Склад" : "Заявка към цеха",
    short_name: owner ? "Цех" : isSklad ? "Склад" : "Заявка",
    description: owner
      ? "Заявки от точката, складът на цеха, производство и стокови."
      : isSklad ? "Заявки от точката, изпращане към точката, поръчки към доставчик, склад."
      : "Заявка към цеха — какво да донесат в точката.",
    start_url: start,
    scope: "/api/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#FBF8F3",
    theme_color: "#FF0000",
    lang: "bg",
    icons: [
      { src: "https://motamo.bg/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "https://motamo.bg/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" }
    ],
    shortcuts: owner ? [
      { name: "Складът на цеха", url: "/api/transfer?view=stock&k=" + encodeURIComponent(k) },
      { name: "Заявки от точката", url: "/api/transfer?view=cex&k=" + encodeURIComponent(k) }
    ] : []
  };
}

const CSS = `
:root{
  --sun:#FF0000;--sun-deep:#CC0000;--wood:#C8A46A;--matcha:#2E7D53;
  --bg:#FAF8F5;--card:#FFFFFF;--line:#E6E1DA;--fg:#111111;--dim:#6B6B6B;
  --field:#FFFFFF;--zebra:#FBF9F6;--bar:#FFFFFF;--chip:#F1EDE7;
  --okbg:#E9F7EE;--okfg:#0E5A28;--errbg:#FDECEC;--errfg:#B3160E;
  --infbg:#FFF6E5;--inffg:#7A4E00;--veil:rgba(250,248,245,.92);
  --font-d:"Unbounded",system-ui,sans-serif;--font-b:"Manrope",system-ui,sans-serif;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#0E0F12;--card:#16181D;--line:#272A31;--fg:#F2F2F3;--dim:#9A9DA5;
  --field:#0A0B0E;--zebra:#131519;--bar:#16181D;--chip:#232730;
  --okbg:#0F2E1E;--okfg:#7EE2A8;--errbg:#33100F;--errfg:#FF8A80;
  --infbg:#2A2010;--inffg:#F0C889;--veil:rgba(10,11,14,.92);
}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 var(--font-b)}
header{position:sticky;top:0;z-index:5;background:var(--card);border-bottom:1px solid var(--line);
  padding:10px 14px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;
  box-shadow:0 1px 0 rgba(0,0,0,.04)}
header .logo{height:26px;width:97px;flex:0 0 auto;color:var(--fg);display:block}
header .logo svg{height:100%;width:100%;display:block}
h1{font-family:var(--font-d);font-size:17px;margin:0;letter-spacing:-.01em;flex:1 1 auto}
h1 small{display:block;font-family:var(--font-b);font-size:12px;color:var(--dim);font-weight:400;letter-spacing:0;margin-top:2px}
.wrap{padding:12px 14px 96px;max-width:900px;margin:0 auto}
table{width:100%;border-collapse:collapse}
th,td{padding:11px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
tbody tr:nth-child(even) td,table tr:nth-child(even) td{background:var(--zebra)}
th{font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.08em;font-weight:800;background:transparent!important}
td{font-size:16px}
td.num,th.num{text-align:right;white-space:nowrap}
input[type=number]{width:96px;padding:10px;font-size:17px;font-family:var(--font-b);font-weight:600;
  border-radius:10px;border:1.5px solid var(--line);background:var(--field);color:var(--fg);text-align:right}
input[type=number]:focus{outline:none;border-color:var(--sun);box-shadow:0 0 0 3px rgba(255,0,0,.16)}
button{padding:11px 18px;border-radius:12px;border:0;font-family:var(--font-b);font-size:15px;font-weight:800;
  cursor:pointer;background:var(--sun);color:#fff;letter-spacing:.01em}
button:active{background:var(--sun-deep)}
button.ghost{background:var(--chip);color:var(--fg)}
button:disabled{opacity:.45;cursor:default}
.neg{color:var(--sun);font-weight:800}.zero{color:var(--dim)}
.msg{padding:11px 13px;border-radius:12px;margin:10px 0;font-size:14px;display:none;font-weight:600}
.msg.ok{display:block;background:var(--okbg);color:var(--okfg)}
.msg.err{display:block;background:var(--errbg);color:var(--errfg)}
.msg.info{display:block;background:var(--infbg);color:var(--inffg)}
.bar{position:fixed;left:0;right:0;bottom:0;background:var(--bar);border-top:1px solid var(--line);
  padding:10px 14px;display:flex;gap:10px;align-items:center;justify-content:space-between;
  box-shadow:0 -2px 12px rgba(0,0,0,.06)}
/* Заглавие на група — с червена чертичка, за да личи (беше почти невидимо). */
.grp{font-family:var(--font-d);font-size:12px;color:var(--fg);text-transform:uppercase;letter-spacing:.1em;
  padding:22px 0 6px!important;background:transparent!important;border-bottom:0!important}
.grp span{border-left:3px solid var(--sun);padding-left:9px;display:inline-block}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;margin:12px 0}
.pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:800}
.pill.pending{background:var(--infbg);color:var(--inffg)}
.pill.done{background:var(--okbg);color:var(--okfg)}
.pill.partial{background:var(--infbg);color:var(--inffg)}
.pill.failed{background:var(--errbg);color:var(--errfg)}
.pill.processing{background:var(--chip);color:var(--dim)}
.pill.cancelled{background:var(--chip);color:var(--dim)}
.days{display:flex;gap:8px;overflow-x:auto;padding:4px 0 10px;-webkit-overflow-scrolling:touch}
.days button{flex:0 0 auto;background:var(--chip);color:var(--dim);font-weight:700;padding:9px 16px;border-radius:999px;font-size:14px}
.days button.on{background:var(--sun);color:#fff}
.days button .b{display:inline-block;margin-left:6px;background:#fff;color:var(--sun);border-radius:999px;padding:0 7px;font-size:11px;font-weight:800}
.days button:not(.on) .b{background:var(--sun);color:#fff}
.head{display:flex;justify-content:space-between;align-items:center;gap:10px;cursor:pointer;flex-wrap:wrap}
.head .t{font-family:var(--font-d);font-size:16px}
.head .s{color:var(--dim);font-size:13px;font-weight:600}
.body{display:none;margin-top:10px}.open .body{display:block}
.head .caret{color:var(--dim);font-size:13px}
.docs{margin-top:10px;color:var(--dim);font-size:13px;border-top:1px dashed var(--line);padding-top:8px}
.sent{color:var(--matcha);font-weight:800}.cut{color:var(--sun);font-weight:800}
.tabs{display:flex;gap:6px}
.tabs button{background:var(--chip);color:var(--dim);padding:9px 15px;font-size:14px;font-weight:700}
.tabs button.on{background:var(--sun);color:#fff}
/* Докато Barsy работи (няколко секунди при много редове) целият екран се
   заключва — иначе се натиска пак и пак. */
#busy{position:fixed;inset:0;z-index:99;background:var(--veil);display:none;
  align-items:center;justify-content:center;flex-direction:column;gap:18px;padding:24px;text-align:center}
#busy.on{display:flex}
#busy .sp{width:56px;height:56px;border:5px solid var(--line);border-top-color:var(--sun);border-radius:50%;animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
#busy .tx{font-family:var(--font-d);font-size:19px}
#busy .sub{font-size:14px;color:var(--dim);max-width:320px;font-weight:600}
.pk{display:inline-block;background:var(--chip);color:var(--dim);border-radius:7px;padding:2px 7px;font-size:12px;margin-left:6px;white-space:nowrap;font-weight:700}
.conv{font-size:12px;color:var(--matcha);margin-top:4px;height:15px;font-weight:700}
.sub2{display:block;font-size:12px;color:var(--dim);font-weight:600;margin-top:2px}
/* Телефон: лентата долу трябва да остане НА ЕДИН ред — иначе изяжда екрана. */
@media (max-width:430px){
  .bar{padding:8px 10px;gap:8px}
  .bar button{padding:12px 14px;font-size:14px}
  .bar #cnt{font-size:12px;line-height:1.25}
  .hidesm{display:none}
  h1{font-size:14px}
  header{padding:9px 12px;gap:9px}
  header .logo{height:21px;width:78px}
  td{font-size:15px}
  th,td{padding:10px 6px}
  input[type=number]{width:84px;padding:9px}
}
/* ★ 05.11 — нов вид (дизайн система Motamo): топло платно, червено от логото, Montserrat + Inter, меки плочки, плаваща лента. */
:root{--sun:#E30613;--sun-deep:#B3040E;--matcha:#2E7D32;--bg:#F5F2EC;--card:#FFFFFF;--line:#E7E3DA;--fg:#141414;--dim:#6A6862;
  --field:#FFFFFF;--zebra:transparent;--bar:#FFFFFF;--chip:#EBE7DE;--okbg:#E3F1E4;--okfg:#1F5F24;--errbg:#FDE4E5;--errfg:#B3040E;
  --infbg:#FBEFD9;--inffg:#7A4E00;--veil:rgba(245,242,236,.92);--font-d:"Montserrat",system-ui,sans-serif;--font-b:"Inter",system-ui,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#0F0E0D;--card:#1A1918;--line:#2C2926;--fg:#F5F3EE;--dim:#A6A39B;--field:#100F0E;--bar:#1A1918;
  --chip:#26231F;--okbg:#12301A;--okfg:#8FD39A;--errbg:#3A1214;--errfg:#FF8A80;--infbg:#2E2410;--inffg:#F0C889;--veil:rgba(15,14,13,.92)}}
body{font-family:var(--font-b);-webkit-font-smoothing:antialiased}
header{background:var(--bg);border-bottom:0;box-shadow:none;padding:14px 16px 6px}
header .logo{height:28px;width:104px}
h1{font-family:var(--font-d);font-weight:800;font-size:21px;letter-spacing:-.01em}
h1 small{font-family:var(--font-b);font-weight:500}
.wrap{padding:8px 16px calc(120px + env(safe-area-inset-bottom,0px))}
.card{border-radius:26px;padding:16px 18px;box-shadow:none}
button{border-radius:999px;padding:13px 22px;font-weight:700;font-size:15px;letter-spacing:0}
button.ghost{background:var(--chip);color:var(--fg)}
input[type=number]{border-radius:14px;border-color:var(--line);font-family:var(--font-d);font-weight:800;font-size:18px}
input[type=number]:focus{border-color:var(--sun);box-shadow:0 0 0 3px rgba(227,6,19,.16)}
th{font-weight:700;letter-spacing:.06em}
th,td{border-bottom:1px solid var(--line)}
.bar{left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));border:1px solid var(--line);border-radius:28px;padding:10px 12px 10px 18px;box-shadow:0 12px 32px rgba(0,0,0,.16)}
.msg{border-radius:18px}
.pill{font-weight:700;padding:4px 11px}
.days button{padding:10px 18px;font-weight:600}
.days button.on,.tabs button.on{background:var(--fg);color:var(--bg)}
.days button.on .b{background:var(--sun);color:#fff}
.hub{gap:12px}
.hub a{border-radius:26px;padding:18px 20px;box-shadow:none}
.hub b{font-family:var(--font-d);font-weight:700;font-size:18px}
.hub .go{width:38px;height:38px;border-radius:50%;background:var(--chip);color:var(--fg);display:grid;place-items:center;font-size:20px}
.hub a:active{transform:scale(.985)}
.nav a{background:var(--chip);color:var(--dim);font-weight:600}
.nav span.on{background:var(--fg);color:var(--bg)}
.head .t{font-family:var(--font-d);font-weight:700}
header a:not(.logo),.top a{color:var(--fg);font-weight:600;text-decoration:none}
@media (max-width:430px){
  header{padding:12px 14px 4px}
  header .logo{height:24px;width:90px}
  h1{font-size:17px}
  .bar{padding:8px 10px 8px 14px}
}
`;

function shopPage(k) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Заявка към цеха</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}
select.q.tpl{width:100%;min-width:0;max-width:150px;padding:10px 6px;font:inherit;font-size:15px;border-radius:10px;border:1px solid var(--line);background:var(--card,#1c1f24);color:inherit}
select.q.tpl:not([value=""]){border-color:var(--sun)}
/* ★ 05.11 — Брак и Зареждане: карти вместо таблица (нов вид) */
#brt{display:block;border:0}#brt tbody{display:block}
#brt tr{display:flex;align-items:center;gap:10px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:12px 14px;margin-bottom:10px}
#brt th{display:none}#brt td{border:0!important;padding:0;background:transparent!important}
#brt td:first-child{flex:1;min-width:0;font-weight:700;font-size:16px}
#brt td:nth-child(2){font-size:12.5px;color:var(--dim);text-align:right}#brt td:nth-child(2):before{content:"на склад ";}
#brt td.num:last-child input{width:92px;height:48px}
.zar{background:var(--card);border:1px solid var(--line);border-radius:22px;padding:14px 16px;margin-bottom:10px}
.zar .r1{display:flex;justify-content:space-between;align-items:center;gap:10px}
.zar .n{font-weight:700;font-size:16px}.zar .q{font:800 22px var(--font-d);font-variant-numeric:tabular-nums}
.zar .r2{display:flex;justify-content:space-between;align-items:center;font-size:12.5px;color:var(--dim);margin-top:8px}
.zar .tg{font-weight:700;padding:3px 10px;border-radius:999px;font-size:12px}
.zar .tg.bad{background:var(--errbg);color:var(--errfg)}.zar .tg.good{background:var(--okbg);color:var(--okfg)}
</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Заявка към цеха<small>точка Каравелов · какво да донесат</small></h1>
${homeBtn(k)}<span class="tabs"><button id="t1" class="on" onclick="tab(1)">Нова заявка</button><button id="t2" onclick="tab(2)">История</button><button id="t3" onclick="tab(3)">Брак</button><button id="t4" onclick="tab(4)">Зареждане</button></span></header>
<div class="wrap">
  ${navBar(k, "shop")}
  <div id="msg" class="msg info">Зареждам наличностите…</div>
  <div id="p1"><div style="margin:0 0 8px"><button class="ghost" onclick="suggest()">💡 Предложение</button></div><table id="tbl"></table></div>
  <div id="p2" style="display:none"><div id="days" class="days"></div><div id="hist"></div></div>
  <div id="p4" style="display:none"><p style="margin:6px 0 12px;color:var(--dim);font-size:14px">Съставките, които идват с доставка директно на точката (не от цеха): колко има сега и колко да се заредят за седмицата. Само за преглед — какво си заредил, кажи на Ясен.</p><div id="zl"><div class="card" style="color:var(--dim)">Зареждам…</div></div></div>
  <div id="p3" style="display:none"><p style="margin:6px 0 12px;color:var(--dim);font-size:14px">Напиши колко брак има (развалено, изхвърлено, изпуснато) по всеки артикул — и вечер колко е останало от пресните заготовки. Записва се като брак в Barsy и се сверява със системата. Ако няма, натисни „Няма брак".</p><table id="brt"></table><div style="display:flex;gap:8px;margin-top:12px"><button id="brsend" onclick="brakSend(false)">Запиши брака</button><button class="ghost" onclick="brakSend(true)">Няма брак</button></div></div>
</div>
<div class="bar" id="bar">
  <span id="cnt" style="color:var(--dim);font-size:14px">—</span>
  <span style="display:flex;gap:8px;align-items:center"><button class="ghost" onclick="reload()">↻<span class="hidesm"> Наличности</span></button>
  <button id="send" onclick="send()" disabled>Изпрати</button></span>
</div>
<div id="busy"><div class="sp"></div><div class="tx">Изпраща се…</div><div class="sub" id="busysub">Не натискай пак.</div></div>
<script>
var K=${JSON.stringify(k)},items=[],DRAFT='motamo-transfer-draft';
function $(i){return document.getElementById(i)}
function msg(t,c){var m=$('msg');m.className='msg '+(c||'info');m.textContent=t}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(b){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({token:K},b))}).then(function(r){return r.text().then(function(t){try{return JSON.parse(t)}catch(e){return {ok:false,error:'unavailable',message:'Сървърът не отговаря (код '+r.status+'). Най-често Barsy е недостъпен — опитай след 1–2 минути.'}}})})}
function draft(){try{return JSON.parse(localStorage.getItem(DRAFT)||'{}')}catch(e){return{}}}
function saveDraft(){var d={};document.querySelectorAll('.q').forEach(function(i){if(i.value)d[i.dataset.id]=i.value});try{localStorage.setItem(DRAFT,JSON.stringify(d))}catch(e){}conv();count()}
function count(){var n=0;document.querySelectorAll('.q').forEach(function(i){if(Number(i.value)>0)n++});$('cnt').textContent=n?(n+' продукта в заявката'):'нищо не е въведено';$('send').disabled=!n}
function render(){var d=draft(),h='<tr><th>Продукт</th><th class="num">Имам</th><th class="num">Искам</th></tr>',lastZ=null;
items.forEach(function(it){var z=it.zag?'Заготовки':'Суровини и други';if(z!==lastZ){lastZ=z;h+='<tr><td colspan="3" class="grp"><span>'+z+'</span></td></tr>'}
var st=it.shop_stock,cls=st<0?'neg':(st===0?'zero':''),p=it.pack||(it.tpl&&it.tpl.name!=='кг'?it.tpl:null);
var have=p?(Math.round(st/p.size)+' '+p.plural):(Math.round(st*1000)/1000+' '+esc(it.unit));
h+='<tr><td>'+esc(it.name)+(p&&!it.tpl?' <span class="pk">по '+esc(p.name)+' '+(p.size*1000)+' г</span>':'')+(it.hint?' <span class="pk">'+esc(it.hint)+'</span>':'')+(it.missing?' <span class="pk" style="color:var(--sun)">липсва в '+esc(it.missing)+'</span>':'')+'</td>'+
'<td class="num '+cls+'">'+have+'</td>'+
'<td class="num">'+(it.tpl?tplSel(it,d[it.cex_id]):'<input class="q" type="number" min="0" step="any" inputmode="decimal" data-id="'+it.cex_id+'" data-size="'+(p?p.size:'')+'" value="'+(d[it.cex_id]||'')+'" oninput="saveDraft()">'+
(p?'<div class="conv" id="cv'+it.cex_id+'"></div>':''))+'</td></tr>'});
$('tbl').innerHTML=h;conv();count()}
/* 03.11 — „💡 Предложение": попълва полетата (НЕ праща); до всяко пише средната дневна нужда и колко има. Момичетата променят и натискат „Изпрати". */
function suggest(){msg('Смятам предложение…','info');api({action:'suggest_request'}).then(function(j){if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}
var d=draft();(j.suggestions||[]).forEach(function(s){d[s.cex_id]=String(s.input)});try{localStorage.setItem(DRAFT,JSON.stringify(d))}catch(e){}
render();(j.suggestions||[]).forEach(function(s){var i=document.querySelector('.q[data-id="'+s.cex_id+'"]');if(!i)return;var td=i.parentNode;var n=document.createElement('div');n.className='conv';n.textContent='средно '+String(s.per_day).replace('.',',')+'/ден · има '+String(s.stock).replace('.',',');td.appendChild(n)});
msg('💡 Предложение за утре: средно на ден за последните '+j.days+' дни ('+j.from+' – '+j.to+') минус наличното, '+j.count+' продукта. Провери, промени и натисни „Изпрати".','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
/* Шаблон: меню с разрешените бройки опаковки; до всяка — колко прави в кг/л/бр. */
function tplSel(it,cur){var t=it.tpl,h='<select class="q tpl" data-id="'+it.cex_id+'" data-size="'+t.size+'" onchange="saveDraft()"><option value="">—</option>';
t.choices.forEach(function(c){var base=Math.round(c*t.size*1000)/1000;var lbl=(t.name==='кг'?(String(base).replace('.',',')+' '+esc(it.unit)):(c+' '+esc(c===1?t.name:t.plural)+' · '+String(base).replace('.',',')+' '+esc(it.unit)));h+='<option value="'+c+'"'+(String(cur)===String(c)?' selected':'')+'>'+lbl+'</option>'});
return h+'</select>'}
/* Полето е в опаковки — под него се изписва колко прави в кг, за да няма съмнение. */
function conv(){items.forEach(function(it){if(!it.pack||it.tpl)return;var i=document.querySelector('.q[data-id="'+it.cex_id+'"]'),e=$('cv'+it.cex_id);if(!i||!e)return;
var n=Number(i.value);e.textContent=n>0?('= '+(Math.round(n*it.pack.size*1000)/1000)+' '+it.unit):''})}
function reload(){msg('Зареждам наличностите…','info');api({action:'list'}).then(function(j){if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}items=j.items||[];render();msg('Наличности от точката \\u00b7 '+j.for_date+'. Червено = на минус. Въведи колко искаш и натисни „Изпрати".','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
/* Полето може да е в опаковки — тук се превръща в базовата единица, защото
   заявката и документите работят само с нея. */
function send(){var rows=[];document.querySelectorAll('.q').forEach(function(i){var v=Number(i.value);if(!(v>0))return;
var sz=Number(i.dataset.size);rows.push({cex_id:Number(i.dataset.id),qty:sz>0?Math.round(v*sz*1000)/1000:v})});
if(!rows.length){msg('Нищо не е въведено.','err');return}
if(!confirm('Изпращам заявка с '+rows.length+' продукта към цеха. Продължавам?'))return;
busy('Изпраща се…','Заявката тръгва към цеха. Не натискай пак.');
api({action:'create_request',items:rows,note:null}).then(function(j){free();if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}
try{localStorage.removeItem(DRAFT)}catch(e){}
document.querySelectorAll('.q').forEach(function(i){i.value=''});count();
msg('\\u2713 Заявката е изпратена ('+(j.items_count||rows.length)+' продукта). Цехът я вижда.','ok')}).catch(function(e){free();msg('Мрежова грешка: '+e,'err')})}
function busy(t,s){var b=$('busy');b.querySelector('.tx').textContent=t;$('busysub').textContent=s||'';b.className='on';
document.querySelectorAll('button').forEach(function(x){x.disabled=true})}
function free(){$('busy').className='';document.querySelectorAll('button').forEach(function(x){x.disabled=false});count()}

/* ── История: същата лента с дати като в цеха, но тук се чете „поиска / дойде" ── */
var ALL=[],DATES=[],SEL=null,OPEN={},TODAY='';
var LBL={pending:'чака цеха',processing:'в процес',done:'донесена',partial:'частична',failed:'пропадна',cancelled:'отказана'};
function n3(v){return Math.round(Number(v)*1000)/1000}
function hhmm(s){var d=new Date(s);return isNaN(d)?'':('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2)}
function dlabel(d){if(d===TODAY)return 'Днес';var y=new Date(Date.parse(TODAY)-864e5).toISOString().slice(0,10);if(d===y)return 'Вчера';var p=d.split('-');return p[2]+'.'+p[1]}
function tab(n){$('t1').className=n===1?'on':'';$('t2').className=n===2?'on':'';$('t3').className=n===3?'on':'';$('t4').className=n===4?'on':'';
$('p1').style.display=n===1?'':'none';$('p2').style.display=n===2?'':'none';$('p3').style.display=n===3?'':'none';$('p4').style.display=n===4?'':'none';$('bar').style.display=n===1?'':'none';
if(n===2)hist();if(n===3)brakDraw();if(n===4)zarDraw()}
/* 05.11 — „Зареждане": седмичният списък на съставките без цеха (само четене) */
var ZLOADED=false;
function zfmt(x){return String(Math.round(x*100)/100).replace('.',',')}
function zarDraw(){if(ZLOADED)return;
api({action:'direct_list'}).then(function(j){if(!j.ok){$('zl').innerHTML='<div class="card" style="color:var(--dim)">Не успях да прочета списъка. Опитай пак след малко.</div>';return}
ZLOADED=true;var h='';(j.rows||[]).forEach(function(r){var need=r.load>0,neg=r.stock<0;
h+='<div class="zar"><div class="r1"><span class="n">'+esc(r.name)+'</span><span class="q"'+(neg?' style="color:var(--sun)"':'')+'>'+zfmt(r.stock)+' '+esc(r.unit)+'</span></div>'+
'<div class="r2"><span>седмица ≈ '+zfmt(r.week)+' '+esc(r.unit)+'</span><span class="tg '+(need?'bad':'good')+'">'+(neg?'В минус':need?'Зареди '+zfmt(r.load):'Достатъчно')+'</span></div></div>'});
$('zl').innerHTML=h||'<div class="card" style="color:var(--dim)">Няма данни.</div>'}).catch(function(){$('zl').innerHTML='<div class="card" style="color:var(--dim)">Мрежова грешка.</div>'})}
/* 02.11 — „Брак" за деня: пресните заготовки; вечер се пише колко е останало → брак в Barsy на точката */
function brakDraw(){var h='<tr><th>Артикул</th><th class="num">В системата</th><th class="num">Брак (колко)</th></tr>';
items.filter(function(it){return !it.missing}).slice().sort(function(a,b){return (b.zag?1:0)-(a.zag?1:0)}).forEach(function(it){h+='<tr><td>'+esc(it.name)+'</td><td class="num">'+(Math.round(it.shop_stock*100)/100)+' '+esc(it.unit)+'</td><td class="num"><input class="bq" type="number" min="0" step="any" inputmode="decimal" data-id="'+it.cex_id+'" data-name="'+esc(it.name)+'" data-unit="'+esc(it.unit)+'"></td></tr>'});
$('brt').innerHTML=h}
function brakSend(none){var rows=[],list=[],big=[];if(!none){document.querySelectorAll('.bq').forEach(function(i){var v=Number(i.value);if(v>0){var u=i.dataset.unit,kg=u==='кг'||u==='л',t=i.dataset.name+' — '+String(v).replace('.',',')+' '+u;rows.push({cex_id:Number(i.dataset.id),name:i.dataset.name,qty:v});list.push(t);if(v>=(kg?10:100))big.push(t+(kg?' (ако са грамове, пиши '+String(v/1000).replace('.',',')+')':''))}});
if(big.length){msg('Прекалено много, провери: '+big.join('; '),'err');return}
if(!rows.length){msg('Нищо не е въведено. Ако няма брак, натисни „Няма брак".','err');return}}
if(!confirm(none?'Записвам: днес НЯМА брак. Продължавам?':'Записвам брак:\\n'+list.join('\\n')+'\\nПродължавам?'))return;
busy('Записва се…','Не натискай пак.');
api({action:'brak_save',items:rows,none:!!none}).then(function(j){free();if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}msg(none?'\\u2713 Записано: днес няма брак.':'\\u2713 Бракът е записан ('+rows.length+' заготовки).','ok');document.querySelectorAll('.bq').forEach(function(i){i.value=''})}).catch(function(e){free();msg('Мрежова грешка: '+e,'err')})}
function pick(d){SEL=d;drawDays();drawHist()}
function drawDays(){var h='';DATES.forEach(function(x){h+='<button class="'+(x.date===SEL?'on':'')+'" onclick="pick(&quot;'+x.date+'&quot;)">'+dlabel(x.date)+'</button>'});$('days').innerHTML=h}
function drawHist(){var rs=ALL.filter(function(r){return r.for_date===SEL});
if(!rs.length){$('hist').innerHTML='<div class="card" style="color:var(--dim)">Няма заявки за този ден.</div>';return}
var h='';rs.forEach(function(r){var it=r.items||[],op=OPEN[r.id];
h+='<div class="card'+(op?' open':'')+'"><div class="head" onclick="tg(&quot;'+esc(r.id)+'&quot;)">'+
'<span><span class="t">'+hhmm(r.created_at)+'</span> <span class="s">'+it.length+' продукта'+(r.parent_id?' · остатък':'')+'</span></span>'+
'<span><span class="pill '+esc(r.status)+'">'+esc(LBL[r.status]||r.status)+'</span> <span class="caret">'+(op?'▲':'▼')+'</span></span></div>'+
'<div class="body"><table><tr><th>Продукт</th><th class="num">Поиска</th><th class="num">Дойде</th></tr>';
it.forEach(function(x){var s=x.sent,p=x.pack;
h+='<tr><td>'+esc(x.name)+(p?'<span class="sub2">'+n3(p.count)+' '+esc(p.plural)+'</span>':'')+'</td><td class="num">'+n3(x.qty)+' '+esc(x.unit||'')+'</td>'+
'<td class="num '+(s==null?'':(Number(s)<Number(x.qty)?'cut':'sent'))+'">'+(s==null?'—':n3(s))+'</td></tr>'});
h+='</table>';
if(r.status==='done')h+='<div class="docs">зареждане №'+esc(r.shop_doc_id||'?')+'</div>';
if(r.error)h+='<div class="msg err" style="display:block">'+esc(r.error)+'</div>';
h+='</div></div>'});
$('hist').innerHTML=h}
function tg(id){OPEN[id]=!OPEN[id];drawHist()}
function hist(){msg('Зареждам историята…','info');api({action:'list_requests',days:14}).then(function(j){if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}
ALL=j.requests||[];DATES=j.dates||[];TODAY=j.today;
if(!DATES.length){$('days').innerHTML='';$('hist').innerHTML='';msg('Няма заявки в последните 14 дни.','info');return}
if(!SEL||!DATES.some(function(x){return x.date===SEL}))SEL=DATES[0].date;
drawDays();drawHist();msg('Последните 14 дни. Клик на заявка я отваря.','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
reload();
</script></body></html>`;
}

function cexPage(k) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Заявки от точката</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Заявки от точката<small>цех · прехвърляне към Каравелов</small></h1>
${homeBtn(k)}<button class="ghost" id="bell" onclick="bell()">🔔<span class="hidesm"> Известия</span></button>
<button class="ghost" onclick="load()">↻<span class="hidesm"> Опресни</span></button></header>
<div class="wrap">${navBar(k, "cex")}<div id="days" class="days"></div><div id="msg" class="msg info">Зареждам…</div><div id="list"></div></div>
<div id="busy"><div class="sp"></div><div class="tx">Обработва се…</div><div class="sub" id="busysub">Не натискай пак — Barsy записва документите.</div></div>
<script>
var K=${JSON.stringify(k)};var ZAGIDS=${JSON.stringify(ZAG)};
function $(i){return document.getElementById(i)}
/* Съобщението е най-горе, а бутоните са долу в разгънатата карта — без това
   скролване изглежда, че натискаш и „нищо не става". */
function msg(t,c,scroll){var m=$('msg');m.className='msg '+(c||'info');m.textContent=t;
if(scroll){try{m.scrollIntoView({behavior:'smooth',block:'center'})}catch(e){window.scrollTo(0,0)}}}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(b){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({token:K},b))}).then(function(r){return r.text().then(function(t){try{return JSON.parse(t)}catch(e){return {ok:false,error:'unavailable',message:'Сървърът не отговаря (код '+r.status+'). Най-често Barsy е недостъпен — опитай след 1–2 минути.'}}})})}
var ALL=[],DATES=[],SEL=null,OPEN={};
var LBL={pending:'чака',processing:'в процес',done:'изпълнена',partial:'частична',failed:'пропадна',cancelled:'отказана'};
function n3(v){return Math.round(Number(v)*1000)/1000}
function hhmm(s){var d=new Date(s);return isNaN(d)?'':('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2)}
function dlabel(d,today){if(d===today)return 'Днес';var y=new Date(Date.parse(today)-864e5).toISOString().slice(0,10);if(d===y)return 'Вчера';var p=d.split('-');return p[2]+'.'+p[1]}
function renderDays(today){var h='';DATES.forEach(function(x){h+='<button class="'+(x.date===SEL?'on':'')+'" onclick="pick(&quot;'+x.date+'&quot;)">'+dlabel(x.date,today)+(x.pending?'<span class="b">'+x.pending+'</span>':'')+'</button>'});$('days').innerHTML=h}
function pick(d){SEL=d;renderDays(TODAY);renderList()}
function renderList(){
var rs=ALL.filter(function(r){return r.for_date===SEL});
if(!rs.length){$('list').innerHTML='<div class="card" style="color:var(--dim)">Няма заявки за този ден.</div>';return}
var h='';rs.forEach(function(r){var it=r.items||[],op=OPEN[r.id];
var sum=0;it.forEach(function(x){sum+=Number(x.sent!=null?x.sent:x.qty)});
h+='<div class="card'+(op?' open':'')+'"><div class="head" onclick="tog(&quot;'+esc(r.id)+'&quot;)">'+
'<span><span class="t">'+hhmm(r.created_at)+'</span> <span class="s">'+it.length+' продукта'+(r.parent_id?' · остатък':'')+'</span></span>'+
'<span><span class="pill '+esc(r.status)+'">'+esc(LBL[r.status]||r.status)+'</span> <span class="caret">'+(op?'▲':'▼')+'</span></span></div>'+
'<div class="body">';
var edit=(r.status==='pending');
h+='<table><tr><th>Продукт</th><th class="num">Искат</th><th class="num">'+(edit?'Изпращам':'Тръгна')+'</th><th class="num">В цеха</th></tr>';
it.forEach(function(x){
var stock=x.cex_stock,low=(stock!=null&&stock<x.qty),p=x.pack;
h+='<tr><td>'+esc(x.name)+(p?'<span class="sub2">'+n3(p.count)+' '+esc(p.plural)+' по '+(p.size*1000)+' г</span>':'')+'</td><td class="num">'+n3(x.qty)+' '+esc(x.unit||'')+'</td>';
if(edit){h+='<td class="num"><input class="q" type="number" min="0" step="any" inputmode="decimal" data-r="'+esc(r.id)+'" data-id="'+x.cex_id+'" data-max="'+(stock==null?'':stock)+'" value="'+n3(Math.min(x.qty,stock==null?x.qty:Math.max(0,stock)))+'" oninput="chk(this)"></td>'}
else{var s=x.sent;h+='<td class="num '+(s==null?'':(Number(s)<Number(x.qty)?'cut':'sent'))+'">'+(s==null?'—':n3(s))+'</td>'}
h+='<td class="num'+(low?' neg':'')+'">'+(stock==null?'—':n3(stock))+(edit&&low&&ZAGIDS.indexOf(Number(x.cex_id))>=0?'<br><button class="ghost" style="margin-top:4px;padding:4px 8px;font-size:12px" onclick="produce('+Number(x.cex_id)+','+(Number(x.qty)-Math.max(0,Number(stock)))+',&quot;'+esc(x.name)+'&quot;)">Произведи '+n3(Number(x.qty)-Math.max(0,Number(stock)))+'</button>':'')+'</td></tr>'});
h+='</table>';
if(r.error)h+='<div class="msg err" style="display:block">'+esc(r.error)+'</div>';
if(r.status==='done')h+='<div class="docs">цех прехвърляне №'+esc(r.cex_doc_id||'?')+' · точка зареждане №'+esc(r.shop_doc_id||'?')+'</div>';
if(edit)h+='<div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap"><button onclick="run(&quot;'+esc(r.id)+'&quot;,true)">Издай документите</button><button class="ghost" onclick="cancelReq(&quot;'+esc(r.id)+'&quot;)">Откажи</button></div>';
if(r.status==='partial')h+='<div style="margin-top:12px"><button onclick="run(&quot;'+esc(r.id)+'&quot;,true)">Опитай пак точката</button></div>';
h+='</div></div>'});
$('list').innerHTML=h}
function prodCall(b,n){n=n||0;return api(b).then(function(j){if(j&&j.needs_confirm&&n<3&&confirm('⚠ '+j.error+'\\n\\nЗаписвам ли го въпреки това?')){var o={};o[j.flag||'confirm']=true;return prodCall(Object.assign({},b,o),n+1)}return j})}
function produce(cid,amt,name){amt=Math.round(amt*1000)/1000;if(!confirm('Да произведа '+amt+' от «'+name+'» по рецептата (записва се в Barsy)?'))return;
busy('Произвеждам…','Записвам производството в Barsy. Не натискай пак.');
prodCall({action:'produce_zag',cex_id:cid,amount:amt}).then(function(j){free();if(!j.ok){msg('Производството НЕ мина: '+(j.error||''),'err',1);return}msg('✓ Произведено '+amt+' «'+name+'». Провери количествата и натисни «Издай документите».','ok',1);load()}).catch(function(e){free();msg('Мрежова грешка: '+e,'err',1)})}
function tog(id){OPEN[id]=!OPEN[id];renderList()}
function chk(i){var mx=i.dataset.max;if(mx!==''&&Number(i.value)>Number(mx)){i.value=n3(mx);i.style.borderColor='#d97706'}else{i.style.borderColor=''}}
function sendMap(id){var m={};document.querySelectorAll('input.q[data-r="'+id+'"]').forEach(function(i){m[i.dataset.id]=Number(i.value)||0});return m}
var TODAY='';
function load(){msg('Зареждам…','info');api({action:'list_requests',days:14}).then(function(j){if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}
ALL=j.requests||[];DATES=j.dates||[];TODAY=j.today;
SEEN=ALL.filter(function(r){return r.status==='pending'}).map(function(r){return r.id});
if(!DATES.length){$('days').innerHTML='';$('list').innerHTML='';msg('Няма заявки в последните 14 дни.','info');return}
if(!SEL||!DATES.some(function(x){return x.date===SEL}))SEL=DATES[0].date;
renderDays(TODAY);renderList();
var p=ALL.filter(function(r){return r.status==='pending'}).length;
msg(p?(p+' чакащи заявки.'):'Няма чакащи заявки.',p?'ok':'info')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
function run(id,write){
var send=sendMap(id),n=0;for(var k in send)if(send[k]>0)n++;
if(!n){msg('Всички количества са 0 — няма какво да се изпрати.','err',1);return}
if(!confirm('ИЗДАВАМ двата документа за '+n+' продукта:\\n1) цех прехвърляне Основен → Точка\\n2) зареждане в точката\\n\\nПродължавам?'))return;
busy('Издавам документите…','Правя цех прехвърлянето и зареждането в точката. Не натискай пак.');
api({action:'process_request',id:id,dry:false,send:send}).then(function(j){
free();if(!j.ok){msg('Грешка: '+(j.error||''),'err',1);load();return}
msg(j.message||'Готово.','ok',1);load()}).catch(function(e){free();msg('Мрежова грешка: '+e,'err',1);load()})}
function busy(t,s){var b=$('busy');b.querySelector('.tx').textContent=t;$('busysub').textContent=s||'';b.className='on';
document.querySelectorAll('button').forEach(function(x){x.disabled=true})}
function free(){$('busy').className='';document.querySelectorAll('button').forEach(function(x){x.disabled=false})}
function cancelReq(id){if(!confirm('Отказвам тази заявка?'))return;api({action:'cancel_request',id:id}).then(function(){load()})}

/* ── ИЗВЕСТИЯ ────────────────────────────────────────────────────────────────
   Цех екранът стои отворен на таблета: сам се опреснява и щом от точката дойде
   НОВА заявка — звъни, показва известие и мига в заглавието. Нула разходи,
   вместо платен Viber Business (там месечният минимум е в пъти над нуждата). */
var SEEN=null,ARMED=false,AC=null,TITLE=document.title,BLINK=null;
function bell(){
  // Едно натискане прави две неща: иска разрешение за известия И отключва звука
  // (браузърът пуска аудио само след докосване от потребителя).
  try{AC=AC||new (window.AudioContext||window.webkitAudioContext)();AC.resume()}catch(e){}
  if(window.Notification&&Notification.permission==='default'){Notification.requestPermission().then(mark)}else{mark()}
  ARMED=true;try{localStorage.setItem('motamo-transfer-bell','1')}catch(e){}
  ding();msg('Известията са включени. Екранът се опреснява сам на 20 секунди.','ok');
}
function mark(){var b=$('bell');if(!b)return;
var okN=(window.Notification&&Notification.permission==='granted');
b.innerHTML=(ARMED?'🔔':'🔕')+'<span class="hidesm"> '+(ARMED?(okN?'Включено':'Само звук'):'Известия')+'</span>'}
function ding(){try{if(!AC)return;var t=AC.currentTime;[880,1174,1568].forEach(function(f,i){
var o=AC.createOscillator(),g=AC.createGain();o.type='sine';o.frequency.value=f;
g.gain.setValueAtTime(0,t+i*0.16);g.gain.linearRampToValueAtTime(0.32,t+i*0.16+0.02);
g.gain.exponentialRampToValueAtTime(0.001,t+i*0.16+0.38);
o.connect(g);g.connect(AC.destination);o.start(t+i*0.16);o.stop(t+i*0.16+0.4)})}catch(e){}}
function blink(n){clearInterval(BLINK);var on=false,c=0;
BLINK=setInterval(function(){on=!on;document.title=on?('\\u25cf '+n+' нова заявка'):TITLE;
if(++c>40){clearInterval(BLINK);document.title=TITLE}},900);
window.addEventListener('focus',function(){clearInterval(BLINK);document.title=TITLE},{once:true})}
function alarm(fresh){
  ding();blink(fresh.length);
  var names=fresh.map(function(r){return (r.items||[]).length+' продукта'}).join(', ');
  try{if(window.Notification&&Notification.permission==='granted')
    new Notification('Нова заявка от точката',{body:names+' · отвори цех екрана',tag:'motamo-transfer',renotify:true})}catch(e){}
  msg('\\u25cf Нова заявка от точката ('+names+')','ok',1);
}
/* Проверява тихо; при промяна пререндира и алармира само за НОВИТЕ чакащи. */
function poll(){api({action:'list_requests',days:14}).then(function(j){if(!j.ok)return;
var rs=j.requests||[],pend=rs.filter(function(r){return r.status==='pending'});
var ids=pend.map(function(r){return r.id});
if(SEEN===null){SEEN=ids;return}
var fresh=pend.filter(function(r){return SEEN.indexOf(r.id)<0});
var changed=(ids.join()!==SEEN.join())||rs.length!==ALL.length;
SEEN=ids;
if(changed){ALL=rs;DATES=j.dates||[];TODAY=j.today;
  if(!SEL||!DATES.some(function(x){return x.date===SEL}))SEL=(DATES[0]||{}).date;
  renderDays(TODAY);renderList()}
if(fresh.length&&ARMED)alarm(fresh)}).catch(function(){})}
try{if(localStorage.getItem('motamo-transfer-bell')==='1')ARMED=true}catch(e){}
mark();load();setInterval(poll,20000);
</script></body></html>`;
}

// ── ХЪБ: един вход към трите екрана ──────────────────────────────────────────
// Ключът пътува в линковете, за да се сложи ЕДНА икона на началния екран.
// Два ключа, два изгледа. `TRANSFER_TOKEN` е у момичетата в точката — той отваря
// САМО заявката. `OWNER_TOKEN` е на собственика: освен трите екрана, показва и
// цех инструмента (производство, сметки, стокови), чийто ключ се вмъква от
// сървъра — така по-силният ключ никога не стига до телефона в точката.
// Ключ за персонала на цеха (S25): отваря САМО склада (без суми в €) и чете
// stock_report. Изведен от PEEK_TOKEN, за да не трябва нова env променлива;
// PEEK сам по себе си не се дава на персонала (той отваря целия Barsy през /api/peek).
const staffKey = () => process.env.PEEK_TOKEN
  ? require("crypto").createHash("sha256").update("motamo-stock-staff:" + process.env.PEEK_TOKEN).digest("hex").slice(0, 24) : null;
const isStaff = (k) => !!(staffKey() && k === staffKey());
const isOwner = (k) => !!(process.env.OWNER_TOKEN && k === process.env.OWNER_TOKEN)
  || [process.env.RECONCILE_TOKEN, process.env.PREVIEW_TOKEN, process.env.PAY_HMAC_SECRET, process.env.CEX_VIEW_TOKEN]
    .some(t => t && k === t);
// ⚠ Редът тук има значение. Цех инструментът дели токените на ЧЕТЯЩИ и ПИШЕЩИ:
// `CEX_VIEW_TOKEN` отваря страницата и смята, но „② Артикули" (`produce_plan`),
// „③ Сметки" и „④ Стокова" ПИШАТ и искат силен ключ — с четящия връщат
// „Грешка: forbidden". Затова плочката носи силния. Вижда я само собственикът
// (`isOwner`), така че до телефона в точката не стига.
const cexToolKey = () => process.env.RECONCILE_TOKEN || process.env.PAY_HMAC_SECRET
  || process.env.PREVIEW_TOKEN || process.env.CEX_VIEW_TOKEN || "";

const NAV = [
  { v: "shop", t: "Заявка към цеха", own: false },
  { v: "cex", t: "Заявки от точката", own: true },
  { v: "stock", t: "Складът на цеха", own: true }
];
function navBar(k, cur) {
  if (k && (k === TG.skladKey() || k === TG.pointKey())) return ""; // ролевите ключове виждат само своя екран
  const own = isOwner(k);
  const items = NAV.filter(x => own || !x.own).map(x =>
    x.v === cur ? `<span class="on">${x.t}</span>`
      : `<a href="?view=${x.v}&k=${encodeURIComponent(k)}">${x.t}</a>`);
  if (own && cexToolKey()) items.push(`<a href="/api/cex-plan?view=tool&k=${encodeURIComponent(cexToolKey())}">Производство</a>`);
  return items.length > 1 ? `<nav class="nav">${items.join("")}</nav>` : "";
}

// Заглавната страница за даден ключ: собственикът → неговия хъб; точката → нейната
// форма; складът/персоналът → началната на склада (винаги със skladKey, за да работят
// плочките ѝ). Бутонът „🏠 Начало" на всеки екран води тук.
function homeLink(k) {
  if (isOwner(k)) return "?view=hub&k=" + encodeURIComponent(k);
  if (TG.pointKey() && k === TG.pointKey()) return "?view=shop&k=" + encodeURIComponent(k);
  return "?view=home&k=" + encodeURIComponent(TG.skladKey() || k);
}
function homeBtn(k) {
  return `<a class="ghost" href="${homeLink(k)}" style="text-decoration:none">🏠<span class="hidesm"> Начало</span></a>`;
}

const HUB_CSS = `
.hub{display:grid;gap:14px;margin-top:18px}
.hub a{display:flex;align-items:center;justify-content:space-between;gap:14px;text-decoration:none;
  background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px 22px;color:var(--fg)}
.hub a:active{border-color:var(--sun)}
.hub b{font-family:var(--font-d);font-size:19px;display:block}
.hub span{font-size:13.5px;color:var(--dim)}
.hub .go{font-size:26px;color:var(--sun);font-weight:800;line-height:1}
.hub .badge{background:var(--sun);color:#fff;border-radius:999px;padding:2px 10px;font-size:13px;font-weight:800}
.nav{display:flex;gap:6px;overflow-x:auto;padding:8px 0 0;-webkit-overflow-scrolling:touch}
.nav a,.nav span{flex:0 0 auto;font-size:13px;font-weight:700;padding:7px 13px;border-radius:999px;text-decoration:none}
.nav a{background:var(--chip);color:var(--dim)}
.nav span.on{background:var(--sun);color:#fff}
`;

function hubPage(k) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MOTAMO цех</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Цех и точка<small>всичко на едно място</small></h1></header>
<div class="wrap">
  <div class="hub">
    <a href="?view=shop&k=${encodeURIComponent(k)}"><span><b>Заявка към цеха</b><span>точката поръчва какво да донесат</span></span><span class="go">→</span></a>
    ${isOwner(k) && require("../lib/ownerdash.js").ownerKey() ? `<a href="/api/cex-plan?view=owner&k=${encodeURIComponent(require("../lib/ownerdash.js").ownerKey())}"><span><b>📊 Табло</b><span>оборот, стокови, склад и какво да се поръча — наведнъж</span></span><span class="go">→</span></a>` : ``}
    ${isOwner(k) ? `
    <a href="?view=cex&k=${encodeURIComponent(k)}"><span><b>Заявки от точката</b><span>цехът изпълнява и издава документите</span></span><span id="pend" class="go">→</span></a>
    <a href="?view=stock&k=${encodeURIComponent(k)}"><span><b>Складът на цеха</b><span>какво няма да стигне до доставката</span></span><span id="short" class="go">→</span></a>
    ${cexToolKey() ? `<a href="/api/cex-plan?view=tool&k=${encodeURIComponent(cexToolKey())}"><span><b>Производство и стокови</b><span>заготовки, артикули, сметки, стокови разписки</span></span><span class="go">→</span></a>
    <a href="/api/cex-plan?view=reports&k=${encodeURIComponent(cexToolKey())}"><span><b>Отчети</b><span>оборот и себестойност — цех и точка</span></span><span class="go">→</span></a>
    <a href="/api/cex-plan?view=routes&k=${encodeURIComponent(cexToolKey())}"><span><b>Маршрути на шофьора</b><span>обектите със стокова — подреди ги по маршрути, ботът ги дава на Митко</span></span><span class="go">→</span></a>` : ``}
    ` : ``}
  </div>
  <div id="msg" class="msg info" style="margin-top:16px">${isOwner(k) ? "Проверявам…" : "Натисни, за да поръчаш от цеха."}</div>
</div>
<script>
var K=${JSON.stringify(k)},OWN=${isOwner(k) ? "true" : "false"};
function $(i){return document.getElementById(i)}
function api(b){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({token:K},b))}).then(function(r){return r.text().then(function(t){try{return JSON.parse(t)}catch(e){return {ok:false,error:'unavailable',message:'Сървърът не отговаря (код '+r.status+'). Най-често Barsy е недостъпен — опитай след 1–2 минути.'}}})})}
if(OWN){
Promise.all([api({action:'list_requests',days:14}),api({action:'stock_report'})]).then(function(r){
var q=r[0],s=r[1],bits=[];
if(q.ok){var p=(q.requests||[]).filter(function(x){return x.status==='pending'}).length;
 if(p){$('pend').className='badge';$('pend').textContent=p;bits.push(p+' чакащи заявки')}}
if(s.ok){var raw=s.raw||[],n=raw.filter(function(x){return x.c!==null&&(x.c-x.lead)<0}).length;
 if(n){$('short').className='badge';$('short').textContent=n;bits.push(n+' суровини няма да стигнат')}}
var m=$('msg');m.className='msg '+(bits.length?'err':'ok');
m.textContent=bits.length?bits.join(' · '):'Няма чакащи заявки, всички суровини стигат до доставката.';
}).catch(function(){$('msg').className='msg err';$('msg').textContent='Мрежова грешка'});
}
</script></body></html>`;
}

// ── НАЧАЛНА СТРАНИЦА НА СКЛАДА (view=home) ───────────────────────────────────
// Едно място за колежката с права „склад": заявки от точката, изпращане към
// точката, поръчки към доставчик и складът. Отваря се с нейния ключ (skladKey);
// плочката „Склад" води със staffKey (другият ѝ ключ, без цени).
function homePage(k) {
  const sk = encodeURIComponent(k);
  const stk = staffKey() ? encodeURIComponent(staffKey()) : sk;
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Склад — начало</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Склад<small>всичко на едно място</small></h1>
<button class="ghost" onclick="load()">↻<span class="hidesm"> Опресни</span></button></header>
<div class="wrap">
  <div class="hub">
    <a href="?view=cex&k=${sk}"><span><b>📥 Заявки от точката</b><span>виж какво искат и издай документите</span></span><span id="pend" class="go">→</span></a>
    <a href="?view=push&k=${sk}"><span><b>📤 Изпрати към точката</b><span>избери стока и я прати веднага</span></span><span class="go">→</span></a>
    <a href="?view=produce&k=${sk}"><span><b>🏭 Производство</b><span>колко заготовки си произвела (с партида и срок)</span></span><span class="go">→</span></a>
    <a href="?view=order&k=${sk}"><span><b>🛒 Поръчка към доставчик</b><span>избери доставчик и прати заявка</span></span><span class="go">→</span></a>
    <a href="?view=stock&k=${stk}"><span><b>🧾 Склад</b><span>наличности и какво да поръчаш</span></span><span class="go">→</span></a>
  </div>
  <h2 style="font-family:var(--font-d);font-size:16px;margin:22px 0 8px">🕓 Последни изпратени към точката</h2>
  <div id="sent" class="msg info">Зареждам…</div>
</div>
<script>
var K=${JSON.stringify(k)};
function $(i){return document.getElementById(i)}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(b){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({token:K},b))}).then(function(r){return r.text().then(function(t){try{return JSON.parse(t)}catch(e){return {ok:false,error:'unavailable',message:'Сървърът не отговаря (код '+r.status+'). Най-често Barsy е недостъпен — опитай след 1–2 минути.'}}})})}
function n3(v){return Math.round(Number(v)*1000)/1000}
function dt(s){var d=new Date(s);return isNaN(d)?'':('0'+d.getDate()).slice(-2)+'.'+('0'+(d.getMonth()+1)).slice(-2)+' '+('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2)}
function load(){api({action:'list_requests',days:14}).then(function(j){
if(!j.ok){$('sent').className='msg err';$('sent').textContent='Грешка: '+(j.error||'');return}
var all=j.requests||[];
var p=all.filter(function(r){return r.status==='pending'}).length;
if(p){$('pend').className='badge';$('pend').textContent=p}else{$('pend').className='go';$('pend').textContent='→'}
var done=all.filter(function(r){return r.status==='done'}).slice(0,6);
if(!done.length){$('sent').className='msg info';$('sent').textContent='Още няма изпратени.';return}
var h='';done.forEach(function(r){var it=r.items||[];var names=it.slice(0,4).map(function(x){return esc(x.name)+' '+n3(x.sent!=null?x.sent:x.qty)}).join(', ');
h+='<div class="card" style="padding:12px 14px;margin-bottom:8px"><div style="font-size:13px;color:var(--dim)">'+dt(r.created_at)+' · точка зареждане №'+esc(r.shop_doc_id||'?')+'</div><div style="font-size:14px;margin-top:2px">'+names+(it.length>4?' …':'')+'</div></div>'});
$('sent').className='';$('sent').innerHTML=h;
}).catch(function(){$('sent').className='msg err';$('sent').textContent='Мрежова грешка'})}
load();
</script></body></html>`;
}

// ── ИЗПРАТИ КЪМ ТОЧКАТА (view=push) ──────────────────────────────────────────
// Складът избира стока + количество и я праща ВЕДНАГА към точката (двата
// документа), без точката да е искала. Реже се до наличното в цеха.
function pushPage(k) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Изпрати към точката</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Изпрати към точката<small>цех · прати стока към Каравелов</small></h1>
<a class="ghost" href="?view=home&k=${encodeURIComponent(k)}" style="text-decoration:none">← Начало</a></header>
<div class="wrap">
  <div id="msg" class="msg info">Зареждам наличностите…</div>
  <table id="tbl"></table>
</div>
<div class="bar" id="bar">
  <span id="cnt" style="color:var(--dim);font-size:14px">—</span>
  <span style="display:flex;gap:8px;align-items:center"><button class="ghost" onclick="reload()">↻<span class="hidesm"> Наличности</span></button>
  <button id="send" onclick="send()" disabled>Изпрати</button></span>
</div>
<div id="busy"><div class="sp"></div><div class="tx">Изпраща се…</div><div class="sub" id="busysub">Не натискай пак — Barsy записва документите.</div></div>
<script>
var K=${JSON.stringify(k)},items=[];
function $(i){return document.getElementById(i)}
function msg(t,c){var m=$('msg');m.className='msg '+(c||'info');m.textContent=t}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(b){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({token:K},b))}).then(function(r){return r.text().then(function(t){try{return JSON.parse(t)}catch(e){return {ok:false,error:'unavailable',message:'Сървърът не отговаря (код '+r.status+'). Най-често Barsy е недостъпен — опитай след 1–2 минути.'}}})})}
function n3(v){return Math.round(Number(v)*1000)/1000}
function count(){var n=0;document.querySelectorAll('.q').forEach(function(i){if(Number(i.value)>0)n++});$('cnt').textContent=n?(n+' продукта за изпращане'):'нищо не е въведено';$('send').disabled=!n}
function chk(i){var mx=i.dataset.max;if(mx!==''&&Number(i.value)>Number(mx)){i.value=n3(mx);i.style.borderColor='#d97706'}else{i.style.borderColor=''}count()}
function render(){var h='<tr><th>Продукт</th><th class="num">В цеха</th><th class="num">Пращам</th></tr>',lastZ=null;
items.forEach(function(it){var z=it.zag?'Заготовки':'Суровини и други';if(z!==lastZ){lastZ=z;h+='<tr><td colspan="3" class="grp"><span>'+z+'</span></td></tr>'}
var st=Number(it.cex_stock),cls=st<0?'neg':(st===0?'zero':''),p=it.pack;
h+='<tr><td>'+esc(it.name)+(p?' <span class="pk">по '+esc(p.name)+' '+(p.size*1000)+' г</span>':'')+(it.hint?' <span class="pk" style="color:var(--sun)">'+esc(it.hint)+'</span>':'')+'</td>'+
'<td class="num '+cls+'">'+n3(st)+' '+esc(it.unit||'')+'</td>'+
'<td class="num"><input class="q" type="number" min="0" step="any" inputmode="decimal" data-id="'+it.cex_id+'" data-max="'+(it.zag?'':(isNaN(st)?'':Math.max(0,st)))+'" value="" oninput="chk(this)"></td></tr>'});
$('tbl').innerHTML=h;count()}
function reload(){msg('Зареждам наличностите…','info');api({action:'list'}).then(function(j){if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}items=j.items||[];render();msg('Наличности в цеха. Въведи колко да пратиш. Заготовки (ориз, сосове) — може повече от наличното, цехът ги произвежда. Суровини — само наличното.','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
function send(){var rows=[];document.querySelectorAll('.q').forEach(function(i){var v=Number(i.value);if(v>0)rows.push({cex_id:Number(i.dataset.id),qty:v})});
if(!rows.length){msg('Нищо не е въведено.','err');return}
if(!confirm('Изпращам '+rows.length+' продукта към точката ВЕДНАГА (правя двата документа: цех прехвърляне → точка зареждане). Продължавам?'))return;
busy('Изпраща се…','Правя двата документа. Не натискай пак.');
api({action:'push_to_shop',items:rows}).then(function(j){free();if(!j.ok){msg('НЕ мина: '+(j.error||''),'err');return}
document.querySelectorAll('.q').forEach(function(i){i.value=''});count();
msg('\\u2713 Изпратено към точката'+(j.produced&&j.produced.length?' (произведено доп.)':'')+'. цех прехвърляне №'+(j.cex_doc_id||'?')+' · точка зареждане №'+(j.shop_doc_id||'?'),'ok');reload()}).catch(function(e){free();msg('Мрежова грешка: '+e,'err')})}
function busy(t,s){var b=$('busy');b.querySelector('.tx').textContent=t;$('busysub').textContent=s||'';b.className='on';document.querySelectorAll('button').forEach(function(x){x.disabled=true})}
function free(){$('busy').className='';document.querySelectorAll('button').forEach(function(x){x.disabled=false});count()}
reload();
</script></body></html>`;
}

// ── ПРОИЗВОДСТВО (view=produce) ──────────────────────────────────────────────
// Данчето въвежда какви заготовки е произвела + дата → цехът тегли суровините по
// рецептата и добавя заготовката с ПАРТИДА = датата + СРОК (SHELF_LIFE). Така
// автоматичното производство вижда наличността и прави по-малко.
function produceSkladPage(k) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Производство</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}
.drow{display:flex;align-items:center;gap:10px;margin:6px 0 12px;font-size:15px}
.drow input{padding:10px;font:inherit;font-size:16px;border-radius:10px;border:1px solid var(--line);background:transparent;color:inherit}
.pl{width:100%;border-collapse:collapse}.pl td{padding:10px 4px;border-bottom:1px solid var(--line);vertical-align:middle}
.pl .hd th{font-size:11.5px;color:var(--dim);font-weight:700;text-transform:uppercase;padding:4px 4px 8px;border-bottom:1px solid var(--line);text-align:right}
.pl .hd th:first-child{text-align:left}
.pl .n{font-size:15px;width:50%}.pl .n b{display:block}.pl .n i{font-style:normal;color:var(--dim);font-size:12px}
.pl .st{text-align:right;white-space:nowrap;font-weight:700;width:24%}
.pl .num{text-align:right;width:26%}.pl input{width:64px;padding:9px 8px;font:inherit;font-size:16px;text-align:right;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit}
</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Производство<small>склад · заготовки с партида и срок</small></h1>
${homeBtn(k)}<button class="ghost" onclick="reload()">↻<span class="hidesm"> Опресни</span></button></header>
<div class="wrap">
  <div class="drow"><label for="pdate"><b>Дата на производство:</b></label> <input type="date" id="pdate" lang="bg-BG"></div>
  <div id="msg" class="msg info">Зареждам заготовките…</div>
  <table class="pl" id="tbl"></table>
</div>
<div class="bar" id="bar">
  <span id="cnt" style="color:var(--dim);font-size:14px">—</span>
  <button id="go" onclick="go()" disabled>Произведи</button>
</div>
<div id="busy"><div class="sp"></div><div class="tx">Произвеждам…</div><div class="sub" id="busysub">Цехът тегли суровините. Не натискай пак.</div></div>
<script>
var K=${JSON.stringify(k)},items=[];
function $(i){return document.getElementById(i)}
function msg(t,c){var m=$('msg');m.className='msg '+(c||'info');m.textContent=t}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(b){return fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({token:K},b))}).then(function(r){return r.text().then(function(t){try{return JSON.parse(t)}catch(e){return {ok:false,error:'unavailable',message:'Сървърът не отговаря (код '+r.status+'). Най-често Barsy е недостъпен — опитай след 1–2 минути.'}}})})}
function n3(v){return Math.round(Number(v)*1000)/1000}
function prodCall(b,n){n=n||0;return api(b).then(function(j){if(j&&j.needs_confirm&&n<3&&confirm('⚠ '+j.error+'\\n\\nЗаписвам ли го въпреки това?')){var o={};o[j.flag||'confirm']=true;return prodCall(Object.assign({},b,o),n+1)}return j})}
function today(){var d=new Date(),z=function(x){return('0'+x).slice(-2)};return d.getFullYear()+'-'+z(d.getMonth()+1)+'-'+z(d.getDate())}
function count(){var n=0;document.querySelectorAll('.q').forEach(function(i){if(Number(i.value)>0)n++});$('cnt').textContent=n?(n+' заготовки за производство'):'нищо не е въведено';$('go').disabled=!n}
function render(){var h='<tr class="hd"><th>Заготовка</th><th>В цеха</th><th>Произведох</th></tr>';
items.forEach(function(it){var st=it.cex_stock;
h+='<tr><td class="n"><b>'+esc(it.name)+'</b><i>'+(it.days?('срок '+it.days+' дни'):'без срок')+'</i></td>'+
'<td class="st">'+(st==null?'—':n3(st))+'</td>'+
'<td class="num"><input class="q" type="number" min="0" step="any" inputmode="decimal" data-id="'+it.cex_id+'" value="" oninput="count()"></td></tr>'});
$('tbl').innerHTML=h;count()}
function reload(){msg('Зареждам заготовките…','info');api({action:'list_zag'}).then(function(j){if(!j.ok){msg('Грешка: '+(j.error||''),'err');return}items=j.items||[];if(!$('pdate').value)$('pdate').value=j.today||today();render();msg('Въведи колко си произвела и датата, после „Произведи". Цехът тегли суровините и добавя заготовката с партида + срок.','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
function busy(t){$('busy').className='on';if(t)$('busy').querySelector('.tx').textContent=t;document.querySelectorAll('button,input').forEach(function(x){x.disabled=true})}
function free(){$('busy').className='';document.querySelectorAll('button,input').forEach(function(x){x.disabled=false});count()}
function go(){
var date=$('pdate').value;if(!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)){msg('Избери дата на производство.','err');return}
var rows=[];document.querySelectorAll('.q').forEach(function(i){var v=Number(i.value);if(v>0)rows.push({cex_id:Number(i.dataset.id),amount:v,name:(items.filter(function(x){return x.cex_id===Number(i.dataset.id)})[0]||{}).name})});
if(!rows.length){msg('Нищо не е въведено.','err');return}
if(!confirm('Произвеждам '+rows.length+' заготовки с дата '+date+'. Цехът тегли суровините и ги добавя в склада (с партида и срок). Продължавам?'))return;
busy('Произвеждам…');
var ok=[],bad=[],nolot=[];
(function next(idx){
 if(idx>=rows.length){free();
  var m=ok.length?('\\u2713 Произведено: '+ok.join(', ')):'';
  if(nolot.length)m+=(m?' · ':'')+'без партида (служебни): '+nolot.join(', ');
  if(bad.length)m+=(m?' · ':'')+'\\u26a0 НЕ мина: '+bad.join(' | ');
  msg(m||'Нищо не се произведе.',bad.length?'err':'ok');reload();return}
 var r=rows[idx];
 prodCall({action:'produce_zag',cex_id:r.cex_id,amount:r.amount,date:date}).then(function(j){
  if(j&&j.ok){ok.push(esc(r.name)+' '+n3(r.amount));if(j.no_lot)nolot.push(esc(r.name))}
  else bad.push(esc(r.name)+' — '+esc((j&&(j.error||j.message))||'грешка'));
  next(idx+1)}).catch(function(e){bad.push(esc(r.name)+' — мрежа');next(idx+1)})
})(0)}
reload();
</script></body></html>`;
}

// ── СКЛАДОВОТО ТАБЛО (жив екран) ─────────────────────────────────────────────
// Същият разрез като еднократния отчет, но данните се четат от Barsy при всяко
// отваряне: наличности, себестойности и производствата за последните 28 дни.
const STOCK_CSS = `
i.br{display:block;font-size:11px;color:var(--dim);font-style:normal}
.staff .money,.staff .sum div:nth-child(3),.staff .sum div:nth-child(4),.staff .cols{display:none}
input.oq{width:64px;padding:6px;border:1px solid var(--line);border-radius:6px;font:inherit;text-align:right}
.ord{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-top:8px}
.og{border:1px solid var(--line);border-radius:8px;padding:12px}.og.all{border-color:var(--fg)}
.og b{display:block;margin-bottom:6px}.og pre{white-space:pre-wrap;font:inherit;font-size:13.5px;margin:0 0 10px}
.og .btn{display:inline-block;text-decoration:none}
.sum{display:flex;flex-wrap:wrap;border-top:2px solid var(--fg);border-bottom:1px solid var(--line);margin:4px 0 8px}
.sum div{flex:1 1 150px;padding:14px 16px 13px;border-right:1px solid var(--line)}
.sum div:last-child{border-right:0}
.sum b{display:block;font-family:var(--font-d);font-size:26px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.1}
.sum span{display:block;font-size:12px;color:var(--dim);margin-top:4px}
.sum .r b{color:var(--sun)} .sum .a b{color:#C08A2E}
.tw{overflow-x:auto;margin-top:10px}
.tw table{min-width:700px}
.tw td{font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}
.tw td:first-child,.tw td.l{text-align:left}
.tw td:first-child{white-space:normal;border-left:3px solid transparent;padding-left:11px}
.tw th{text-align:right}.tw th:first-child,.tw th.l{text-align:left}
tr.now td:first-child{border-left-color:var(--sun)}
tr.soon td:first-child{border-left-color:#C08A2E}
tr.over td:first-child{border-left-color:#7C8B99}
.cov{font-family:var(--font-d);font-size:15px}
tr.now .cov{color:var(--sun)} tr.soon .cov{color:#C08A2E} tr.over .cov{color:#7C8B99}
.pl{display:inline-block;font-size:11px;font-weight:800;padding:2px 8px;border-radius:3px;white-space:nowrap}
.pl.now{background:var(--sun);color:#fff}
.pl.soon{color:#C08A2E;border:1px solid currentColor}
.pl.ok{color:var(--dim)}
.pl.over{color:#7C8B99;border:1px solid currentColor}
.tw i{font-style:normal;color:var(--dim);font-size:12.5px}
.sup{font-size:13px;color:var(--dim)}
.sup em{font-style:normal;color:var(--dim);opacity:.75;font-size:12px;display:block}
h2{font-family:var(--font-d);font-size:16px;margin:34px 0 4px}
.nt{color:var(--dim);font-size:13.5px;margin:0 0 10px;max-width:70ch}
.sched{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));border-top:1px solid var(--line);margin-top:8px}
.sched div{padding:11px 14px;border-bottom:1px solid var(--line);border-right:1px solid var(--line)}
.sched b{display:block;font-size:14px}.sched span{font-size:12.5px;color:var(--dim)}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:24px}
ul.lst{list-style:none;margin:6px 0 0;padding:0}
ul.lst li{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--line);font-size:14px}
ul.lst li b{font-variant-numeric:tabular-nums;white-space:nowrap}
ul.lst li em{font-style:normal;color:var(--dim);font-size:12.5px;display:block}
.meta{margin-top:36px;padding-top:14px;border-top:1px solid var(--line);color:var(--dim);font-size:12.5px}
`;

function stockPage(k, staff) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Складът на цеха</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}${STOCK_CSS}</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Складът на цеха<small>какво няма да стигне до следващата доставка</small></h1>
${homeBtn(k)}<button class="ghost" onclick="load()">↻<span class="hidesm"> Опресни</span></button></header>
<div class="wrap">
  ${staff ? "" : navBar(k, "stock")}
  <div id="msg" class="msg info">Чета от Barsy…</div>
  <div class="sum">
    <div class="r"><b id="sNow">–</b><span>няма да стигнат</span></div>
    <div class="a"><b id="sSoon">–</b><span>на ръба</span></div>
    <div><b id="sVal">–</b><span>€ в суровини</span></div>
    <div><b id="sDead">–</b><span>€ без движение</span></div>
  </div>
  <h2>Суровини</h2>
  <p class="nt"><b>Цех + точка заедно</b> — за поръчки към доставчиците. Разходът е цеховото производство плюс каквото точката е взела през прехвърлянията. Подредени по <b>запас</b> — дните покритие минус дните до следващата доставка от този доставчик. Отрицателно значи, че ще свърши преди камионът да дойде.</p>
  <div class="tw"><table id="tRaw"><thead><tr><th>Суровина</th><th>Стига за</th><th class="l">Доставчик</th><th class="l">Състояние</th><th>Налично</th><th>Разход / ден</th><th class="money">Стойност</th><th>Поръчай</th></tr></thead><tbody></tbody></table></div>
  <h2>Поръчка</h2>
  <p class="nt">Колоната „Поръчай" е предложение: да стигне до доставката <b>след</b> следващата (+7 дни). Поправи числата, после изпрати — на доставчика или на Ясен.</p>
  <div id="ord" class="ord"><p class="nt">Няма нищо за поръчка.</p></div>
  <h2>Графикът на доставчиците</h2>
  <div class="sched">
    <div><b>Брадърс Комерс</b><span>всеки ден · крема сирене, майонеза, пиле, олио, захар, сол</span></div>
    <div><b>Фиш Експрес</b><span>вторник и петък · риба, скариди, сурими, нори, унаги, сусам</span></div>
    <div><b>Алекс Фиш</b><span>понеделник и четвъртък · пушена сьомга, чили сос, сусамо олио</span></div>
    <div><b>Айсбокс</b><span>веднъж седмично · авокадо, царевица, манго</span></div>
    <div><b>Метро</b><span>на място · зеле, чесън, уни сос</span></div>
    <div><b>Foodex</b><span>внос, рядко · ориз, оцет, кутии, соев сос, гьози</span></div>
  </div>
  <h2>Заготовки и ролки</h2>
  <p class="nt">Тези не се купуват — правят се всяка сутрин. Ниското покритие тук е нормално; показани са заради дневния разход.</p>
  <div class="tw"><table id="tMade"><thead><tr><th>Артикул</th><th>Дни</th><th>Налично</th><th>Разход / ден</th></tr></thead><tbody></tbody></table></div>
  <div class="cols">
    <section><h2>Отиват в точката</h2><p class="nt">Нула разход в цеха, защото се прехвърлят на Каравелов.</p><ul class="lst" id="lPoint"></ul></section>
    <section><h2>Без движение 28 дни</h2><p class="nt">По пари. Част са оборудване, част за преглед.</p><ul class="lst" id="lRest"></ul></section>
  </div>
  <p class="meta" id="meta"></p>
</div>
<script>
var K=${JSON.stringify(k)};
function $(i){return document.getElementById(i)}
function msg(t,c){var m=$('msg');m.className='msg '+(c||'info');m.textContent=t}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function fmt(n){return Number(n).toLocaleString('bg-BG')}
var STAFF=${staff ? "true" : "false"};if(STAFF)document.documentElement.classList.add('staff');
var RAW=[];
var NL=String.fromCharCode(10);
function sugQ(r){if(r.c===null||!r.v28)return 0;var q=r.v28*(r.lead+7)-r.s;if(q<=0)return 0;return /бр/.test(r.u)?Math.ceil(q):Math.ceil(q*2)/2}
function today(){var d=new Date();return ('0'+d.getDate()).slice(-2)+'.'+('0'+(d.getMonth()+1)).slice(-2)}
function orderLines(){var by={};document.querySelectorAll('#tRaw input.oq').forEach(function(inp){var v=parseFloat(String(inp.value).replace(',','.'))||0;if(v<=0)return;var r=RAW[+inp.getAttribute('data-i')];(by[r.sup]=by[r.sup]||[]).push('• '+r.n+' — '+v+' '+r.u)});return by}
function share(t){return 'viber://forward?text='+encodeURIComponent(t)}
var TX=[];
function btns(t){var i=TX.push(t)-1;return '<button class="ghost cp" data-x="'+i+'">📋 Копирай</button> <a class="btn ghost" href="'+share(t)+'">'}
function renderOrd(){var by=orderLines(),sups=Object.keys(by);TX=[];if(!sups.length){$('ord').innerHTML='<p class="nt">Няма нищо за поръчка.</p>';return}
var all='Заявка за поръчка — цех MOTAMO, '+today()+NL;var h='';
sups.forEach(function(s){var t='Поръчка от MOTAMO (цех, Стара Загора) — '+today()+NL+by[s].join(NL);all+=NL+s+':'+NL+by[s].join(NL)+NL;
h+='<div class="og"><b>'+esc(s)+'</b><pre>'+esc(by[s].join(NL))+'</pre>'+btns(t)+'Viber до доставчика</a></div>'});
var ti=TX.push(all)-1;
$('ord').innerHTML='<div class="og all"><b>Всичко до Ясен</b><button class="tgs" data-x="'+ti+'">✈️ Telegram до Ясен</button> '+btns(all)+'Viber до Ясен</a></div>'+h}
document.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('button.tgs');if(!b)return;var t=TX[+b.getAttribute('data-x')];if(!confirm('Да пратя заявката за зареждане на Ясен в Telegram?'))return;b.disabled=true;b.textContent='Пращам…';
fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:K,action:'tg_supply',text:t})}).then(function(r){return r.json()}).then(function(j){b.textContent=j.ok?'✓ Пратено на Ясен':'✗ Не мина';if(!j.ok)b.disabled=false}).catch(function(){b.textContent='✗ Мрежова грешка';b.disabled=false})});
document.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('button.cp');if(!b)return;var t=TX[+b.getAttribute('data-x')];
(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){b.textContent='✓ Копирано'},function(){prompt('Копирай текста:',t)})});
function slack(r){return r.c===null?999:(r.c-r.lead)}
function st(r){return slack(r)<0?'now':slack(r)<4?'soon':(r.c!==null&&r.c>120)?'over':'ok'}
var LBL={now:'няма да стигне',soon:'на ръба',ok:'добре',over:'презапас'};
function load(){msg('Чета от Barsy…','info');
fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:K,action:'stock_report'})})
.then(function(r){return r.json()}).then(function(d){
if(!d.ok){msg('Грешка: '+(d.error||''),'err');return}
var raw=(d.raw||[]).slice().sort(function(a,b){return slack(a)-slack(b)});RAW=raw;
$('tRaw').tBodies[0].innerHTML=raw.map(function(r){var s=st(r);
return '<tr class="'+s+'"><td>'+esc(r.n)+'</td>'+
'<td class="cov">'+(r.c===null?'—':r.c)+' <i>дни</i></td>'+
'<td class="l"><span class="sup">'+esc(r.sup)+'<em>идва след '+r.lead+' дни</em></span></td>'+
'<td class="l"><span class="pl '+s+'">'+LBL[s]+'</span></td>'+
'<td>'+fmt(r.s)+' <i>'+esc(r.u)+'</i>'+(r.sp?'<i class="br">цех '+fmt(r.sc)+' · точка '+fmt(r.sp)+'</i>':'')+'</td>'+
'<td>'+fmt(r.v28)+' <i>7дн '+fmt(r.v7)+'</i>'+(r.vp?'<i class="br">+ точка '+fmt(r.vp)+'</i>':'')+'</td>'+
'<td class="money"><i>'+fmt(r.val||0)+' €</i></td>'+
'<td><input class="oq" inputmode="decimal" data-i="'+raw.indexOf(r)+'" value="'+((s==='now'||s==='soon')?sugQ(r):'')+'" placeholder="0"> <i>'+esc(r.u)+'</i></td></tr>'}).join('');
document.querySelectorAll('#tRaw input.oq').forEach(function(i){i.addEventListener('input',renderOrd)});renderOrd();
$('tMade').tBodies[0].innerHTML=(d.made||[]).slice().sort(function(a,b){return (a.c===null?1e9:a.c)-(b.c===null?1e9:b.c)})
.map(function(r){return '<tr><td>'+esc(r.n)+'</td><td class="cov">'+(r.c===null?'—':r.c)+'</td><td>'+fmt(r.s)+' <i>'+esc(r.u)+'</i></td><td><i>'+fmt(r.v)+'</i></td></tr>'}).join('');
function li(a){return a.map(function(x){return '<li><span>'+esc(x.n)+'<em>'+fmt(x.s)+' '+esc(x.u)+'</em></span><b>'+fmt(x.val)+' €</b></li>'}).join('')}
$('lPoint').innerHTML=li(d.toPoint||[]);$('lRest').innerHTML=li((d.rest||[]).slice(0,14));
function sum(a){return a.reduce(function(s,x){return s+x.val},0)}
$('sNow').textContent=raw.filter(function(r){return st(r)==='now'}).length;
$('sSoon').textContent=raw.filter(function(r){return st(r)==='soon'}).length;
$('sVal').textContent=fmt(sum(d.raw||[]));
$('sDead').textContent=fmt(sum(d.rest||[]));
$('meta').textContent='Живо от Barsy · '+d.for_date+' · разходът е от '+d.prods+' производства за 28 дни ('+d.work_days+' работни дни), разгънати по рецепта; '+d.annulled+' анулирани не влизат; точката: '+((d.point||{}).ok?((d.point||{}).requests+' прехвърляния, скорост за '+(d.point||{}).days+' дни'):'НЕ се прочете (само цехът)')+'. Всички суми са в евро.';
msg('Готово · '+raw.length+' суровини','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
load();
</script></body></html>`;
}

// ★ S25 — една функция за заявка точка→цех: ръчната (формата на точката) и ПОСТОЯННАТА
// дневна (cron). Записва в Supabase и праща в Telegram групата (грешка там не спира заявката).
// Постоянна дневна заявка: всеки работен ден 8 кг заг. Сварен суши ориз (собственикът, 30.09 —
// вдигнато от 4 на 8 кг; при промяна се сменя тук).
const STANDING_REQUEST = [{ cex_id: 67, qty: 8 }];
// Автоматичното изпълнение: cron ?cron=rice в 9:00; ако в цеха няма 8 кг „на хартия" — произвежда липсата.
const STANDING_ENABLED = false;   // ★ 15.10 (собственикът): без автоматичен ориз сутрин — Йорданка/складът го праща от екрана „Прехвърляне" колкото трябва; cron=rice остава no-op // 9:00 Пн–Пт (собственикът, 29.09: „произвеждаме и изпращаме всяка сутрин в 9.00")
async function createRequest(raw, note, tag, silent, dry) {
  const want = new Map();
  for (const r of raw) {
    const id = Number(r && r.cex_id), qty = Number(r && r.qty);
    if (!MAP[id] || !(qty > 0)) continue;
    want.set(id, (want.get(id) || 0) + qty); // един ред на артикул
    const tp = TEMPLATE[id];
    if (tp) want.set(id, Math.min(want.get(id), Math.round(tp.size * Math.max(...tp.choices) * 1000) / 1000)); // не над максимума
  }
  if (!want.size) return { ok: false, error: "празна заявка — няма нито едно количество > 0" };
  const list = await buildList();
  const byId = {}; for (const x of list) byId[x.cex_id] = x;
  // `qty` е ВИНАГИ в базовата единица (кг/л/бр) — така документите и складът
  // не се разминават. При артикул с опаковка пазим и колко опаковки е поискала
  // точката, за да се покаже пак като „2 тарелки".
  const items = [...want.entries()].map(([id, qty]) => {
    const p = PACK[id] || (TEMPLATE[id] && TEMPLATE[id].name !== "кг" ? TEMPLATE[id] : null);
    return {
      cex_id: id, shop_id: MAP[id], name: (byId[id] || {}).name || ("#" + id),
      unit: (byId[id] || {}).unit || "бр", qty,
      pack: p ? { name: p.name, plural: p.plural, size: p.size, count: Math.round((qty / p.size) * 1000) / 1000 } : null,
      shop_stock: (byId[id] || {}).shop_stock, cex_stock: (byId[id] || {}).cex_stock
    };
  });
  // ★ 19.11 — защита от дубли: същата заявка (същите артикули и количества), записана в последните 5 мин и още чакаща,
  // значи точката е натиснала пак (бавен отговор/таймаут). Връщаме съществуващата, без нов запис и без ново съобщение.
  try {
    const sig = a => (a || []).map(it => Number(it.cex_id) + ":" + Number(it.qty)).sort().join("|");
    const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const recent = await sbSelect(`for_date=eq.${sofiaToday()}&status=eq.pending&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=10`);
    const dup = (recent || []).find(r => sig(r.items) === sig(items));
    if (dup) return { ok: true, id: dup.id, items_count: items.length, duplicate: true };
  } catch (e) {}
  if (dry) return { ok: true, dry: true, items_count: items.length };   // ★ 19.11 тест режим: всичко проверено, нищо не се записва и не се праща
  const ins = await sbInsert({ for_date: sofiaToday(), status: "pending", items, note: note || null });
  if (!ins.ok) return { ok: false, error: "не се записа: " + ins.raw };
  if (!silent) try {
    const NL = "\n", fq = x => String(Math.round(Number(x) * 1000) / 1000).replace(".", ",");
    const lines = items.map(it => `• ${TG.escHtml(it.name)} — <b>${it.pack ? fq(it.pack.count) + " " + TG.escHtml(it.pack.count === 1 ? it.pack.name : it.pack.plural) : fq(it.qty) + " " + TG.escHtml(it.unit)}</b>`
      + (it.cex_stock != null ? ` <i>(в цеха: ${fq(it.cex_stock)})</i>` : ""));
    const hm = new Intl.DateTimeFormat("bg-BG", { timeZone: "Europe/Sofia", hour: "2-digit", minute: "2-digit" }).format(new Date());
    const late = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Sofia", hour: "2-digit", hour12: false }).format(new Date())) >= 10;
    const text = `🏪 <b>${tag || "Заявка от точката (Каравелов)"}</b> · ${hm}${late ? " ⏰ след 10:00" : ""}` + NL + NL + lines.join(NL) + (note ? NL + NL + "📝 " + TG.escHtml(note) : "");
    await TG.tgSend(text, null, TG.plusDays(TG.sofiaDate(), 1));
    await TG.sendToRole("sklad", text, TG.plusDays(TG.sofiaDate(), 1),
      { inline_keyboard: [[{ text: "📦 Отвори и изпълни", url: `https://motamo-api.vercel.app/api/transfer?view=cex&k=${TG.skladKey()}` }]] });
  } catch (e) {}
  return { ok: true, id: ins.row && ins.row.id, items_count: items.length };
}

// Производство на заготовка през цех калкулатора (create_production, без партида —
// заготовките не са на партиди). Вика се от сървъра със силния токен от env.
async function produceZag(cexId, amount, host, lot, lotExp, description) {
  const tok = [process.env.RECONCILE_TOKEN, process.env.PAY_HMAC_SECRET, process.env.PREVIEW_TOKEN].find(Boolean);
  if (!tok) return { ok: false, error: "няма силен токен в env" };
  const r = await fetch(`https://${host || "motamo-api.vercel.app"}/api/cex-plan`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: tok, action: "create_production", rows: [{ article_id: Number(cexId), amount: Math.round(Number(amount) * 1000) / 1000 }], lot: lot || "", lot_exp: lotExp || null,
      description: description || "Заготовка за прехвърляне към точката" }) });
  const j = await r.json().catch(() => ({ ok: false, error: "не-JSON отговор " + r.status }));
  return j;
}
// Постоянното прехвърляне в 9:00: ако в цеха няма 4 кг ориз „на хартия" → произвежда
// разликата, после създава и ИЗПЪЛНЯВА заявката (двата документа) — същият път като
// бутона на склада.
async function runStanding(handler, host) {
  const list = await buildList();
  const byId = {}; for (const x of list) byId[x.cex_id] = x;
  const produced = [];
  for (const s of STANDING_REQUEST) {
    const have = Number((byId[s.cex_id] || {}).cex_stock) || 0;
    const miss = Math.round((s.qty - have) * 1000) / 1000;
    if (miss > 0) {
      const p = await produceZag(s.cex_id, miss, host);
      if (!p.ok) {
        await TG.tgSend(`⚠️ <b>Дневният ориз:</b> в цеха няма ${s.qty} кг и производството на ${String(miss).replace(".", ",")} кг НЕ мина` + "\n" + TG.escHtml(String(p.error || "").slice(0, 300)), null, TG.sofiaDate()).catch(() => {});
        return { ok: false, error: "production: " + (p.error || "") };
      }
      produced.push(miss);
    }
  }
  const cr = await createRequest(STANDING_REQUEST, "постоянно дневно прехвърляне", "", true);
  if (!cr.ok) return cr;
  const tok = [process.env.OWNER_TOKEN, process.env.TRANSFER_TOKEN, process.env.CEX_VIEW_TOKEN, process.env.RECONCILE_TOKEN, process.env.PREVIEW_TOKEN, process.env.PAY_HMAC_SECRET].find(Boolean);
  const out = await new Promise((resolve) => {
    const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { resolve(o); }, send(b) { resolve({ ok: false, error: String(b).slice(0, 200) }); } };
    Promise.resolve(handler({ method: "POST", query: {}, headers: { host }, body: { token: tok, action: "process_request", id: cr.id, dry: false } }, res))
      .catch(e => resolve({ ok: false, error: String(e && e.message) }));
  });
  const it = STANDING_REQUEST.map(x => String(x.qty).replace(".", ",") + " кг").join(", ");
  const text = out.ok
    ? `✅ <b>Дневно прехвърляне в точката</b> — заг. Сварен суши ориз ${it}` + (produced.length ? ` (произведени ${produced.map(x => String(x).replace(".", ",")).join(", ")} кг)` : "")
      + "\n" + `цех №${out.cex_doc_id || "?"} → точка №${out.shop_doc_id || "?"}`
    : `⚠️ <b>Дневното прехвърляне на ориз НЕ мина</b>` + "\n" + TG.escHtml(String(out.error || "").slice(0, 300)) + "\n" + "Пусни го ръчно от екрана със заявките.";
  await TG.tgSend(text, null, TG.sofiaDate()).catch(() => {});
  return { ok: !!out.ok, request_id: cr.id, produced, cex_doc_id: out.cex_doc_id, shop_doc_id: out.shop_doc_id, error: out.error };
}

// ★ S25 — „Поръчка към доставчик" за склада на цеха (view=order). Доставчик → неговите
// артикули (по последното зареждане, както в склада), количество в НЕГОВИТЕ опаковки,
// предложение да стигне до доставката след следващата (+7 дни), готово съобщение за Viber.
// Без суми в €. Опаковките — паметта supplier-doc-units (потвърдени на реални документи).
const SUPPLY_PACK = {
  86:  { name: "плик 500 г", size: 0.5 },     // Едамаме зърна (Фиш)
  60:  { name: "плик 500 г", size: 0.5 },     // Сурими/рулца от раци (Фиш)
  51:  { name: "тарелка 180 г", size: 0.18 }, // Маки Еби (Фиш, SushiEBI 20×180 г)
  53:  { name: "опаковка 2 кг", size: 2 },    // Унаги сос (Фиш)
  64:  { name: "кутия 1 кг (40 бр)", size: 40 }, // Торпедо (бр в Barsy)
  87:  { name: "торба 1 кг", size: 1 },       // Уакаме
  36:  { name: "кофа 3 кг", size: 3 },        // Крема сирене (Брадърс, Арла 3 кг)
  37:  { name: "кофа 3 кг", size: 3 },        // Майонеза (Брадърс, Олинеза 3 кг)
  29:  { name: "туба 10 л", size: 10 },       // Олио (Брадърс)
  127: { name: "плик 500 г", size: 0.5 }      // Пиле панирано (Брадърс, Майстор Гош 500 г)
};
const ORDER_SUPPLIERS = ["Фиш Експрес", "Алекс Фиш", "Брадърс", "Айсбокс"];
// Viber номерата на доставчиците (собственикът, 29–30.09).
const SUPPLIER_VIBER = { "Фиш Експрес": "+359889809424", "Айсбокс": "+359887333179", "Алекс Фиш": "+359893612634", "Брадърс": "+359887979050" };
function orderPage(k) {
  return `<!doctype html><html lang="bg"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Поръчка към доставчик</title>
${FONTS}${PWA(k)}<style>${CSS}${HUB_CSS}
.sups{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 10px}.sups button{flex:1 1 40%}
.sups button.on{background:var(--sun);color:#fff;border-color:var(--sun)}
.ph{font-size:14px;color:var(--dim);margin:0 0 12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.ph b{color:var(--fg)}.ph a{color:var(--sun);text-decoration:none;font-weight:700}
.ol{width:100%;border-collapse:collapse}.ol td{padding:10px 4px;border-bottom:1px solid var(--line);vertical-align:middle}
.ol .hd th{font-size:11.5px;color:var(--dim);font-weight:700;text-transform:uppercase;letter-spacing:.02em;padding:4px 4px 8px;border-bottom:1px solid var(--line);text-align:right}
.ol .hd th:first-child{text-align:left}
.ol .n{font-size:15px;width:48%}.ol .n b{display:block}.ol .n i{font-style:normal;color:var(--dim);font-size:12px}
.ol .st{text-align:right;white-space:nowrap;font-weight:800;font-size:15px;width:26%}
.ol .st i{display:block;font-style:normal;font-weight:600;color:var(--dim);font-size:11.5px}
.ol .st.lowc{color:var(--sun)}
.ol .num{text-align:right;white-space:nowrap;width:26%}.ol input{width:62px;padding:9px 8px;font:inherit;font-size:16px;text-align:right;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit}
.ol .u{display:block;font-style:normal;color:var(--dim);font-size:11px;margin-top:3px}
.ol tr.low .n b{color:var(--sun)}
pre.tx{white-space:pre-wrap;font:inherit;font-size:14px;border:1px solid var(--line);border-radius:10px;padding:12px;margin:12px 0}
.acts{display:flex;gap:8px;flex-wrap:wrap}.acts>*{flex:1 1 30%;text-align:center;text-decoration:none}
</style></head><body>
<header><span class="logo" role="img" aria-label="MOTAMO">${LOGO}</span>
<h1>Поръчка към доставчик<small>цех · какво да поръчаме</small></h1>
${homeBtn(k)}<button class="ghost" onclick="load()">↻<span class="hidesm"> Опресни</span></button></header>
<div class="wrap">
<div class="sups" id="sups"></div>
<div id="ph" class="ph" style="display:none"></div>
<div id="msg" class="msg info">Чета склада…</div>
<table class="ol" id="tb"></table>
<pre class="tx" id="tx" style="display:none"></pre>
<div class="acts" id="acts" style="display:none"><a class="btn" id="vb" href="#">Viber до доставчика</a><button class="ghost" onclick="cp()">📋 Копирай</button><button class="ghost" onclick="toOwner()">✈️ Прати на Ясен</button></div>
</div>
<script>
var K=${JSON.stringify(k)},PK=${JSON.stringify(SUPPLY_PACK)},SUPS=${JSON.stringify(ORDER_SUPPLIERS)},PH=${JSON.stringify(SUPPLIER_VIBER)},RAW=[],SEL=SUPS[0];
function $(i){return document.getElementById(i)}
function msg(t,c){var m=$('msg');m.className='msg '+(c||'info');m.textContent=t}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function f(n){return String(Math.round(Number(n)*100)/100).replace('.',',')}
function sug(r){if(r.c===null||!r.v28)return 0;var q=r.v28*(r.lead+7)-r.s;if(q<=0)return 0;var p=PK[r.id];return p?Math.ceil(q/p.size):(/бр/.test(r.u)?Math.ceil(q):Math.ceil(q*2)/2)}
function unit(r){var p=PK[r.id];return p?p.name:r.u}
function sups(){$('sups').innerHTML=SUPS.map(function(s){var n=RAW.filter(function(r){return r.sup===s}).length;return '<button class="'+(s===SEL?'on':'ghost')+'" onclick="pick(this.textContent.split(\\' (\\')[0])">'+esc(s)+' ('+n+')</button>'}).join('')}
function pick(s){SEL=s;sups();draw()}
function draw(){var rs=RAW.filter(function(r){return r.sup===SEL}).sort(function(a,b){return (a.c===null?999:a.c-a.lead)-(b.c===null?999:b.c-b.lead)});
var ph=PH[SEL],lead=rs.length?rs[0].lead:null;
$('ph').style.display='';
$('ph').innerHTML=(ph?'📞 <b>'+esc(SEL)+'</b> <a href="viber://chat?number='+encodeURIComponent(ph)+'">'+esc(ph)+'</a>':'📞 <b>'+esc(SEL)+'</b> — <span style="color:var(--sun)">няма Viber номер</span>')+(lead!==null?' · доставка след '+lead+' дни':'');
if(!rs.length){$('tb').innerHTML='<tr><td>Няма артикули от този доставчик.</td></tr>';txt();return}
$('tb').innerHTML='<tr class="hd"><th>Продукт</th><th>Наличност</th><th>Поръчай</th></tr>'+rs.map(function(r){var low=r.c!==null&&r.c-r.lead<2,v=sug(r);
return '<tr class="'+(low?'low':'')+'">'+
'<td class="n"><b>'+esc(r.n)+'</b><i>стига '+(r.c===null?'—':f(r.c)+' дни')+'</i></td>'+
'<td class="st'+(low?' lowc':'')+'">'+f(r.s)+' '+esc(r.u)+'</td>'+
'<td class="num"><input inputmode="decimal" data-id="'+r.id+'" value="'+(v||'')+'" placeholder="0" oninput="txt()"><i class="u">'+esc(unit(r))+'</i></td></tr>'}).join('');txt()}
function lines(){var out=[];document.querySelectorAll('#tb input').forEach(function(i){var v=parseFloat(String(i.value).replace(',','.'))||0;if(v<=0)return;var r=RAW.filter(function(x){return String(x.id)===i.dataset.id})[0];var p=PK[r.id];
out.push('• '+r.n+' — '+(p?f(v)+' × '+p.name+' (общо '+f(v*p.size)+' '+r.u+')':f(v)+' '+r.u))});return out}
function txt(){var l=lines();if(!l.length){$('tx').style.display='none';$('acts').style.display='none';return}
var d=new Date();var t='Здравейте! Поръчка от Човек и Бъдеще Ст.Загора, Хрищенско 30:'+String.fromCharCode(10)+l.join(String.fromCharCode(10))+String.fromCharCode(10)+'Благодаря!';
$('tx').textContent=t;$('tx').style.display='';$('acts').style.display='';$('vb').textContent='📲 Viber '+esc(SEL);
// Viber не носи текст към конкретен номер → ползваме forward?text: отваря Viber с ГОТОВИЯ
// текст (шаблона), ти избираш доставчика и натискаш Изпрати. Текстът се и копира за резерва.
$('vb').href='viber://forward?text='+encodeURIComponent(t)}
// Viber РЕЖЕ текста във forward?text на ~200 знака → дългата заявка стигаше наполовина.
// Затова: (1) копираме целия текст; (2) телефонът отваря „Сподели" с ЦЕЛИЯ текст (избираш Viber);
// (3) без „Сподели": кратък текст → forward, дълъг → чатът на доставчика + „Постави".
$('vb')&&document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('#vb');if(!a)return;autoOwner();var t=$('tx').textContent;try{navigator.clipboard&&navigator.clipboard.writeText(t)}catch(x){}
if(navigator.share){e.preventDefault();navigator.share({text:t}).then(function(){msg('✓ Избери Viber → «'+SEL+'» → Изпрати. Целият текст е вътре.','ok')},function(){msg('Текстът е копиран. Отвори Viber → «'+SEL+'» → задръж в полето → Постави.','info')});return}
if(t.length>180){e.preventDefault();var ph=PH[SEL];msg('Заявката е дълга — текстът е КОПИРАН. В чата с «'+SEL+'»: задръж в полето → Постави → Изпрати.','ok');if(ph)location.href='viber://chat?number='+encodeURIComponent(ph);return}
msg('✓ Viber се отвори с готовия текст. Избери «'+SEL+'» и натисни Изпрати. (Ако е празно — задръж и Постави.)','ok')})
var LAST='',LT=0;
// 02.11 — при натискане на «Viber до доставчика» копие на поръчката отива САМО на Ясен в Telegram (без въпрос; не повече от веднъж за същия текст в рамките на 2 мин)
function autoOwner(){var t='🛒 Поръчка към '+SEL+' (пусната към доставчика):'+String.fromCharCode(10)+lines().join(String.fromCharCode(10));if(t===LAST&&Date.now()-LT<120000)return;LAST=t;LT=Date.now();
try{fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:K,action:'tg_supply',text:t})})}catch(x){}}
function cp(){var t=$('tx').textContent;(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){msg('✓ Копирано','ok')},function(){prompt('Копирай:',t)})}
function toOwner(){var t='Поръчка към '+SEL+':'+String.fromCharCode(10)+lines().join(String.fromCharCode(10));if(!confirm('Да пратя на Ясен в Telegram?'))return;
fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:K,action:'tg_supply',text:t})}).then(function(r){return r.json()}).then(function(j){msg(j.ok?'✓ Пратено на Ясен':'Не мина: '+(j.error||''),j.ok?'ok':'err')})}
function load(){msg('Чета склада…','info');fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:K,action:'stock_report'})}).then(function(r){return r.json()}).then(function(d){if(!d.ok){msg('Грешка: '+(d.error||''),'err');return}RAW=d.raw||[];sups();draw();msg('Цех + точка заедно · предложението стига до доставката след следващата (+7 дни). Поправи числата и прати.','ok')}).catch(function(e){msg('Мрежова грешка: '+e,'err')})}
load();
</script></body></html>`;
}

// ── HANDLER ──────────────────────────────────────────────────────────────────
// ★ 02.11 — хуморът на бота към девойките: лека, добронамерена закачка + какво да напишат.
const BANTER = {
  hi: ["Здравей, {n}! 👋 Тук съм, будно съм и без кафе.", "О, {n}! Токмо те чаках. Е, не чак, но почти. 😄", "Хей, {n}! Днес сме по-усмихнати от касовия апарат."],
  thanks: ["Моля, моля! Работя за комплименти и за много малко ток. 🔌", "Няма за какво! Но ако искаш — запиши ме в заплатата. 😄", "Винаги! Само не казвай на шефа, че се радвам."],
  mood: ["Дръж се, {n}! Щом ботът не се оплаква, не се оплаквай и ти. 💪", "Кафе, усмивка и пак напред. Аз пия само ток, но препоръчвам кафето. ☕", "Ти ще се справиш. Аз само натискам бутони и се правя на важен. 😎"],
  any: ["Хм, това не е в менюто ми, {n}. 🤔 Аз разбирам само „заявка“ и малко от шеги.", "Много интересно! Нищо не разбрах, но звучи важно. 😄", "{n}, аз съм бот, не гадател. 🔮 Кажи ми „заявка“ и ще се разберем.", "Закачаш ме, а? 😏 Добре, ще ти го върна: аз поне не закъснявам за работа!", "Не мога да отговоря на това, но мога да направя заявка за цеха. Тя поне не се обижда. 📝", "Ей, {n}, не ме разсейвай — пресмятам колко суши ти трябва! 🍣"],
  tail: { tochka: "\n\nАко ти трябва цехът — напиши <b>заявка</b>.", sklad: "\n\nЗа заявките от точката — напиши <b>склад</b>." }
};
const JOKES = [
  "😄 Знаете ли защо ботът не закъснява? Защото няма кой да му каже, че трафикът е лош.",
  "🍣 Суши ролът казва на ориза: „Хайде, стегни се, днес има много поръчки!“ Оризът: „Лепя се, лепя се...“",
  "☕ Ботът не пие кафе, но пак е готов за работа. Вие какво обяснение имате?",
  "🐟 Рибата отиде на интервю. Питат я: „Имате ли опит?“ „Да, много. Работила съм в голяма мрежа.“",
  "📝 Днес ботът ви желае заявките да са навреме, а сушито да е като в рекламата. 😉",
  "🥢 Ако пръчиците са две, значи не сте сами. Ако са една, значи ви е отнесло ориза.",
  "😎 Ботът обяви: днес всички са добри, а най-добри са тези, които пишат заявката преди 10:00."
];
function banter(text, role, first) {
  const t = String(text || "").toLowerCase();
  const pool = /здрав|здрас|добро утро|добър ден|добър вечер|привет|хей|здр\b/.test(t) ? BANTER.hi
    : /благодар|мерси|мерсй|thanks/.test(t) ? BANTER.thanks
    : /уморе|скуч|тежк|боли|писна|не ми се/.test(t) ? BANTER.mood : BANTER.any;
  const s = pool[Math.floor(Math.random() * pool.length)].replace(/\{n\}/g, first || "ти");
  return s + (BANTER.tail[role] || "");
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const q = (req.query && typeof req.query === "object") ? req.query : {};
  // `TRANSFER_TOKEN` е собственият ключ на този инструмент (точката го ползва от
  // телефона си); старите ключове също се приемат, за да работи един и същ линк.
  const viewTokens = [process.env.OWNER_TOKEN, process.env.TRANSFER_TOKEN, process.env.CEX_VIEW_TOKEN, process.env.RECONCILE_TOKEN, process.env.PREVIEW_TOKEN, process.env.PAY_HMAC_SECRET].filter(Boolean);

  // ★ S43 — данни за таблото „Конкуренти“ (motamo.bg/konkurenti/): ?view=competitors&k=<ключ> (lib/competitors.js; не е нова функция заради лимита от 12)
  if (q.view === "competitors") return require("../lib/competitors.js")(req, res);

  // ★ S25 — сигнал за склада в Telegram групата: Vercel cron всяка сутрин (GET ?cron=stock)
  // или ръчно (POST action tg_stock_alert). Суровини, които НЯМА да стигнат до доставката
  // (+2 дни резерв). Най-много веднъж на ден (Supabase `cex_tg_sent`, kind "stock").
  // ★ S25 — полунощ: ботът трие съобщенията си, чийто ден е минал (Vercel cron ?cron=clean).
  if (req.method === "GET" && q.cron === "clean") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    res.status(200).json(await TG.tgCleanup());
    return;
  }
  // ★ S34 — Часове за заплата: сутрешен отчет за вчера към собственика (cron, UTC → часът се проверява в кода).
  // ★ S36 — петъчно „Добър уикенд“ с оборота за седмицата (само към собственика).
  if (req.method === "GET" && q.cron === "weekend") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const test = !!(process.env.PEEK_TOKEN && String(req.headers && req.headers["x-peek-token"] || "") === process.env.PEEK_TOKEN);
    const ok = test || (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/weekend.js").run({ force: test })); } catch (e) { res.status(502).json({ ok: false, error: "weekend_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  // ★ S36 — „Пийте вода“ в групата на всеки 2 часа (Пн–Пт 11/13/15/17 ч София).
  if (req.method === "GET" && q.cron === "water") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/water.js").run({})); } catch (e) { res.status(502).json({ ok: false, error: "water_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  // ★ S37 — сигнал към собственика, ако ДОСТАВКА (D-…) чака куриер ≥15 мин (на „Очаква куриер“). Vercel cron: отделен запис на 15 мин.
  if (req.method === "GET" && q.cron === "dlvwatch") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    // 09.11: GitHub Actions пуска само ~2×/ден → вика се и от Supabase pg_cron (ключ `k` като при ricecheck)
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")))
      || (q.k && await require("../lib/push.js").cronKeyOk(q.k));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/dlv-watch.js").run({})); } catch (e) { res.status(502).json({ ok: false, error: "dlvwatch_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  // ★ 04.11 — проверка за ориза на точката в 15:00 (Пн–Сб): вика се от Supabase pg_cron в 12:00 и 13:00 UTC; праща САМО между 15:00 и 15:19 София и веднъж на ден. ?dry=1 само показва.
  if (req.method === "GET" && q.cron === "ricecheck") {
    const P = require("../lib/push.js");
    if (!process.env.PEEK_TOKEN || !(await P.cronKeyOk(q.k))) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try {
      const now = new Date(), today = TG.sofiaDate(now);
      const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Sofia", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
      const dow = new Date(today + "T12:00:00Z").getUTCDay();
      if (q.dry !== "1" && q.force !== "1" && (dow === 0 || hm < "14:30" || hm >= "14:50")) { res.status(200).json({ ok: true, skipped: "not_now", hm }); return; }
      if (q.dry !== "1" && await TG.sentGet("rice_check", today)) { res.status(200).json({ ok: true, skipped: "already_sent" }); return; }
      const out = await require("../lib/rice.js").check(shopCall, now);
      if (q.dry === "1") { res.status(200).json({ ok: true, dry: true, ...out }); return; }
      if (out.used != null && out.used < 0.5) { res.status(200).json({ ok: true, skipped: "no_sales" }); return; }
      await TG.tgSend(out.text, TG.OWNER_CHAT_ID, today);
      await TG.tgSend(out.text, TG.CEX_CHAT_ID, today).catch(() => null); // 04.11: и в групата
      await TG.sentSave("rice_check", today, { extra_kg: out.extra_kg, used: out.used });
      res.status(200).json({ ok: true, sent: true, extra_kg: out.extra_kg });
    } catch (e) { res.status(502).json({ ok: false, error: "rice_failed", message: String(e && e.message).slice(0, 120) }); }
    return;
  }
  // ★ 05.11 — понеделнишки списък за зареждане на точката (съставки без цеха): вика се от Supabase pg_cron в 06:00 и 07:00 UTC; праща САМО в понеделник 09:00–09:19 София, веднъж на ден, само на собственика. ?dry=1 само показва.
  if (req.method === "GET" && q.cron === "directlist") {
    const P = require("../lib/push.js");
    if (!process.env.PEEK_TOKEN || !(await P.cronKeyOk(q.k))) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try {
      const now = new Date(), today = TG.sofiaDate(now);
      const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Sofia", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
      const dow = new Date(today + "T12:00:00Z").getUTCDay();
      if (q.dry !== "1" && (dow !== 1 || hm < "09:00" || hm >= "09:20")) { res.status(200).json({ ok: true, skipped: "not_now", hm }); return; }
      if (q.dry !== "1" && await TG.sentGet("direct_list", today)) { res.status(200).json({ ok: true, skipped: "already_sent" }); return; }
      const out = await require("../lib/direct-list.js").build(shopCall, now);
      if (q.dry === "1") { res.status(200).json({ ok: true, dry: true, ...out }); return; }
      await TG.tgSend(out.text, TG.OWNER_CHAT_ID, today);
      await TG.sentSave("direct_list", today, { n: out.rows.filter(r => r.load > 0).length });
      res.status(200).json({ ok: true, sent: true });
    } catch (e) { res.status(502).json({ ok: false, error: "directlist_failed", message: String(e && e.message).slice(0, 120) }); }
    return;
  }
  // ★ 04.11 — push известия за статуса на поръчките: вика се на минута от Supabase pg_cron (ключ k = HMAC от PEEK_TOKEN). ?dry=1 само показва.
  if (req.method === "GET" && q.cron === "push") {
    const P = require("../lib/push.js"), O = require("./order.js");
    if (!process.env.PEEK_TOKEN || !(await P.cronKeyOk(q.k))) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await P.tick(shopCall, O.accountState, O.findByRef, { dry: q.dry === "1" })); } catch (e) { res.status(502).json({ ok: false, error: "push_failed", message: String(e && e.message).slice(0, 120) }); }
    return;
  }
  // ★ 03.11 — пулс на планираните задачи (на 15 мин от GitHub Actions heartbeat.yml): Telegram при закъснение >35 мин и при връщане. ?dry=1 само показва решението.
  if (req.method === "GET" && q.cron === "heartbeat") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")))
      || (process.env.RECONCILE_TOKEN && q.token === process.env.RECONCILE_TOKEN) // 04.11: и от cron-job.org (GitHub графикът не тръгва)
      || (q.k && await require("../lib/push.js").cronKeyOk(q.k)); // и от Supabase pg_cron (на 5 мин)
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/task-heartbeat.js").run({ dry: q.dry === "1", restart: q.restart === "1" })); } catch (e) { res.status(502).json({ ok: false, error: "heartbeat_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  // ★ S38 — на час: Barsy отговаря ли (публичен + резервен вход); Telegram само при проблем. GitHub Actions barsywatch.yml.
  if (req.method === "GET" && q.cron === "barsywatch") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/barsy-watch.js").run({})); } catch (e) { res.status(502).json({ ok: false, error: "barsywatch_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  // ★ S36 — сутрешно време + позитивна мисъл (7:00 София; Vercel cron е в UTC → две записи, run() праща само в 7 ч).
  if (req.method === "GET" && q.cron === "weather") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/weather.js").run({})); } catch (e) { res.status(502).json({ ok: false, error: "weather_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  if (req.method === "GET" && q.cron === "tc_report") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await TC.cronReport()); } catch (e) { res.status(502).json({ ok: false, error: "tc_report_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }
  // ★ S33 — Контрол на качеството в цеха: 16:00 бутон към формата, 17:30 сигнал при непопълнен (Vercel cron, UTC → часът се проверява в кода).
  if (req.method === "GET" && (q.cron === "qc_prompt" || q.cron === "qc_check")) {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    // ВИНАГИ публичният адрес: cron се вика през адреса на конкретния деплой (защитен от Vercel — хората получаваха „Заявката е изпратена" вместо формата).
    const baseQ = "https://motamo-api.vercel.app/api/transfer";
    res.status(200).json(q.cron === "qc_prompt" ? await QC.cronPrompt(baseQ) : await QC.cronCheck());
    return;
  }
  const isCron = req.method === "GET" && q.cron === "stock";
  const manual = req.method === "POST" && req.body && (typeof req.body === "object" ? req.body : {}).action === "tg_stock_alert";
  if (isCron || manual) {
    const b = typeof req.body === "object" && req.body ? req.body : {};
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const cronOk = isCron && ((process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || ""))));
    const manOk = manual && viewTokens.some(t => b.token === t);
    if (!cronOk && !manOk) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    const NL = "\n";
    const today = TG.sofiaDate();
    const standing = null;
    if (!b.force && !b.dry) { const was = await TG.sentGet("stock", today).catch(() => null); if (was) { res.status(200).json({ ok: true, skipped: "already_sent_today", standing }); return; } }
    const rep = await stockReport();
    const low = (rep.raw || []).filter(r => r.c !== null && r.c - r.lead < 2).sort((a, b2) => (a.c - a.lead) - (b2.c - b2.lead));
    // ★ S25 — слято със сутрешната задача „Суровини в цеха": какво НЕ стига за ДНЕШНОТО производство
    // (разносът за деня по рецептата срещу склада; cex-plan action shortage). Суровините спират
    // производството (трябва доставка); заготовките само се изброяват — ① ги прави.
    let sh = null;
    try {
      const tok = [process.env.CEX_VIEW_TOKEN, process.env.RECONCILE_TOKEN, process.env.PAY_HMAC_SECRET].find(Boolean);
      // Винаги през публичния адрес: при cron `host` е адресът на самия деплой (зад защитата на
      // Vercel → HTML вместо JSON → „Цехът не отговори" всяка сутрин). Един повторен опит при засечка.
      for (let i = 0; i < 2 && !(sh && sh.ok); i++) {
        try {
          const rr = await fetch("https://motamo-api.vercel.app/api/cex-plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: tok, action: "shortage", date: today }) });
          sh = await rr.json();
        } catch (e) { sh = null; }
      }
    } catch (e) { sh = null; }
    const shRaw = sh && sh.ok ? (sh.shortages || []).filter(x => x.cat === "Суровини") : [];
    const shZag = sh && sh.ok ? (sh.shortages || []).filter(x => x.cat === "Заготовки") : [];
    const fq = x => String(Math.round(x * 10) / 10).replace(".", ",");
    const f3 = x => String(Math.round(Number(x) * 1000) / 1000).replace(".", ",");
    const parts = [];
    if (!sh || !sh.ok) parts.push("⚠️ Цехът не отговори — не мога да сметна недостига за днешното производство.");
    else if (!sh.razos_accounts) parts.push("ℹ️ Още няма разнос за днес — недостигът за производството не е сметнат.");
    else if (shRaw.length) parts.push("🔴 <b>НЕ стигат за днешното производство</b> (зареди ПРЕДИ ①):" + NL + shRaw.map(x => `• <b>${TG.escHtml(x.name)}</b> — има ${f3(x.have == null ? 0 : x.have)}, трябва ${f3(x.need)} → липсват <b>${f3(x.deficit)}</b>`).join(NL));
    else parts.push("✅ Всички суровини стигат за днешното производство.");
    if (shZag.length) parts.push("🥣 Заготовки за правене днес: " + shZag.map(x => TG.escHtml(x.name)).join(", "));
    if (low.length) parts.push("⚠️ <b>Няма да стигнат до доставката</b> (поръчай):" + NL + low.map(r => `• <b>${TG.escHtml(r.n)}</b> — стига за ${fq(r.c)} дни · ${TG.escHtml(r.sup)} идва след ${r.lead}`).join(NL));
    if (!shRaw.length && !low.length && sh && sh.ok) { res.status(200).json({ ok: true, nothing: true, standing }); return; }
    const link = staffKey() ? NL + NL + `Склад и поръчка: https://motamo-api.vercel.app/api/transfer?view=stock&k=${staffKey()}` : "";
    const text = `📦 <b>Склад — сутрин</b>` + NL + NL + parts.join(NL + NL) + link;
    if (b.dry) { res.status(200).json({ ok: true, dry: true, text }); return; }
    const r = await TG.tgSend(text, null, today);
    if (!r.ok) { res.status(502).json({ ok: false, error: "telegram", message: r.error }); return; }
    await TG.sentSave("stock", today, { items: low.map(x => x.n), short: shRaw.map(x => x.name) }).catch(() => {});
    res.status(200).json({ ok: true, sent: low.length, short: shRaw.length, standing });
    return;
  }

  // ★ S25 — TELEGRAM WEBHOOK („ушите" на бота). Telegram праща всяко съобщение тук с
  // тайната в X-Telegram-Bot-Api-Secret-Token. Роли: нов човек пише /start → собственикът
  // получава бутони „Точка / Склад / Нищо". Точката пише „заявка" → бутон към формата;
  // складът пише „заявка" → бутон към екрана със заявките. Групата засега се игнорира.
  if (req.method === "POST" && q.tg === "hook") {
    const sec = String((req.headers && req.headers["x-telegram-bot-api-secret-token"]) || "");
    if (!TG.hookSecret() || sec !== TG.hookSecret()) { res.status(403).json({ ok: false }); return; }
    const up = (typeof req.body === "object" && req.body) ? req.body : (() => { try { return JSON.parse(req.body || "{}"); } catch (e) { return {}; } })();
    const base = "https://" + ((req.headers && req.headers.host) || "motamo-api.vercel.app") + "/api/transfer";
    const formBtn = () => ({ inline_keyboard: [[{ text: "📝 Отвори формата за заявка", url: `${base}?view=shop&k=${TG.pointKey()}` }]] });
    const skladBtn = () => ({ inline_keyboard: [[{ text: "🏠 Начало (склад)", url: `${base}?view=home&k=${TG.skladKey()}` }], [{ text: "📥 Заявки от точката", url: `${base}?view=cex&k=${TG.skladKey()}` }, { text: "📤 Изпрати към точката", url: `${base}?view=push&k=${TG.skladKey()}` }], [{ text: "🏭 Производство", url: `${base}?view=produce&k=${TG.skladKey()}` }, { text: "🛒 Поръчка", url: `${base}?view=order&k=${TG.skladKey()}` }], [{ text: "🧾 Склад", url: `${base}?view=stock&k=${staffKey()}` }]] });
    const ROLE_BG = { tochka: "Точка", sklad: "Склад (цех)", shofior: "Шофьор", owner: "Собственик", none: "без роля" };
    try {
      // /id — връща ID на чата (за да вържем нова група, напр. „МОТАМО поръчки“). Безвредно: ID на чат не е тайна.
      if (up.message && /^\/id(@\w+)?$/i.test(String(up.message.text || "").trim()) && up.message.chat) {
        await TG.tgApi("sendMessage", { chat_id: up.message.chat.id, text: "ID на този чат: " + up.message.chat.id });
        res.status(200).json({ ok: true }); return;
      }
      // ★ S37 — бутон „🛵 Предадена на куриера“ в групата „МОТАМО поръчки“ (callback `hd:<D-номер>`).
      if (up.callback_query && /^hd:/.test(String(up.callback_query.data || ""))) {
        const cq = up.callback_query, GRP = require("../lib/orders-group.js");
        const ref = String(cq.data).slice(3).trim().toUpperCase();
        const fromChat = String((cq.message && cq.message.chat && cq.message.chat.id) || "");
        const okChat = (TG.ORDERS_CHAT_ID && fromChat === TG.ORDERS_CHAT_ID) || String((cq.from || {}).id) === TG.OWNER_CHAT_ID;
        if (!/^D-[A-Z0-9]{4,8}$/.test(ref) || !okChat) { await TG.tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: "Няма достъп." }); res.status(200).json({ ok: true }); return; }
        const who = String((cq.from || {}).first_name || (cq.from || {}).username || "").slice(0, 40);
        const hm = new Intl.DateTimeFormat("bg-BG", { timeZone: "Europe/Sofia", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
        const done = await GRP.handoffGet(ref);
        // Проверява реда в Barsy и мести 11 → 12 САМО ако е „Очаква куриер“ (lib/handoff.js); без втори опит при грешка.
        let hr = null;
        // и при „вече е отбелязано“ пак проверяваме — мести се само ред, който още чака куриер (идемпотентно)
        try { hr = await require("../lib/handoff.js").handoff(ref); }
        catch (e) { hr = { ok: false, moved: [], skipped: [], text: "Не мога да се свържа с Barsy. Опитай пак след малко." }; }
        const allHanded = !!hr && hr.ok && hr.moved.every(m => m.verified) && hr.skipped.every(s => /вече е предадена|вече е изпълнена/.test(s.reason));
        if (!allHanded && !(done && !(hr && hr.ok))) {
          // нищо не е променено докрай — бутонът остава, човекът получава обяснение
          await TG.tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: String((hr && hr.text) || "Не успях.").slice(0, 190), show_alert: true });
          res.status(200).json({ ok: true }); return;
        }
        if (!done) await GRP.handoffSave(ref, who);
        const by = done ? ((done.payload || {}).by || "") : who;
        await TG.tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: done ? "Вече е отбелязано." : "Предадена на куриера ✔ (отбелязано и в Barsy)" });
        if (cq.message) {
          const keep = ((cq.message.reply_markup && cq.message.reply_markup.inline_keyboard) || []).filter(r => r.some(b => b.url));
          await TG.tgApi("editMessageReplyMarkup", { chat_id: cq.message.chat.id, message_id: cq.message.message_id,
            reply_markup: { inline_keyboard: [[{ text: `✅ Предадена на куриера · ${by}${done ? "" : " · " + hm}`, callback_data: "hd:done" }]].concat(keep) } });
        }
        res.status(200).json({ ok: true }); return;
      }
      // ★ S34 — часове за заплата: бутони „Отмени" и „Кой отбелязва часове" (екип)
      if (up.callback_query && /^(tc|ts):/.test(String(up.callback_query.data || ""))) {
        await TC.handleCallback(up.callback_query, String((up.callback_query.from || {}).id) === TG.OWNER_CHAT_ID, (req.headers && req.headers.host) || "motamo-api.vercel.app");
        res.status(200).json({ ok: true }); return;
      }
      // собственикът натиска бутон за роля
      if (up.callback_query && /^(st|ok|pb|pr|sl|sn|bk):/.test(String(up.callback_query.data || ""))) {
        const cu = await TG.userGet(Number((up.callback_query.from || {}).id));
        if (cu && (cu.role === "shofior" || cu.role === "owner")) { await DRV.handleCallback(up.callback_query, (req.headers && req.headers.host) || "motamo-api.vercel.app"); res.status(200).json({ ok: true }); return; }
      }
      // живото местоположение идва като РЕДАКТИРАНО съобщение
      if (up.edited_message && up.edited_message.location && up.edited_message.chat && up.edited_message.chat.type === "private") {
        const eu = await TG.userGet(Number((up.edited_message.from || {}).id));
        if (eu && eu.role === "shofior") await DRV.handleLocation(Number(up.edited_message.from.id), up.edited_message.location, (req.headers && req.headers.host) || "motamo-api.vercel.app");
        res.status(200).json({ ok: true }); return;
      }
      if (up.callback_query) {
        const cq = up.callback_query, from = cq.from || {};
        const m = /^role:(\d+):(tochka|sklad|shofior|none)$/.exec(String(cq.data || ""));
        if (String(from.id) !== TG.OWNER_CHAT_ID || !m) { await TG.tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: "Само собственикът задава роли." }); res.status(200).json({ ok: true }); return; }
        const uid = Number(m[1]), role = m[2];
        const u = await TG.userGet(uid);
        await TG.userUpsert({ user_id: uid, name: u && u.name, username: u && u.username, role });
        await TG.tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: "Записано: " + ROLE_BG[role] });
        if (cq.message) await TG.tgApi("editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: "HTML",
          text: `✓ <b>${TG.escHtml((u && u.name) || uid)}</b> е <b>${ROLE_BG[role]}</b>` });
        if (role === "tochka") await TG.tgSend("✅ Одобрен си като <b>Точка</b>.\nЗа заявка към цеха напиши <b>заявка</b> (до 10:00 всеки ден).", String(uid), null, formBtn());
        else if (role === "shofior") await TG.tgSend("✅ Одобрен си като <b>Шофьор</b>.\nКогато си готов, натисни <b>🚚 Тръгвам</b> (или напиши думата тръгвам) — ще ти дам обектите за деня с навигация.", String(uid), null, { keyboard: [[{ text: "🚚 Тръгвам" }]], resize_keyboard: true, is_persistent: true });
        else if (role === "sklad") await TG.tgSend("✅ Одобрена си като <b>Склад (цех)</b>.\nТук ще идват заявките от точката. Напиши <b>заявка</b>, за да ги отвориш.", String(uid), null, skladBtn());
        res.status(200).json({ ok: true }); return;
      }
      const msgU = up.message;
      if (msgU && msgU.chat && msgU.chat.type === "private") {
        const from = msgU.from || {}, uid = Number(from.id), text = String(msgU.text || "").trim();
        const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || String(uid);
        let u = await TG.userGet(uid);
        if (String(uid) === TG.OWNER_CHAT_ID && (!u || u.role !== "owner")) { await TG.userUpsert({ user_id: uid, name, username: from.username || null, role: "owner" }); u = { role: "owner" }; }
        if (!u) {
          await TG.userUpsert({ user_id: uid, name, username: from.username || null, role: null });
          await TG.tgSend(`👤 Нов човек при бота: <b>${TG.escHtml(name)}</b>${from.username ? " (@" + TG.escHtml(from.username) + ")" : ""}\nКаква роля да има?`, TG.OWNER_CHAT_ID, null,
            { inline_keyboard: [[{ text: "🏪 Точка", callback_data: `role:${uid}:tochka` }, { text: "📦 Склад (цех)", callback_data: `role:${uid}:sklad` }], [{ text: "🚚 Шофьор", callback_data: `role:${uid}:shofior` }, { text: "✖ Нищо", callback_data: `role:${uid}:none` }], [{ text: "⏱ Часове · Цех", callback_data: `ts:${uid}:cex` }, { text: "⏱ Часове · Точка", callback_data: `ts:${uid}:shop` }]] });
          await TG.tgSend("Здравей! 👋 Аз съм ботът на MOTAMO. Изчакай собственикът да те одобри.", String(uid));
          res.status(200).json({ ok: true }); return;
        }
        const role = u.role;
        const hostD = (req.headers && req.headers.host) || "motamo-api.vercel.app";
        // ★ S34 — „Започнах / Приключих" и командите за часове (преди ролите: важи за всички в екипа)
        if (text && await TC.handleMessage(uid, text, u, String(uid) === TG.OWNER_CHAT_ID, hostD)) { res.status(200).json({ ok: true }); return; }
        // 02.11 — агенти: „Поща: текст" (само собственикът) → опашка agent_inbox; агентът я взима до 10 мин и отговаря в Telegram
        // „Цех: текст" и снимка с надпис „Цех" (документ за зареждане) → body „photo:<file_id> бележка"
        // 03.11 — бързи команди (само собственикът): оборот · суровини · цех · сайт · помощ → отговор до секунди, без агент
        if (role === "owner" && text) {
          const cr = await require("../lib/bot-commands.js").handle(text, { shopCall, cexToken: () => cexToolKey() });
          if (cr) { await TG.tgSend(TG.escHtml(cr), String(uid)); res.status(200).json({ ok: true }); return; }
        }
        const capt = String(msgU.caption || "").trim();
        const ma = role === "owner" && (text.match(/^(поща|цех)\s*:\s*([\s\S]+)$/i) || (msgU.photo && msgU.photo.length && capt.match(/^(цех)\s*:?\s*([\s\S]*)$/i)));
        if (ma) {
          const agentName = ma[1].toLowerCase(), photoId = msgU.photo && msgU.photo.length ? msgU.photo[msgU.photo.length - 1].file_id : null;
          const bodyTxt = (photoId ? `photo:${photoId} ` : "") + ma[2].trim();
          const ar = await fetch(`${SB_URL}/rest/v1/agent_inbox`, { method: "POST", headers: { ...sbHeaders(), Prefer: "return=minimal" },
            body: JSON.stringify({ agent: agentName, body: bodyTxt.trim().slice(0, 2000), chat_id: String(uid) }) });
          const label = agentName === "цех" ? "Цех" : "Поща";
          await TG.tgSend(ar.ok ? `📬 ${label}: приех. Отговарям до 10 минути.` : `⚠️ Не успях да предам на ${label}. Опитай пак.`, String(uid));
          res.status(200).json({ ok: true }); return;
        }
        // 02.11 — само собственикът: „шега" = показва шегата за деня и получателите; „шега да" = праща я на всички с роля „Точка"
        // „шега: текст" = показва ТВОЯ шега; „шега да: текст" = праща я (текстът се взема от самата команда, без запомняне)
        const mj = role === "owner" && text.match(/^шега(\s+да)?\s*:\s*([\s\S]+)$/i);
        if (mj) {
          const rr = await fetch(`${TG.SB_URL}/rest/v1/cex_tg_users?select=user_id,name&role=eq.tochka&order=name`, { headers: TG.sbH });
          const people = rr.ok ? await rr.json() : [], joke = mj[2].trim();
          if (!people.length) await TG.tgSend("Няма никой с роля Точка.", String(uid));
          else if (!mj[1]) await TG.tgSend(`😄 Твоята шега:\n\n${TG.escHtml(joke)}\n\nЩе я получат: ${people.map(p => TG.escHtml(p.name || p.user_id)).join(", ")} и групата „МОТАМО".\nЗа да я пратя, напиши <b>шега да: </b> и после същия текст.`, String(uid));
          else { const out = TG.escHtml(joke); for (const p of people) await TG.tgSend(out, String(p.user_id)); await TG.tgSend(out, TG.CEX_CHAT_ID); await TG.tgSend(`✅ Шегата е пратена на ${people.length} души и в групата „МОТАМО".`, String(uid)); }
          res.status(200).json({ ok: true }); return;
        }
        if (role === "owner" && /^шега(\s+да)?$/i.test(text)) {
          const rr = await fetch(`${TG.SB_URL}/rest/v1/cex_tg_users?select=user_id,name&role=eq.tochka&order=name`, { headers: TG.sbH });
          const people = rr.ok ? await rr.json() : [];
          const joke = JOKES[Math.floor(Date.parse(TG.sofiaDate() + "T12:00:00Z") / 86400000) % JOKES.length];
          if (!people.length) await TG.tgSend("Няма никой с роля Точка.", String(uid));
          else if (!/\s+да$/i.test(text)) await TG.tgSend(`😄 Шега за деня:\n\n${joke}\n\nЩе я получат: ${people.map(p => TG.escHtml(p.name || p.user_id)).join(", ")} и групата „МОТАМО".\nЗа да я пратя, напиши <b>шега да</b>.`, String(uid));
          else { for (const p of people) await TG.tgSend(joke, String(p.user_id)); await TG.tgSend(joke, TG.CEX_CHAT_ID); await TG.tgSend(`✅ Шегата е пратена на ${people.length} души и в групата „МОТАМО".`, String(uid)); }
          res.status(200).json({ ok: true }); return;
        }
        if (role === "shofior" || (role === "owner" && /маршрут|тръгвам/i.test(text))) { // 03.12 — без местоположението на собственика
          if (msgU.location) await DRV.handleLocation(uid, msgU.location, hostD);
          else if (msgU.photo) await DRV.handlePhoto(uid, msgU);
          else await DRV.handleText(uid, text, hostD);
          res.status(200).json({ ok: true }); return;
        }
        const wantsReq = /заявк|zayav|^\/zayavka/i.test(text);
        if (role === "tochka" || role === "owner") {
          if (wantsReq || /^\/start/.test(text)) { await TG.tgSend("📝 Попълни заявката към цеха (до 10:00):", String(uid), null, formBtn()); res.status(200).json({ ok: true }); return; }
        }
        if (role === "sklad" || role === "owner") {
          if (wantsReq || /^\/start/.test(text) || /склад/i.test(text)) { await TG.tgSend("📦 Заявките от точката и складът:", String(uid), null, skladBtn()); res.status(200).json({ ok: true }); return; }
        }
        if (role == null) { await TG.tgSend("Изчакай собственикът да те одобри. 🙏", String(uid)); res.status(200).json({ ok: true }); return; }
        // 02.11: девойките се закачат с бота → отговаря с лека, добронамерена закачка + подсказка какво да напише
        if (role === "tochka" || role === "sklad") { await TG.tgSend(banter(text, role, from.first_name), String(uid)); }
      }
    } catch (e) { console.error(JSON.stringify({ event: "tg_hook_error", message: String(e && e.message) })); }
    res.status(200).json({ ok: true }); // Telegram иска 200, иначе преповтаря
    return;
  }

  // ★ S25 — 9:30 напомняне към Точката (само ако днес няма заявка) — cron ?cron=remind.
  // ★ S25 — 9:00 дневният ориз (cron ?cron=rice) — произвежда липсата и прехвърля.
  if (req.method === "GET" && (q.cron === "remind" || q.cron === "rice")) {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    const today = TG.sofiaDate(), dow = new Date(today + "T12:00:00Z").getUTCDay();
    if (dow < 1 || dow > 5) { res.status(200).json({ ok: true, skipped: "weekend" }); return; }
    if (q.cron === "rice") {
      if (!STANDING_ENABLED) { res.status(200).json({ ok: true, skipped: "disabled" }); return; }
      if (await TG.sentGet("standing", today).catch(() => null)) { res.status(200).json({ ok: true, skipped: "already" }); return; }
      await TG.sentSave("standing", today, { started: new Date().toISOString() }).catch(() => {});
      const st = await runStanding(module.exports, (req.headers && req.headers.host) || "motamo-api.vercel.app").catch(e => ({ ok: false, error: String(e && e.message) }));
      await TG.sentSave("standing", today, st || {}).catch(() => {});
      res.status(200).json({ ok: true, standing: st }); return;
    }
    // remind: има ли днес заявка от точката (не автоматичната)?
    const rows = await sbSelect(`for_date=eq.${today}&limit=50`).catch(() => []);
    const hasReq = (rows || []).some(r => r.for_date === today && !/постоянно дневно/.test(String(r.note || "")));
    if (hasReq) { res.status(200).json({ ok: true, skipped: "has_request" }); return; }
    const base = "https://" + ((req.headers && req.headers.host) || "motamo-api.vercel.app") + "/api/transfer";
    const n = await TG.sendToRole("tochka", "⏰ <b>Напомняне:</b> заявката към цеха е <b>до 10:00</b>. Още няма заявка за днес.", today,
      { inline_keyboard: [[{ text: "📝 Отвори формата за заявка", url: `${base}?view=shop&k=${TG.pointKey()}` }]] });
    res.status(200).json({ ok: true, reminded: n }); return;
  }

  // Манифестът се сервира от същия адрес, за да е в обхвата на страницата.
  if (req.method === "GET" && q.view === "manifest") {
    if (!viewTokens.some(t => q.k === t) && !isStaff(q.k) && q.k !== TG.skladKey() && q.k !== TG.pointKey()) { res.status(403).json({ error: "forbidden" }); return; }
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.status(200).json(manifest(q.k, isOwner(q.k)));
    return;
  }

  // Service worker за пуш напомняния на часовника (обхват /api/)
  if (req.method === "GET" && q.view === "clocksw") {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8"); res.setHeader("Service-Worker-Allowed", "/api/"); res.setHeader("Cache-Control", "no-cache");
    res.status(200).send(`self.addEventListener("install",function(){self.skipWaiting()});self.addEventListener("activate",function(e){e.waitUntil(self.clients.claim())});
self.addEventListener("push",function(e){var d={};try{d=e.data.json()}catch(x){}e.waitUntil(self.registration.showNotification(d.title||"MOTAMO",{body:d.body||"",tag:d.tag||"clock",renotify:true,icon:"https://motamo.bg/icons/icon-192.png",data:{url:d.url||"/api/"}}))});
self.addEventListener("notificationclick",function(e){e.notification.close();var u=(e.notification.data&&e.notification.data.url)||"/api/";e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(function(l){for(var i=0;i<l.length;i++){if("focus" in l[i]){if(l[i].navigate)l[i].navigate(u);return l[i].focus()}}return self.clients.openWindow(u)}))});`);
    return;
  }
  // Табло и Форма 76 (само собственик): ?view=clockdash&k=<hoursKey> · ?view=form76&k=<hoursKey>&m=YYYY-MM&site=cex|shop
  if (req.method === "GET" && (q.view === "clockdash" || q.view === "form76")) {
    if (!((TC.hoursKey() && q.k === TC.hoursKey()) || isOwner(q.k))) { res.status(403).send("<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:24px'>Няма достъп.</body>"); return; }
    try {
      const CD = require("../lib/clockdash.js");
      if (q.view === "form76" && q.fmt === "xlsx") { const ymx = /^\d{4}-\d{2}$/.test(String(q.m || "")) ? q.m : new Date().toISOString().slice(0, 7); res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition", `attachment; filename="forma76-${ymx}${q.site === "cex" || q.site === "shop" ? "-" + q.site : ""}.xlsx"`); res.status(200).send(await CD.form76Xlsx(q.m, q.site)); return; }
      res.setHeader("Content-Type", "text/html; charset=utf-8"); res.setHeader("Cache-Control", "no-store");
      res.status(200).send(q.view === "clockdash" ? await CD.dashPage(q.k) : await CD.form76Page(q.m, q.site));
    } catch (e) { res.status(502).send("Грешка при четене на часовете."); }
    return;
  }
  // Пуш напомняния за часовете (GitHub Actions на 10 мин): ?cron=clock_remind
  if (req.method === "GET" && q.cron === "clock_remind") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const okc = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!okc) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try { res.status(200).json(await require("../lib/clockremind.js").cronRemind()); }
    catch (e) { res.status(502).json({ ok: false, error: "clock_remind_failed", message: String(e && e.message).slice(0, 160) }); }
    return;
  }

  // ★ Часовник-приложение: лична връзка на служител ?view=clock&u=<id>&t=<токен> (страница, манифест, API)
  if (q.view === "clock" || q.view === "clockmanifest" || q.view === "clockapi") {
    const okLink = TC.clockOk(q.u, q.t);
    if (!okLink) {
      if (req.method === "POST") { res.status(403).json({ ok: false, error: "forbidden" }); return; }
      res.status(403).send("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><body style='font:18px system-ui;padding:24px'>Тази връзка не е активна. Кажи на Ясен.</body>"); return;
    }
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && q.view === "clock") { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.status(200).send(TC.clockPage(q.u, q.t, require("../lib/push.js").vapid().pub)); return; }
    if (req.method === "GET" && q.view === "clockmanifest") { res.setHeader("Content-Type", "application/manifest+json; charset=utf-8"); res.status(200).json(TC.clockManifest(q.u, q.t)); return; }
    if (req.method === "POST" && q.view === "clockapi") {
      let b = req.body; if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
      b = b && typeof b === "object" ? b : {};
      try {
        if (b.op === "state") { res.status(200).json(await TC.appState(Number(q.u), new Date(), b.ym)); return; }
        if (b.op === "act") { res.status(200).json(await TC.appAct(Number(q.u), String(b.kind || ""), new Date(), b.geo)); return; }
        if (b.op === "push") { res.status(200).json(await require("../lib/clockremind.js").appPush(Number(q.u), b.sub)); return; }
        if (b.op === "undo") { res.status(200).json(await TC.appUndo(Number(q.u), Number(b.id))); return; }
        res.status(400).json({ ok: false, error: "op" });
      } catch (e) { res.status(502).json({ ok: false, error: "db", message: String(e && e.message).slice(0, 100) }); }
      return;
    }
    res.status(405).json({ ok: false, error: "method" }); return;
  }
  // Връзките на всички служители (само собственик): ?view=clockteam&k=<hoursKey>
  if (req.method === "GET" && q.view === "clockteam") {
    if (!((TC.hoursKey() && q.k === TC.hoursKey()) || isOwner(q.k))) { res.status(403).send("<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:24px'>Няма достъп.</body>"); return; }
    try { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.setHeader("Cache-Control", "no-store"); res.status(200).send(await TC.clockTeamPage("https://" + (req.headers && req.headers.host || "motamo-api.vercel.app") + "/api/transfer")); }
    catch (e) { res.status(502).send("Грешка."); }
    return;
  }

  // ★ S34 — таблица „Часове за заплата" (само собственик): ?view=hours&k=<hoursKey>&m=YYYY-MM[&fmt=csv]
  if (req.method === "GET" && q.view === "hours") {
    if (!((TC.hoursKey() && q.k === TC.hoursKey()) || isOwner(q.k))) { res.status(403).send("<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:24px'>Няма достъп.</body>"); return; }
    try {
      if (q.fmt === "xlsx") { const ymx = /^\d{4}-\d{2}$/.test(String(q.m || "")) ? q.m : new Date().toISOString().slice(0, 7); res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition", `attachment; filename="chasove-${ymx}.xlsx"`); res.status(200).send(await TC.hoursXlsx(q.m)); return; }
      if (q.fmt === "csv") { res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename="chasove-${String(q.m || "").replace(/[^0-9-]/g, "") || "mesec"}.csv"`); res.status(200).send(await TC.hoursCsv(q.m)); return; }
      res.setHeader("Content-Type", "text/html; charset=utf-8"); res.status(200).send(await TC.hoursPage(q.k, q.m));
    } catch (e) { res.status(502).send("Грешка при четене на часовете."); }
    return;
  }

  // ★ S37 — калкулатор за заплата (само собственик): ?view=salary&k=<salaryKey>
  // ★ S37 — автоматично записване на калкулатора за заплати (load/save в Supabase; заключено с ключа на страницата)
  if (q.view === "salary" && q.op) {
    const salRo = !!(SAL.salaryRoKey() && q.k === SAL.salaryRoKey());   // ключ №2 (счетоводителката): същите права като собственика
    const salFull = !!((SAL.salaryKey() && q.k === SAL.salaryKey()) || isOwner(q.k) || salRo);
    const salSch = !!(SAL.salarySchKey() && q.k === SAL.salarySchKey());   // ключ №3: само присъствена форма, без пари
    if (!(salFull || (salSch && q.op === "load"))) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    res.setHeader("Cache-Control", "no-store");
    try {
      if (q.op === "load" && req.method === "GET") {
        const r = await SAL.dbLoad();
        if (salSch && r && r.ok && r.data) {
          const out = {};
          Object.keys(r.data).forEach(k => {
            const pl = (r.data[k] && r.data[k].payload) || {}, v = pl.v;
            if (k === "motamo-salary-team" && Array.isArray(v)) out[k] = { ...r.data[k], payload: { _t: pl._t, v: v.map(p => [p[0], 0, p[2], "gross", p[4], 0]) } };
            else if (/^motamo-salary-[0-9]{4}-[0-9]{2}$/.test(k) && v && typeof v === "object") out[k] = { ...r.data[k], payload: { _t: pl._t, v: { ov: v.ov || {}, p: {}, s: v.s || {} } } };
          });
          res.status(200).json({ ...r, data: out }); return;
        }
        res.status(200).json(r); return;
      }
      if (q.op === "save" && req.method === "POST") {
        let b = req.body; if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
        res.status(200).json(await SAL.dbSave(b && b.key, b && b.payload)); return;
      }
      // часове от Telegram бота за месеца: { people:[{name, days:{"2026-10-05": часове}}] }
      if (q.op === "hours" && req.method === "GET") {
        const ym = /^[0-9]{4}-[0-9]{2}$/.test(q.ym || "") ? q.ym : null;
        if (!ym) { res.status(400).json({ ok: false, error: "ym" }); return; }
        const md = await require("../lib/timeclock.js").monthData(ym, new Date());
        const by = {};
        (md.sess || []).forEach(x => { if (!(x.min > 0)) return; const u = by[x.user_id] || (by[x.user_id] = { name: x.name, days: {} }); u.days[x.date] = (u.days[x.date] || 0) + x.min / 60; });
        res.status(200).json({ ok: true, people: Object.values(by) }); return;
      }
      // оборот без ДДС на точката за месеца (Barsy) — за „труд към оборот“
      if (q.op === "turnover" && req.method === "GET") {
        const ym = /^[0-9]{4}-[0-9]{2}$/.test(q.ym || "") ? q.ym : null;
        if (!ym) { res.status(400).json({ ok: false, error: "ym" }); return; }
        const [yy, mm] = ym.split("-").map(Number), last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
        const d = await require("./shop-dash.js").shopDashData(`${ym}-01`, `${ym}-${String(last).padStart(2, "0")}`, 0, process.env.BARSY_USER, process.env.BARSY_PASS);
        res.status(200).json({ ok: !!(d && d.total_neto > 0), neto: d && d.total_neto || 0 }); return;
      }
      res.status(405).json({ ok: false, error: "method" });
    } catch (e) { res.status(200).json({ ok: false, error: "exception", message: String(e && e.message).slice(0, 100) }); }
    return;
  }
  if (req.method === "GET" && q.view === "salary") {
    const salRo = !!(SAL.salaryRoKey() && q.k === SAL.salaryRoKey());
    const salSch = !!(SAL.salarySchKey() && q.k === SAL.salarySchKey());
    if (!((SAL.salaryKey() && q.k === SAL.salaryKey()) || isOwner(q.k) || salRo || salSch)) { res.status(403).send("<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:24px'>Няма достъп.</body>"); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8"); res.setHeader("Cache-Control", "no-store");
    res.status(200).send(SAL.salaryPage(false, salSch));
    return;
  }

  // 02.11 — напомняне към точката в 19:00 (София): да пуснат заявка към цеха и да запишат брака. GitHub Actions (два часа в UTC, сървърът праща само в 19 ч).
  if (req.method === "GET" && q.cron === "brak_remind") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try {
      const TG = require("../lib/telegram.js"), today = TG.sofiaDate();
      const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Sofia", hour: "2-digit", hour12: false }).format(new Date()));
      if (hour !== 19 && q.force !== "1") { res.status(200).json({ ok: true, sent: false, hour }); return; }
      const text = "🧹 <b>19:00</b> — пуснете си заявката към цеха за утре и запишете брака (колко заготовки са останали).";
      const markup = TG.pointKey() ? { inline_keyboard: [[{ text: "📝 Отвори формата", url: "https://motamo-api.vercel.app/api/transfer?view=shop&k=" + TG.pointKey() }]] } : null;
      let people = [];
      if (q.target === "owner") people = [{ user_id: TG.OWNER_CHAT_ID }];
      else { const rr = await fetch(`${TG.SB_URL}/rest/v1/cex_tg_users?select=user_id,name&role=eq.tochka`, { headers: TG.sbH }); people = rr.ok ? await rr.json() : []; }
      for (const p of people) await TG.tgSend(text, String(p.user_id), today, markup);
      res.status(200).json({ ok: true, sent: true, to: people.length });
    } catch (e) { res.status(502).json({ ok: false, error: "remind_failed", message: String(e && e.message).slice(0, 120) }); }
    return;
  }

  // ★ S37 — напомняния за присъствената форма/ведомостта (GitHub Actions, веднъж дневно): 25-о и последния ден на месеца
  if (req.method === "GET" && q.cron === "salary_remind") {
    const auth = String(req.headers && (req.headers.authorization || "") || "");
    const ok = (process.env.CRON_SECRET && auth === "Bearer " + process.env.CRON_SECRET)
      || (!process.env.CRON_SECRET && /vercel-cron/i.test(String(req.headers && req.headers["user-agent"] || "")));
    if (!ok) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
    try {
      const TG = require("../lib/telegram.js"), today = TG.sofiaDate(), dd = Number(today.slice(8, 10));
      const last = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
      const force = q.force === "1";
      let text = null;
      if (dd === 25 || force) text = "📝 <b>Присъствена форма</b> — време е да я попълниш за този месец (около 25-о). Отвори калкулатора за заплати.";
      else if (dd === last) text = "🧾 <b>Край на месеца</b> — провери присъствената форма и свали ведомостта (PDF/Excel) за счетоводителката, после затвори месеца.";
      if (!text) { res.status(200).json({ ok: true, sent: false }); return; }
      const key = SAL.salaryKey(), markup = key ? { inline_keyboard: [[{ text: "Отвори калкулатора", url: "https://motamo-api.vercel.app/api/transfer?view=salary&k=" + key }]] } : null;
      const r = await TG.tgSend(text, TG.OWNER_CHAT_ID, today, markup);
      res.status(200).json({ ok: !!(r && r.ok), sent: true });
    } catch (e) { res.status(502).json({ ok: false, error: "remind_failed", message: String(e && e.message).slice(0, 120) }); }
    return;
  }

  const VIEWS = ["shop", "cex", "stock", "hub", "order", "home", "push", "produce", "qc"];
  if (req.method === "GET" && (VIEWS.includes(q.view) || (!q.view && q.k))) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const homeKey = (q.view === "home" || q.view === "push" || q.view === "produce") && ((TG.skladKey() && q.k === TG.skladKey()) || isStaff(q.k) || isOwner(q.k));
    const okTok = homeKey || viewTokens.some(t => q.k === t) || (q.view === "stock" && ((process.env.PEEK_TOKEN && q.k === process.env.PEEK_TOKEN) || isStaff(q.k)))
      || (q.view === "cex" && TG.skladKey() && q.k === TG.skladKey()) || (q.view === "shop" && TG.pointKey() && q.k === TG.pointKey())
      || (q.view === "order" && ((TG.skladKey() && q.k === TG.skladKey()) || isStaff(q.k)))
      || (q.view === "qc" && ((TG.skladKey() && q.k === TG.skladKey()) || isStaff(q.k)));
    if (!okTok) {
      res.status(403).send("<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:24px'>Няма достъп — липсва или грешен ключ (?k=).</body>");
      return;
    }
    // Цех екраните искат ключа на собственика. С ключа от телефона в точката се
    // отваря само заявката — там не бива да се пуска производство или да се
    // гледа себестойност.
    if ((q.view === "cex" || q.view === "stock" || q.view === "order") && !isOwner(q.k)
      && !(q.view === "stock" && ((process.env.PEEK_TOKEN && q.k === process.env.PEEK_TOKEN) || isStaff(q.k)))
      && !(q.view === "cex" && TG.skladKey() && q.k === TG.skladKey())
      && !(q.view === "order" && ((TG.skladKey() && q.k === TG.skladKey()) || isStaff(q.k)))) {
      res.status(403).send("<!doctype html><meta charset=utf-8><body style='font:16px system-ui;padding:24px'>Този екран е само за цеха.</body>");
      return;
    }
    const view = q.view || "hub";
    res.status(200).send(
      view === "shop" ? shopPage(q.k)
      : view === "stock" ? stockPage(q.k, isStaff(q.k))
      : view === "cex" ? cexPage(q.k)
      : view === "order" ? orderPage(q.k)
      : view === "home" ? homePage(q.k)
      : view === "push" ? pushPage(q.k)
      : view === "produce" ? produceSkladPage(q.k)
      : view === "qc" ? QC.page(q.k)
      : hubPage(q.k));
    return;
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  if (!body || typeof body !== "object") body = {};
  const token = body.token != null ? body.token : q.token;
  // Четящите/диагностичните действия приемат и PEEK_TOKEN (read-only прозорецът за
  // разработка); всичко, което пише, иска пълния токен.
  const readOnly = ["list", "list_requests", "inspect", "stock_report", "dlv_lines", "suggest_request", "brak_today", "direct_list"].includes(body.action);
  const allowed = readOnly ? viewTokens.concat([process.env.PEEK_TOKEN].filter(Boolean)) : viewTokens;
  const staff = ["stock_report", "tg_supply"].includes(body.action) && isStaff(token);
  const skladOk = TG.skladKey() && token === TG.skladKey() && ["list", "list_requests", "process_request", "cancel_request", "produce_zag", "tg_supply", "stock_report", "push_to_shop", "list_zag", "qc_save"].includes(body.action);
  const pointOk = TG.pointKey() && token === TG.pointKey() && ["list", "create_request", "list_requests", "suggest_request", "brak_save", "direct_list"].includes(body.action);
  if (!staff && !skladOk && !pointOk && !allowed.some(t => token === t)) { res.status(403).json({ ok: false, error: "forbidden" }); return; }
  // ★ S33 — запис на Контрола на качеството (цех): само добавя редове в `qc_log`, не пипа Barsy.
  if (body.action === "qc_save") {
    try { const r = await QC.save(body); res.status(r.ok ? 200 : 400).json(r); }
    catch (e) { res.status(502).json({ ok: false, error: "qc_failed", message: String(e && e.message).slice(0, 200) }); }
    return;
  }
  // ★ S37 — само четене: редовете и статусите на една D- поръчка (и „сух“ резултат от бутона за предаване на куриера, без запис)
  if (body.action === "dlv_lines") {
    const H = require("../lib/handoff.js"), ref = String(body.ref || "").toUpperCase();
    if (!/^D-[A-Z0-9]{4,8}$/.test(ref)) { res.status(400).json({ ok: false, error: "bad_ref" }); return; }
    try {
      const acc = await H.findAccount(ref);
      if (!acc) { res.status(200).json({ ok: true, found: false }); return; }
      const rows = await H.readLines(Number(acc.account_id));
      const dry = await H.handoff(ref, { dry: true });
      res.status(200).json({ ok: true, found: true, account_id: acc.account_id, fields: rows[0] ? Object.keys(rows[0]) : [], rows: rows.slice(0, 6), dry });
    } catch (e) { res.status(200).json({ ok: false, error: String(e && e.message).slice(0, 120) }); }
    return;
  }
  // ★ S37 — праща САМО на собственика съобщение с бутона „Предадена на куриера“ за дадена D- поръчка (за ръчна проба)
  if (body.action === "dlv_btn") {
    const ref = String(body.ref || "").toUpperCase();
    if (!/^D-[A-Z0-9]{4,8}$/.test(ref)) { res.status(400).json({ ok: false, error: "bad_ref" }); return; }
    const r = await TG.tgSend(`🛵 <b>Проба — поръчка ${TG.escHtml(ref)}</b>
Натисни, за да я отбележиш „Предадена на куриера“ (и в Barsy).`, TG.OWNER_CHAT_ID, undefined,
      { inline_keyboard: [[{ text: "🛵 Предадена на куриера", callback_data: "hd:" + ref }]] });
    res.status(200).json({ ok: !!(r && r.ok) }); return;
  }
  // ★ S37 — РЕАЛНО предаване на куриера от ръчен тест (пълен ключ, не PEEK): същата проверка като бутона в групата
  if (body.action === "dlv_handoff") {
    const ref = String(body.ref || "").toUpperCase();
    if (!/^D-[A-Z0-9]{4,8}$/.test(ref)) { res.status(400).json({ ok: false, error: "bad_ref" }); return; }
    try { res.status(200).json(await require("../lib/handoff.js").handoff(ref)); }
    catch (e) { res.status(200).json({ ok: false, error: String(e && e.message).slice(0, 120) }); }
    return;
  }
  if (!process.env.BARSY_CEX_USER || !process.env.BARSY_USER) { res.status(500).json({ ok: false, error: "not_configured" }); return; }

  try {
    // ── СКРИЙ/ПОКАЖИ АРТИКУЛ В ОНЛАЙН МЕНЮТО ────────────────────────────────
    // Сайтът чете менюто направо от публичния Barsy, затова `is_public: 0` го
    // маха от motamo.bg, а на касата си остава. Артикулът се ЧЕТЕ цял (54 полета)
    // и се връща непокътнат с едно сменено поле — `Articles_save` иска пълния
    // запис и частичен би изтрил цена, снимка или описание.
    // DRY по подразбиране: пише само при `dry:false`.
    if (body.action === "set_public") {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
      if (!ids.length) { res.status(400).json({ ok: false, error: "no_ids" }); return; }
      const want = body.visible === true ? 1 : 0;
      const field = body.field === "is_for_sale" ? "is_for_sale" : "is_public";
      const write = body.dry === false;
      const readOne = async (id) => {
        const r = await shopRoot({ articles_edit: { id, action_type: "values", active_struct_id: "eStructForm_1", params: { bid: BID, id } } });
        return (r.data && r.data.articles_edit) || null;
      };
      const out = [];
      for (const id of ids) {
        const a = await readOne(id);
        if (!a || a.article_id == null) { out.push({ id, ok: false, error: "не се прочете" }); continue; }
        const was = Number(a[field]);
        if (was === want) { out.push({ id, name: a.article_name, ok: true, skipped: "вече е такъв" }); continue; }
        if (!write) { out.push({ id, name: a.article_name, ok: true, dry: true, from: was, to: want }); continue; }
        // Себестойността се смята от рецептата — върнеш ли я, Barsy отказва целия
        // запис с „Не може да се редактира ръчно себестойност, когато артикула има
        // рецепта". Махаме я и оставяме Barsy да си я изчисли.
        const values = { ...a, [field]: want };
        delete values.avg_delivery_price;
        delete values.delivery_price;
        const sv = await shopRoot({ Articles_save: { id, action_type: "save", values } });
        const after = await readOne(id);
        const now = after ? Number(after[field]) : null;
        out.push({
          id, name: a.article_name, ok: now === want, from: was, to: now,
          error: now === want ? undefined : String(sv.raw || "").slice(0, 200)
        });
      }
      res.status(200).json({ ok: out.every(x => x.ok), dry: !write, field, want, items: out });
      return;
    }

    // ── СМЯНА НА ПУБЛИЧНО ОПИСАНИЕ (текстът за сайта и Glovo) ───────────────
    // Същият безопасен начин като set_public: артикулът се чете цял, сменя се само
    // полето за публичното описание и се записва; после се чете пак за проверка.
    // body.items = [{ id, description }] (HTML). DRY по подразбиране.
    if (body.action === "set_description") {
      const items = (Array.isArray(body.items) ? body.items : []).filter(x => x && Number(x.id) && typeof x.description === "string");
      if (!items.length) { res.status(400).json({ ok: false, error: "no_items" }); return; }
      const write = body.dry === false;
      const readOne = async (id) => {
        const r = await shopRoot({ articles_edit: { id, action_type: "values", active_struct_id: "eStructForm_1", params: { bid: BID, id } } });
        return (r.data && r.data.articles_edit) || null;
      };
      const out = [];
      for (const it of items) {
        const id = Number(it.id);
        const a = await readOne(id);
        if (!a || a.article_id == null) { out.push({ id, ok: false, error: "не се прочете" }); continue; }
        const field = "description_public_ml";
        if (!a[field] || typeof a[field] !== "object") { out.push({ id, ok: false, error: "няма поле " + field }); continue; }
        const cur = a[field].bg_BG == null ? "" : String(a[field].bg_BG);
        if (cur === it.description) { out.push({ id, name: a.article_name, ok: true, skipped: "вече е такова" }); continue; }
        if (!write) { out.push({ id, name: a.article_name, ok: true, dry: true, field, current: cur }); continue; }
        const values = { ...a, [field]: { ...a[field], bg_BG: it.description } };
        delete values.avg_delivery_price;
        delete values.delivery_price;
        const sv = await shopRoot({ Articles_save: { id, action_type: "save", values } });
        const after = await readOne(id);
        const now = after && after[field] ? String(after[field].bg_BG == null ? "" : after[field].bg_BG) : null;
        out.push({ id, name: a.article_name, ok: now === it.description, error: now === it.description ? undefined : String(sv.raw || "").slice(0, 200) });
      }
      res.status(200).json({ ok: out.every(x => x.ok), dry: !write, items: out });
      return;
    }

    // ── СМЯНА НА ИМЕ (вътрешно + публично) — същият безопасен начин като set_description.
    // body.items = [{ id, name }]. DRY по подразбиране.
    if (body.action === "set_name") {
      const items = (Array.isArray(body.items) ? body.items : []).filter(x => x && Number(x.id) && typeof x.name === "string" && x.name.trim());
      if (!items.length) { res.status(400).json({ ok: false, error: "no_items" }); return; }
      const write = body.dry === false;
      const readOne = async (id) => {
        const r = await shopRoot({ articles_edit: { id, action_type: "values", active_struct_id: "eStructForm_1", params: { bid: BID, id } } });
        return (r.data && r.data.articles_edit) || null;
      };
      const keys = ["article_name", "article_name_public", "article_name_ml", "article_name_public_ml"];
      const getv = (v) => (v && typeof v === "object") ? (v.bg_BG == null ? "" : String(v.bg_BG)) : (v == null ? "" : String(v));
      const out = [];
      for (const it of items) {
        const id = Number(it.id);
        const nm = it.name.trim();
        const a = await readOne(id);
        if (!a || a.article_id == null) { out.push({ id, ok: false, error: "не се прочете" }); continue; }
        const present = keys.filter(k => a[k] != null);
        const current = {}; present.forEach(k => { current[k] = getv(a[k]); });
        if (present.every(k => current[k] === nm)) { out.push({ id, ok: true, skipped: "вече е такова", current }); continue; }
        if (!write) { out.push({ id, ok: true, dry: true, current }); continue; }
        const values = { ...a };
        present.forEach(k => { values[k] = (a[k] && typeof a[k] === "object") ? { ...a[k], bg_BG: nm } : nm; });
        delete values.avg_delivery_price;
        delete values.delivery_price;
        const sv = await shopRoot({ Articles_save: { id, action_type: "save", values } });
        const after = await readOne(id);
        const now = {}; present.forEach(k => { now[k] = after ? getv(after[k]) : null; });
        const good = present.every(k => now[k] === nm);
        out.push({ id, ok: good, now, error: good ? undefined : String(sv.raw || "").slice(0, 200) });
      }
      res.status(200).json({ ok: out.every(x => x.ok), dry: !write, items: out });
      return;
    }

    // ── НОВ АРТИКУЛ В BARSY НА ТОЧКАТА (консуматив/суровина) ────────────────
    // Клонира формата на съществуващ артикул (template_id; по подразбиране 113 КУПА ПОКЕ), сменя името
    // и записва като нов. DRY по подразбиране: пише само при `dry:false`. Само пълен токен.
    if (body.action === "create_article") {
      const name = String(body.name || "").trim();
      const tpl = Number(body.template_id) || 113;
      if (name.length < 2 || name.length > 80) { res.status(400).json({ ok: false, error: "bad_name" }); return; }
      const write = body.dry === false;
      const r = await shopRoot({ articles_edit: { id: tpl, action_type: "values", active_struct_id: "eStructForm_1", params: { bid: BID, id: tpl } } });
      const a = (r.data && r.data.articles_edit) || null;
      if (!a || a.article_id == null) { res.status(200).json({ ok: false, error: "template_unreadable" }); return; }
      const values = { ...a, article_name: name };
      for (const k of ["article_id", "id", "avg_delivery_price", "delivery_price", "barcode", "article_code", "article_barcode", "last_update", "image", "photo"]) delete values[k];
      // консуматив: не се продава и не се вижда в онлайн менюто (шаблонът може да е продаван артикул)
      for (const k of ["pictures", "picture", "slug", "code", "ref_num", "article_aliases", "description_ml", "description_public_ml", "article_name_public_ml", "ref_id", "export_id"]) delete values[k];
      values.is_public = 0; values.is_for_sale = 0; values.is_for_client_order = 0; values.actual_price = 0;
      if (body.measure_id != null) values.measure_id = Number(body.measure_id);
      if (!write) { res.status(200).json({ ok: true, dry: true, template: a.article_name, name, keys: Object.keys(values), sample: { measure_id: values.measure_id, article_type_id: values.article_type_id, is_public: values.is_public, is_for_sale: values.is_for_sale, parent_id: values.parent_id } }); return; }
      const sv = await shopRoot({ Articles_save: { id: null, action_type: "save", values } });
      const lst = await shopRoot({ Articles_getlistobject: { filters: { article_name: name } } });
      const found = ((lst.data && lst.data.Articles_getlistobject && lst.data.Articles_getlistobject.list) || (lst.data && lst.data.list) || []).filter(x => x.article_name === name).map(x => x.article_id);
      res.status(200).json({ ok: found.length > 0, ids: found, raw: found.length ? undefined : String(sv.raw || JSON.stringify(sv.data || "")).slice(0, 300) });
      return;
    }

    // ── складовото табло (чете живо от Barsy при всяко отваряне) ──
    // ★ S25 — складът произвежда заготовка, която не стига за заявката (само заготовки).
    if (body.action === "produce_zag") {
      const cid = Number(body.cex_id), amt = Number(body.amount);
      if (!(ZAG.includes(cid) || PRODUCE_ZAG.includes(cid))) { res.status(200).json({ ok: false, error: "това не е заготовка — не се произвежда тук (зареди доставка)" }); return; }
      if (!(amt > 0 && amt <= 500)) { res.status(200).json({ ok: false, error: "невалидно количество" }); return; }
      // ★ S43 (10.11) — защита от грешно голямо количество (18–30 кг чеснова майонеза изписваха ~50 кг майонеза в повече).
      // Над „обичайния максимум“ (≈ 2× препоръчителната наличност от CEX_SHEET) се иска потвърждение; с confirm:true минава.
      const CONFIRM_ABOVE = { 68: 10, 131: 6, 65: 1, 59: 12, 66: 14, 67: 30 };
      if (CONFIRM_ABOVE[cid] && amt > CONFIRM_ABOVE[cid] && body.confirm !== true) {
        res.status(200).json({ ok: false, needs_confirm: true, flag: "confirm", error: "Много е: " + amt + " (обичайно до " + CONFIRM_ABOVE[cid] + "). Сигурни ли сте?" });
        return;
      }
      // ★ S43 — защита от ДВОЙНО натискане (лош интернет: първата заявка е минала, но екранът не е получил отговор).
      // Същият артикул + същото количество в последните 10 мин → пита, преди да запише второ производство.
      if (body.confirm_dup !== true) {
        try {
          const tdy = sofiaToday();
          const pr = await cexCall("Storeproductions_getlist", { filters: { date: [tdy, tdy] }, extra_properties: ["all", "details"], order_by: "store_production_id desc", length: 300, limit: 300 });
          let L = (pr && pr.data && (pr.data.list || pr.data)) || [];
          if (!Array.isArray(L)) L = Object.values(L);
          const nowS = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Sofia" })).getTime();
          const hit = L.find(x => {
            if (String(x.anulate_flag) === "1") return false;
            const det = x.details || [];
            if (det.length !== 1 || Number(det[0].article_id) !== cid) return false;
            if (Math.abs((Number(det[0].amount_prod != null ? det[0].amount_prod : det[0].amount) || 0) - amt) > 0.0005) return false;
            const t = new Date(String(x.doc_date || "").replace(" ", "T")).getTime();
            return t && nowS - t >= -60000 && nowS - t <= 10 * 60000;
          });
          if (hit) {
            const mins = Math.max(0, Math.round((nowS - new Date(String(hit.doc_date).replace(" ", "T")).getTime()) / 60000));
            res.status(200).json({ ok: false, needs_confirm: true, flag: "confirm_dup", error: "Същото производство (" + amt + ") вече е записано преди " + mins + " мин (№" + (hit.store_production_id || hit.id) + "). Да не е двойно натискане?" });
            return;
          }
        } catch (e) { /* проверката е допълнителна — при грешка не блокираме */ }
      }
      const host = (req.headers && req.headers.host) || "motamo-api.vercel.app";
      const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : null;
      if (date) {
        // ★ S26 — производство с ПАРТИДА = датата на производство + СРОК = дата + SHELF_LIFE.
        const days = SHELF_LIFE[cid];
        const lot = "L." + date.split("-").reverse().join(".");
        const lotExp = days ? new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10) : null;
        const desc = "Производство (склад) " + date + (days ? " · срок " + days + " дни" : "");
        let p = await produceZag(cid, amt, host, lot, lotExp, desc);
        // Заготовки на „служебни партиди" (lot_type_id 1) отказват ръчна партида → правим без
        // партида. Резервният вариант се пуска САМО при тази конкретна грешка (не при друга).
        if (!(p && p.ok) && /не е настроено/i.test(String((p && (p.error || p.message)) || ""))) {
          p = await produceZag(cid, amt, host, "", null, desc);
          if (p && p.ok) p.no_lot = true;
        }
        res.status(200).json(p && p.ok ? { ok: true, store_production_id: p.store_production_id, lot, lot_exp: lotExp, no_lot: !!p.no_lot } : { ok: false, error: String((p && (p.error || p.message)) || "грешка") });
        return;
      }
      const p = await produceZag(cid, amt, host);
      res.status(200).json(p && p.ok ? { ok: true, store_production_id: p.store_production_id } : { ok: false, error: String((p && (p.error || p.message)) || "грешка") });
      return;
    }

    // ── списък на заготовките за екрана „Производство" (име, наличност в цеха, срок) ──
    if (body.action === "list_zag") {
      let sm = {}, names = {};
      try {
        const cr = await cexCall("Articles_getlistobject", { filters: { depot_id: CEX_DEPOT_FROM }, extra_properties: ["store_amount"] });
        for (const a of artList(cr)) { const id = Number(a.article_id); sm[id] = Number(a.store_amount); names[id] = a.article_name; }
      } catch (e) {}
      const items = PRODUCE_ZAG.map(id => ({ cex_id: id, name: names[id] || ("#" + id), cex_stock: Number.isFinite(sm[id]) ? Math.round(sm[id] * 1000) / 1000 : null, days: SHELF_LIFE[id] || null }));
      res.status(200).json({ ok: true, today: sofiaToday(), items });
      return;
    }
    // ★ S25 — заявка за зареждане (какво да се купи) от склада → личния чат на собственика.
    if (body.action === "tg_supply") {
      const t = String(body.text || "").slice(0, 3500).trim();
      if (!t) { res.status(200).json({ ok: false, error: "празно" }); return; }
      // запис в историята на поръчките (за таблото на собственика): доставчикът е в първия ред „Поръчка към <име> (…)"
      try { const mm = /Поръчка към\s+(.+?)\s*(?:\(|:)/.exec(t.split(/\r?\n/)[0] || ""); await TC.rpc("so_add", { p_supplier: mm ? mm[1] : "Заявка за зареждане", p_body: t, p_source: "order_page" }); } catch (e) { /* таблото не е критично */ }
      const r = await TG.tgSend("🧾 <b>Заявка за зареждане от цеха</b>\n\n" + TG.escHtml(t), TG.OWNER_CHAT_ID);
      res.status(200).json(r.ok ? { ok: true } : { ok: false, error: r.error });
      return;
    }
    if (body.action === "stock_report") {
      const rep = await stockReport();
      if (staff || skladOk) {   // персоналът не вижда пари
        const strip = a => (a || []).map(({ val, ...r }) => r);
        res.status(200).json({ ok: true, ...rep, raw: strip(rep.raw), made: strip(rep.made), toPoint: [], rest: [] });
        return;
      }
      res.status(200).json({ ok: true, ...rep });
      return;
    }

    // ── списъкът с 35-те продукта + наличности (за формата на точката) ──
    if (body.action === "list") {
      const [items, ebi] = await Promise.all([buildList(), ebiTray()]);
      // Постоянните (дневния ориз, 8 кг сутрин) СЕ показват — но с бележка, че тук се
      // поръчва/праща ДОПЪЛНИТЕЛНО (напр. точката е свършила ориза преди обяд).
      const standingIds = new Set(STANDING_REQUEST.map(x => x.cex_id));
      res.status(200).json({ ok: true, for_date: sofiaToday(), items: items.map(x => ({ ...x, zag: ZAG.includes(x.cex_id),
        tpl: x.cex_id === 51 && TEMPLATE[51] ? { ...TEMPLATE[51], size: ebi.size } : (TEMPLATE[x.cex_id] || null),
        pack: x.cex_id === 51 && x.pack ? { ...x.pack, size: ebi.size } : x.pack,
        hint: x.cex_id === 51 ? ("тарелка " + Math.round(ebi.size * 1000) + " г · " + ebi.who + (ebi.lot ? " · партида " + ebi.lot : "")) : (standingIds.has(x.cex_id) && STANDING_ENABLED ? "8 кг идват сутрин · тук поръчай ДОПЪЛНИТЕЛНО" : (x.hint || null)) }))
        .sort((a, b) => (b.zag - a.zag) || ((b.tpl ? 1 : 0) - (a.tpl ? 1 : 0))) });
      return;
    }

    // ── 03.11 — „💡 Предложение": колко да поискат за утре = средна дневна нужда от последните 7 пълни дни (продажби × рецепти) − наличното в точката.
    // Само предлага (попълва полетата); нищо не се праща без „Изпрати". Рецептите са в lib/shop-recipes.js (генерирани от Barsy), продажбите — Reports_sales_by_articles.
    if (body.action === "suggest_request") {
      const R = require("../lib/shop-recipes.js").units, DAYS = 7, from = isoMinusDays(DAYS), to = isoMinusDays(1);
      let units = null;
      if (SUGG_CACHE.key === from + to && Date.now() - SUGG_CACHE.at < 10 * 60 * 1000) units = SUGG_CACHE.units;
      const [items, ebi, rep] = await Promise.all([
        buildList(), ebiTray().catch(() => null),
        units ? Promise.resolve(null) : (async () => {
          const by = {};
          for (let pg = 1; pg <= 6; pg++) {
            const r = await shopCall("Reports_sales_by_articles", { active_struct_id: "eStructList_1", action_type: "values", page_num: pg, filters: { ref_date: [from, to] } });
            const rows = (r && r.ok && r.data && Array.isArray(r.data.rows)) ? r.data.rows : null;
            if (!rows) throw new Error("справката за продажби не се прочете");
            for (const x of rows) by[String(x.article_id)] = (by[String(x.article_id)] || 0) + (Number(x.cnt) || 0);
            if (rows.length < 50) break;
          }
          return by;
        })().catch(e => ({ __err: String(e && e.message || e) }))
      ]);
      if (rep && rep.__err) { res.status(200).json({ ok: false, error: rep.__err }); return; }
      if (rep) { units = rep; SUGG_CACHE = { key: from + to, at: Date.now(), units }; }
      const perDay = {};   // точково id → средно на ден
      for (const [aid, cnt] of Object.entries(units)) {
        const rc = R[aid]; if (!rc) continue;
        for (const [sid, q] of Object.entries(rc.leaves)) perDay[sid] = (perDay[sid] || 0) + cnt * q / DAYS;
      }
      const suggestions = [];
      for (const it of items) {
        if (it.missing || !it.shop_id) continue;
        const pd = perDay[String(it.shop_id)] || 0, stock = Math.max(it.shop_stock, 0), need = pd - stock;
        if (!(pd > 0) || need <= 0) continue;
        const tpl = it.cex_id === 51 && TEMPLATE[51] && ebi ? { ...TEMPLATE[51], size: ebi.size } : (TEMPLATE[it.cex_id] || null);
        const pack = it.cex_id === 51 && it.pack && ebi ? { ...it.pack, size: ebi.size } : it.pack;
        let input, qty;
        if (tpl) {
          if (need < 0.3 * tpl.size) continue;                                   // наличното почти стига
          const c = tpl.choices.find(x => x * tpl.size >= need - 1e-9) || tpl.choices[tpl.choices.length - 1];
          input = c; qty = Math.round(c * tpl.size * 1000) / 1000;
        } else if (pack) {
          const n = Math.ceil(need / pack.size - 1e-9); input = n; qty = Math.round(n * pack.size * 1000) / 1000;
        } else if (it.unit === "бр") { input = Math.ceil(need - 1e-9); qty = input; }
        else { input = Math.ceil(need * 10 - 1e-9) / 10; qty = input; }
        if (!(input > 0)) continue;
        suggestions.push({ cex_id: it.cex_id, name: it.name, input, qty, unit: it.unit, per_day: Math.round(pd * 100) / 100, stock: Math.round(stock * 100) / 100 });
      }
      res.status(200).json({ ok: true, from, to, days: DAYS, for_date: sofiaToday(), count: suggestions.length, suggestions });
      return;
    }

    // ── ДИАГНОСТИКА (само четене): зарежда формата на записващ метод, за да се
    // видят полетата, които Barsy очаква. `what`: "move" = прехвърляне в цеха
    // (Основен→Точка), "load" = зареждане в точката. Нищо не се записва.
    if (body.action === "inspect") {
      const what = body.what || "move";
      const call = what === "load" ? shopRoot : cexRoot;
      const payload = body.payload || (what === "load"
        ? { Storeloads_edit: { params: { bid: BID } } }
        : { Storemoves_edit: { params: { bid: BID } } });
      const r = await call(payload);
      const inner = r.data && (r.data.Storemoves_edit || r.data.Storeloads_edit || r.data);
      const actions = [];
      (function w(n) {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) return n.forEach(w);
        if (n.type === "action" && n.target) actions.push({ title: n.title || null, target: n.target });
        for (const k in n) w(n[k]);
      })(inner);
      res.status(200).json({
        ok: r.ok, what, status: r.status,
        values: inner ? formValues(inner) : null,
        actions: actions.slice(0, 20),
        raw: String(r.raw || "").slice(0, Number(body.raw_chars) || 1500)
      });
      return;
    }

    // ── 05.11 — само четене: седмичният списък за зареждане на точката (съставки без цеха), същият като понеделнишкото съобщение
    if (body.action === "direct_list") {
      try { const out = await require("../lib/direct-list.js").build(shopCall, new Date()); res.status(200).json({ ok: true, rows: out.rows }); }
      catch (e) { res.status(502).json({ ok: false, error: "direct_list_failed", message: String(e && e.message).slice(0, 120) }); }
      return;
    }

    // ── 03.11 — само четене: записаният брак на точката за деня (за облачното вечерно нулиране; brak_log е затворена за anon) ──
    if (body.action === "brak_today") {
      const TG = require("../lib/telegram.js");
      const day = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || "")) ? body.date : TG.sofiaDate();
      try {
        const r = await fetch(`${SB_URL}/rest/v1/brak_log?select=items,none,barsy_doc,barsy_error,created_at&for_date=eq.${day}&order=id.asc`, { headers: sbHeaders() });
        if (!r.ok) { res.status(502).json({ ok: false, error: "brak_read_" + r.status }); return; }
        res.status(200).json({ ok: true, date: day, rows: await r.json() });
      } catch (e) { res.status(502).json({ ok: false, error: "brak_read_failed" }); }
      return;
    }

    // ── 02.11 — край на деня: брак на пресните заготовки в точката (запис в Barsy на точката + отчет в Supabase brak_log) ──
    if (body.action === "brak_save") {
      const TG = require("../lib/telegram.js"), today = TG.sofiaDate();
      const rows = (Array.isArray(body.items) ? body.items : [])
        .map(x => ({ cex_id: Number(x && x.cex_id), name: String((x && x.name) || "").slice(0, 80), qty: Math.round(Number(x && x.qty) * 1000) / 1000 }))
        .filter(x => MAP[x.cex_id] && x.qty > 0).slice(0, 60);
      // ★ 10.12 — 465 г беше въведено като 465 кг (изписване №22): толкова голямо число не се записва.
      const huge = rows.find(x => x.qty >= 100);
      if (huge) { res.status(400).json({ ok: false, error: "Прекалено голямо количество за „" + huge.name + "“: " + huge.qty + ". Килограмите се пишат така: 465 г = 0,465." }); return; }
      let docId = null, err = null;
      if (rows.length) {
        try {
          const r = await shopRoot({ Storeouts_save: { id: null, action_type: "save_and_close",
            values: { depot_id: String(SHOP_DEPOT), type_id: "-1", doc_date: null, description: "Брак — край на деня (" + today + ")" },
            rows: rows.map(x => ({ row_id: "", article_id: MAP[x.cex_id], article_name: x.name, amount: x.qty, notes: "" })) } });
          const v = r && r.data && r.data.Storeouts_save;
          if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) docId = String(v); else err = String((r && r.raw) || JSON.stringify(r && r.data) || "няма отговор").slice(0, 200);
        } catch (e) { err = String(e && e.message || e).slice(0, 200); }
      }
      let logged = false;
      try {
        const lr = await fetch(`${SB_URL}/rest/v1/brak_log`, { method: "POST", headers: { ...sbHeaders(), Prefer: "return=minimal" },
          body: JSON.stringify({ for_date: today, items: rows.map(x => ({ cex_id: x.cex_id, shop_id: MAP[x.cex_id], name: x.name, qty: x.qty })), none: !rows.length, barsy_doc: docId, barsy_error: err }) });
        logged = lr.ok;
      } catch (e) { /* лог не успя — отговорът по-долу го казва */ }
      const lines = rows.map(x => `• ${TG.escHtml(x.name)} — ${String(x.qty).replace(".", ",")}`).join("\n");
      await TG.tgSend(`🧹 <b>Брак · точка · ${today.split("-").reverse().slice(0, 2).join(".")}</b>\n` + (rows.length ? lines + "\n" + (docId ? `✅ Barsy: изписване №${docId}` : `⚠️ Barsy НЕ записа: ${TG.escHtml(err || "?")}`) : "Няма брак днес."), TG.OWNER_CHAT_ID).catch(() => {});
      res.status(200).json({ ok: logged || !!docId, logged, barsy_doc: docId, barsy_error: err });
      return;
    }

    // ── точката праща заявка ──
    if (body.action === "create_request") {
      // ★ 19.11 — тревога към собственика, ако заявката на точката се провали или е бавна (>8 с, преди да е изтекла).
      const t0 = Date.now(); let out;
      try { out = await createRequest(Array.isArray(body.items) ? body.items : [], body.note || null, "", false, body.test === true); }
      catch (e) { out = { ok: false, error: "грешка: " + String(e && e.message).slice(0, 160) }; }
      const took = Date.now() - t0;
      if (!body.test && (!out.ok || took > 8000)) {
        try { await require("../lib/errlog.js").logError("transfer.create_request", out.ok ? "бавно " + took + " мс" : String(out.error || "?"), { took_ms: took, items: Array.isArray(body.items) ? body.items.length : 0 }); } catch (e) {}
        try { await TG.tgSend(`⚠️ <b>Заявка от точката</b> — ${out.ok ? "мина, но бавно (" + Math.round(took / 1000) + " с)" : "НЕ мина: " + TG.escHtml(String(out.error || "?").slice(0, 200))}`); } catch (e) {}
      }
      res.status(200).json(out);
      return;
    }

    // ── складът праща стока към точката ВЕДНАГА (create + process в едно) ──
    // Създава заявка (тихо) и я изпълнява като реална (двата документа). Същият
    // проверен път като дневния ориз: createRequest → process_request(dry:false).
    if (body.action === "push_to_shop") {
      const items = (Array.isArray(body.items) ? body.items : [])
        .map(x => ({ cex_id: Number(x && x.cex_id), qty: Number(x && x.qty) }))
        .filter(x => MAP[x.cex_id] && x.qty > 0);
      if (!items.length) { res.status(400).json({ ok: false, error: "празна заявка — нищо за изпращане" }); return; }
      const host = (req.headers && req.headers.host) || "motamo-api.vercel.app";
      // Произведи липсващите ЗАГОТОВКИ (напр. доп. ориз), ако цехът е на минус/недостиг —
      // после прехвърли. Същият механизъм като дневния ориз (produceZag). Суровини не се
      // произвеждат (не са в ZAG) → тогава се праща само наличното.
      const produced = [];
      try {
        const list0 = await buildList();
        const have0 = {}; for (const x of list0) have0[x.cex_id] = Number(x.cex_stock) || 0;
        for (const it of items) {
          if (!ZAG.includes(it.cex_id)) continue;
          const miss = Math.round((it.qty - (have0[it.cex_id] || 0)) * 1000) / 1000;
          if (miss > 0) { const p = await produceZag(it.cex_id, miss, host); if (p && p.ok) produced.push({ cex_id: it.cex_id, amount: miss }); }
        }
      } catch (e) {}
      const cr = await createRequest(items, body.note || "изпратено от склада", "", true);
      if (!cr.ok) { res.status(200).json(cr); return; }
      const out = await new Promise((resolve) => {
        const r2 = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { resolve(o); }, send(b) { resolve(b && typeof b === "object" ? b : { ok: false, error: String(b).slice(0, 200) }); } };
        Promise.resolve(module.exports({ method: "POST", query: {}, headers: { host }, body: { token, action: "process_request", id: cr.id, dry: false, send: body.send || null } }, r2))
          .catch(e => resolve({ ok: false, error: String(e && e.message) }));
      });
      res.status(200).json(Object.assign({ request_id: cr.id, produced }, out));
      return;
    }

    // ── историята: последните N дни, групирана по дата (за двата екрана) ──
    if (body.action === "list_requests") {
      const days = Math.min(Math.max(Number(body.days) || 14, 1), 90);
      const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
      const rows = await sbSelect(`for_date=gte.${from}&order=created_at.desc&limit=500`);
      // ★ S24 — чакащите заявки показват ТЕКУЩАТА наличност в цеха, не снимката от момента на
      // заявката (иначе произведените след това заготовки излизат „на минус" и „Изпращам" е 0).
      if (rows.some(r => r.status === "pending")) {
        try {
          const cr = await cexCall("Articles_getlistobject", { filters: { depot_id: CEX_DEPOT_FROM }, extra_properties: ["store_amount"] });
          const now = {}; for (const a of artList(cr)) now[Number(a.article_id)] = Number(a.store_amount);
          for (const r of rows) if (r.status === "pending") for (const it of (r.items || [])) { const q = now[Number(it.cex_id)]; if (Number.isFinite(q)) it.cex_stock = Math.round(q * 1000) / 1000; }
        } catch (e) {}
      }
      // по дата, най-новата отгоре — лентата с дати се строи от това
      const byDate = {};
      for (const r of rows) (byDate[r.for_date] = byDate[r.for_date] || []).push(r);
      const dates = Object.keys(byDate).sort().reverse().map(d => ({
        date: d, count: byDate[d].length,
        pending: byDate[d].filter(x => x.status === "pending").length
      }));
      res.status(200).json({ ok: true, today: sofiaToday(), days, dates, requests: rows });
      return;
    }

    if (body.action === "cancel_request") {
      const id = String(body.id || ""); if (!id) { res.status(400).json({ ok: false, error: "no_id" }); return; }
      const c = await sbClaim(id, "pending", { status: "cancelled" });
      res.status(200).json({ ok: c.ok, error: c.ok ? undefined : "заявката вече не е чакаща" });
      return;
    }

    // ── цехът изпълнява: 2 документа ──
    // ⚠ ЗАСЕГА DRY: взема заявката атомично (pending→processing) — така двойно
    // натискане НЕ прави втори комплект документи — проверява наличността в цеха,
    // сглобява редовете за двата документа и ВРЪЩА статуса обратно на pending.
    // НИЩО не се пише в Barsy, докато не се избере документният модел
    // (вътрешен трансфер vs продажба на вътрешен клиент).
    // 18.11 — праща наново съобщението „Заредено в точката" за вече изпълнена заявка (силен ключ).
    if (body.action === "notify_request") {
      const rows = await sbSelect("id=eq." + encodeURIComponent(String(body.id || "")) + "&limit=1").catch(() => []);
      const r0 = rows && rows[0];
      if (!r0 || r0.status !== "done") { res.status(200).json({ ok: false, error: "няма изпълнена заявка с това id" }); return; }
      const text = await notifyLoaded(r0.items, r0.cex_doc_id, r0.shop_doc_id, false);
      res.status(200).json({ ok: true, sent: true, text }); return;
    }
    if (body.action === "process_request") {
      const id = String(body.id || ""); if (!id) { res.status(400).json({ ok: false, error: "no_id" }); return; }
      const write = body.dry === false;
      const claim = await sbClaim(id, "pending", { status: write ? "processing" : "pending" });
      if (!claim.ok) { res.status(200).json({ ok: false, error: "заявката вече се изпълнява или е изпълнена (двойно натискане)" }); return; }
      const reqRow = claim.row || {};
      const items = (Array.isArray(reqRow.items) ? reqRow.items : []).filter(it => MAP[it.cex_id] && Number(it.qty) > 0);
      if (!items.length) {
        await sbPatch(id, { status: "failed", error: "празна заявка" });
        res.status(200).json({ ok: false, error: "празна заявка" }); return;
      }

      // пресни данни: наличност + себестойност (цех) и партидите по артикул
      const [cr, lots] = await Promise.all([
        cexCall("Articles_getlistobject", { filters: { depot_id: CEX_DEPOT_FROM }, extra_properties: ["store_amount", "avg_delivery_price"] }),
        lotsByArticle(items.map(it => it.cex_id))
      ]);
      const cexA = {}; for (const a of artList(cr)) cexA[Number(a.article_id)] = a;
      const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

      // Цехът може да КОРИГИРА количествата преди да издаде документите
      // (`send` = {cex_id: количество}). Липсващ ключ = изпраща се исканото;
      // 0 = редът се пропуска. Никога повече от наличното в цеха.
      const override = (body.send && typeof body.send === "object") ? body.send : null;

      // редовете на двата документа
      const moveRows = [], loadRows = [], short = [], sentBy = {};
      for (const it of items) {
        const a = cexA[it.cex_id] || {};
        const have = num(a.store_amount);
        let want = Number(it.qty);
        if (override && Object.prototype.hasOwnProperty.call(override, String(it.cex_id))) {
          const v = Number(override[String(it.cex_id)]);
          if (Number.isFinite(v) && v >= 0) want = v;
        }
        const qty = round3(Math.min(want, Math.max(0, have))); // не даваме повече, отколкото има
        sentBy[it.cex_id] = qty;
        if (qty < Number(it.qty)) short.push(`${it.name}: искат ${it.qty}, тръгват ${qty}`);
        if (qty <= 0) continue;
        const alloc = allocate(qty, lots[it.cex_id]);
        if (alloc.short > 0) short.push(`${it.name}: ${alloc.short} ${it.unit || ""} без партида в склада`);
        for (const r of alloc.rows) {
          // Редът е точно какъвто го праща самият Barsy UI (снето от Network):
          // article_id е ЧИСЛО, без current_price/ref_num/lot_type_id.
          moveRows.push({
            row_id: "", article_id: it.cex_id, article_name: it.name,
            amount: r.amount, notes: "", lot_value: r.lot_value
          });
        }
        const cost = num(a.avg_delivery_price);
        void it.shop_id; // мапингът е водещ: MAP[cex_id], не запазеното в заявката
        // ★ Партидите в точката НЕ могат да се включат като истинско следене:
        // всичките 186 артикула там са „Без партида", а включи ли се, Barsy ще
        // иска избор на партида при ВСЯКА продажба и касата засяда. Затова
        // партидите от цеха се записват в „Бележки" на реда — БАБХ ги вижда в
        // документа, а истинското следене си остава в цеха (прехвърлянето носи
        // партида на всеки ред).
        const lotNote = alloc.rows
          .filter(r => r.lot_value)
          .map(r => r.lot_value + " (" + r.amount + " " + (it.unit || "") + ")" + (r.lot_exp ? ", годно до " + String(r.lot_exp).slice(0, 10) : ""))
          .join(" · ");
        loadRows.push({
          store_load_row_id: "", article_id: String(MAP[it.cex_id]),
          original_article_name: it.name, amount: String(qty),
          current_price: String(cost), delivery_price: String(cost),
          delivery_total: String(Math.round(cost * qty * 100) / 100),
          delivery_tax_id: "100", actual_tax_id: "100", tax: "0", tax_sum: "0",
          discount: "0", lot_value: "", lot_exp_date: null, lot_detail_id: "",
          notes: lotNote ? "Партида: " + lotNote : "", amount_unit: "1", is_group_art: 0
        });
      }

      if (!moveRows.length) {
        await sbPatch(id, { status: "pending", error: "няма нито един ред с наличност в цеха" });
        res.status(200).json({ ok: false, error: "няма нито един ред с наличност в цеха: " + short.join(" · ") }); return;
      }

      const today = sofiaToday();
      // Точният формат, снет от Network на самия Barsy UI (24.09): складовете са
      // `depot_id_left` / `depot_id_right` (НЕ from_/to_depot_id — с тях Barsy
      // отговаря „Не е подаден склад от който да се тегли"), а `doc_date` е null
      // (Barsy слага текущия момент).
      // ★ `action_type` = КЛЮЧЪТ на бутона в `global_actions`, не суфиксът след
      // „@". Проверено на живо: „Запиши" → `save` оставя ЧЕРНОВА (наличността не
      // мърда), „Запиши и изпрати" → `save_and_send` праща документа към другия
      // склад, но той чака ПРИЕМАНЕ (статус 2, стоката още не е там).
      // За нас е „Запиши и премести" = `save_and_close` — директното местене
      // (складът позволява: `allow_direct_move:1`).
      const movePayload = { Storemoves_save: {
        id: null, action_type: "save_and_close",
        values: {
          user_name: null, doc_date: null,
          description: "Прехвърляне към точка Каравелов (заявка " + id.slice(0, 8) + ")",
          deal_id: null, deal_title: "",
          depot_id_left: String(CEX_DEPOT_FROM), depot_id_right: String(CEX_DEPOT_TO)
        }, rows: moveRows } };
      // Същата логика в точката: „Запиши и вкарай в склада" = `save_and_close`.
      const loadPayload = { Storeloads_save: {
        id: null, action_type: "save_and_close",
        values: {
          // Типът е „Друго" (3), не „Фактура" (1): прехвърлянето е ВЪТРЕШНО, в
          // една фирма, и фактура би твърдяла продажба. В списъка на Barsy няма
          // „Приемно-предавателен протокол", затова типът е „Друго", а името на
          // документа се носи от `doc_num` и от бележките.
          store_load_id: null, operation_type: "1", depot_id: String(SHOP_DEPOT), doc_type_id: "3",
          doc_date: today + " 00:00:00", doc_num: null,
          supplier_id: String(SHOP_SUPPLIER_ID), has_tax: 0, price_mode: 0, fill_delivery_price: 0,
          currency_id: "1", currency_rate: "1", store_load_cat_id: "1", discount: "0",
          total_costs: 0, description: "Прехвърляне от цеха (заявка " + id.slice(0, 8) + ")"
        }, rows: loadRows } };

      if (write) {
        // ── 1) ЦЕХ: прехвърляне Основен → Точка (документът за БАБХ) ──
        const mv = await cexRoot(movePayload);
        const mvSave = mv.data && mv.data.Storemoves_save;
        let mvId = (mvSave && (mvSave.id || mvSave.store_move_id)) || null;
        // Отговорът на Barsy не винаги носи id → вземаме най-новия документ.
        // Четем и СТАТУСА: 0 = чернова, 2 = изпратено (чака приемане, стоката
        // още не е преместена), 1 = приключено. Само 1 е истински успех — иначе
        // инструментът щеше да рапортува „готово" на документ, който нищо не е
        // преместил (точно това се случи на първия опит).
        let mvStatus = null;
        try {
          const lst = await cexCall("Storemoves_getlist", { filters: {} });
          const rows = Array.isArray(lst.data) ? lst.data : [];
          const last = rows.map(x => Number(x.store_move_id)).filter(Boolean).sort((a, b) => b - a)[0];
          if (last && !mvId) mvId = last;
          if (mvId) {
            const g = await cexCall("Storemoves_get", { id: mvId, store_move_id: mvId });
            mvStatus = g.data && g.data.status;
          }
        } catch (e) {}
        if (mv.ok && Number(mvStatus) !== 1) {
          const what = Number(mvStatus) === 2 ? "остана ИЗПРАТЕНО (чака приемане в склад Точка)" : "остана ЧЕРНОВА";
          await sbPatch(id, { status: "failed", cex_doc_id: mvId ? String(mvId) : null, error: "цех прехвърляне №" + mvId + " " + what + " — стоката НЕ е преместена" });
          res.status(200).json({ ok: false, step: "cex", cex_doc_id: mvId, error: "Цех прехвърляне №" + mvId + " " + what + ". Стоката НЕ е преместена и точката НЕ е заредена." });
          return;
        }
        if (!mv.ok || (mv.data && mv.data.error)) {
          await sbPatch(id, { status: "failed", error: "цех прехвърляне падна: " + String(mv.raw || "").slice(0, 300) });
          res.status(200).json({ ok: false, step: "cex", error: String(mv.raw || "").slice(0, 400) }); return;
        }
        // Връзката между двата документа — БАБХ тръгва оттук към прехвърлянето,
        // където всеки ред носи партидата си.
        if (mvId) {
          loadPayload.Storeloads_save.values.doc_num = "ППП-" + mvId;
          loadPayload.Storeloads_save.values.description =
            "Приемно-предавателен протокол №ППП-" + mvId
            + " · вътрешно прехвърляне цех → точка Каравелов (една фирма, не е продажба)"
            + " · цех прехвърляне №" + mvId + " · заявка " + id.slice(0, 8);
        }
        // ── 2) ТОЧКА: зареждане от „Мотамо - цех" ──
        // Цех документът вече е издаден; при провал тук заявката остава „partial"
        // и НЕ се трие автоматично — за БАБХ следата е по-важна от чистотата.
        const ld = await shopRoot(loadPayload);
        const ldSave = ld.data && ld.data.Storeloads_save;
        let ldId = (ldSave && (ldSave.id || ldSave.store_load_id)) || null;
        let ldStatus = null;
        try {
          const lst = await shopCall("Storeloads_getlist", { length: 5, order_by: "store_load_id desc", extra_properties: ["all"] });
          const rows = Array.isArray(lst.data) ? lst.data : [];
          const last = rows.sort((a, b) => Number(b.store_load_id) - Number(a.store_load_id))[0];
          if (last) { if (!ldId) ldId = last.store_load_id; if (Number(last.store_load_id) === Number(ldId)) ldStatus = last.status; }
        } catch (e) {}
        if (ld.ok && Number(ldStatus) !== 1) {
          await sbPatch(id, { status: "partial", cex_doc_id: mvId ? String(mvId) : null, shop_doc_id: ldId ? String(ldId) : null, processed_at: new Date().toISOString(), error: "точка зареждане №" + ldId + " остана ЧЕРНОВА — наличността в точката НЕ е вдигната" });
          res.status(200).json({ ok: false, step: "shop", cex_doc_id: mvId, shop_doc_id: ldId, error: "Цехът е преместен (№" + mvId + "), но зареждане №" + ldId + " в точката остана ЧЕРНОВА — наличността там НЕ е вдигната." });
          return;
        }
        if (!ld.ok || (ld.data && ld.data.error)) {
          await sbPatch(id, { status: "partial", cex_doc_id: mvId ? String(mvId) : "?", processed_at: new Date().toISOString(), error: "цехът е изписан, точката НЕ е заредена: " + String(ld.raw || "").slice(0, 300) });
          res.status(200).json({ ok: false, step: "shop", cex_doc_id: mvId, error: "Цехът е изписан (прехвърляне " + (mvId || "?") + "), но зареждането в точката падна: " + String(ld.raw || "").slice(0, 300) }); return;
        }
        // Записваме КОЛКО реално е тръгнало на всеки ред (точката вижда
        // „поиска 10, дойде 6") и отваряме НОВА заявка с остатъка, за да не се
        // забрави — решение на собственика.
        const itemsSent = items.map(it => ({ ...it, sent: sentBy[it.cex_id] != null ? sentBy[it.cex_id] : 0 }));
        const rest = itemsSent
          .map(it => ({ ...it, qty: round3(Number(it.qty) - Number(it.sent)) }))
          .filter(it => it.qty > 0.0005)
          .map(it => { const o = { ...it }; delete o.sent; return o; });
        let restId = null;
        if (rest.length) {
          const ins = await sbInsert({ for_date: today, status: "pending", items: rest, parent_id: id, note: "остатък от предишна заявка" });
          restId = ins.row && ins.row.id;
          // ★ S25 — остатъкът е нова заявка → складът получава съобщение (собственикът, 29.09).
          try {
            const fq = x => String(Math.round(Number(x) * 1000) / 1000).replace(".", ",");
            const ls = rest.map(it => `• ${TG.escHtml(it.name)} — <b>${fq(it.qty)} ${TG.escHtml(it.unit || "")}</b>`);
            await TG.sendToRole("sklad", "↪️ <b>Остатък от заявката на точката</b> (не стигна при изпращането)\n\n" + ls.join("\n"), TG.plusDays(TG.sofiaDate(), 1),
              { inline_keyboard: [[{ text: "📦 Отвори и изпълни", url: `https://motamo-api.vercel.app/api/transfer?view=cex&k=${TG.skladKey()}` }]] });
          } catch (e) {}
        }
        await sbPatch(id, { status: "done", items: itemsSent, cex_doc_id: mvId ? String(mvId) : null, shop_doc_id: ldId ? String(ldId) : null, processed_at: new Date().toISOString(), error: null });
        try {
          const fq = x => String(Math.round(Number(x) * 1000) / 1000).replace(".", ",");
          const ls = itemsSent.filter(it => Number(it.sent) > 0 || Number(it.qty) > 0).map(it => `• ${TG.escHtml(it.name)} — <b>${fq(it.sent)} ${TG.escHtml(it.unit || "")}</b>` + (Number(it.sent) < Number(it.qty) ? ` <i>(поискахте ${fq(it.qty)})</i>` : ""));
          await TG.sendToRole("tochka", "✅ <b>Цехът изпрати</b>\n\n" + ls.join("\n") + (rest.length ? "\n\nОстатъкът е в нова заявка." : ""), TG.plusDays(TG.sofiaDate(), 1));
        } catch (e) {}
        try { await notifyLoaded(itemsSent, mvId, ldId, rest.length > 0); } catch (e) {}
        res.status(200).json({
          ok: true, dry: false, id, cex_doc_id: mvId, shop_doc_id: ldId, short, rest_id: restId, rest_count: rest.length,
          message: "✓ Готово: цех прехвърляне " + (mvId || "") + " (" + moveRows.length + " реда) → точка зареждане " + (ldId || "") + " (" + loadRows.length + " реда)."
            + (short.length ? " ⚠ " + short.join(" · ") : "")
            + (rest.length ? " Остатъкът (" + rest.length + " продукта) е в нова заявка." : "")
        });
        return;
      }

      res.status(200).json({
        ok: true, dry: true, id, move_rows: moveRows.length, load_rows: loadRows.length, short,
        message: "ПРЕГЛЕД: цех прехвърляне " + moveRows.length + " реда, точка зареждане " + loadRows.length + " реда."
          + (short.length ? " \u26a0 НЕДОСТИГ в цеха: " + short.join(" · ") : "")
          + " Натисни пак с Издай документите, за да се запише.",
        payloads: { move: movePayload, load: loadPayload }
      });
      return;
    }

    res.status(400).json({ ok: false, error: "unknown_action" });
  } catch (e) {
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
};
module.exports.stockReport = stockReport;
