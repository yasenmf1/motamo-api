// lib/orders-group.js — съобщение за нова ДОСТАВКА в Telegram групата „МОТАМО поръчки“ (S37).
// Куриерът взема адреса и телефона оттук, без да се влиза в Barsy. Вика се:
//   • от api/order.js — при ВСЯКА доставка, веднага след създаването на сметката (14.12: независимо от плащането);
//   • от api/pay-return.js — след потвърдено плащане с карта (кратко „✅ платена“);
//   • от lib/dlv-watch.js — резервно: доставка без пратено съобщение.
// Грешка или бавен отговор на Telegram никога не пречат на поръчката.
const TG = require("./telegram.js");

const TIMEOUT_MS = 2500;

function build(o) {
  const E = TG.escHtml;
  const q = encodeURIComponent(o.address || "");
  const hasXY = o.lat != null && o.lon != null && Number.isFinite(Number(o.lat)) && Number.isFinite(Number(o.lon));
  const nav = hasXY
    ? { g: `https://www.google.com/maps/search/?api=1&query=${o.lat},${o.lon}`, w: `https://waze.com/ul?ll=${o.lat},${o.lon}&navigate=yes` }
    : { g: `https://www.google.com/maps/search/?api=1&query=${q}`, w: `https://waze.com/ul?q=${q}&navigate=yes` };
  const pay = o.payText || (o.paid ? "✅ ПЛАТЕНО С КАРТА" : (o.pay === "card" ? "С КАРТА — още НЕ е платено" : "В БРОЙ (на куриера)"));
  const total = Number(o.total);
  const text = `🛵 <b>ДОСТАВКА ${E(o.ref)}</b>${o.accountId ? " · сметка №" + E(o.accountId) : ""}\n`
    + `📍 ${E(o.address)}${o.details ? "\n🚪 " + E(o.details) : ""}\n`
    + `📞 ${E(o.phone)} · ${E(o.name)}\n`
    + `💶 ${Number.isFinite(total) ? total.toFixed(2) + " € · " : ""}${E(pay)}`
    + (o.note ? `\n📝 ${E(String(o.note).slice(0, 300))}` : "");
  // Първи ред: бутон за предаване на куриера (callback `hd:<номер>` — обработва се в webhook-а на бота, api/transfer.js).
  return { text, markup: { inline_keyboard: [
    [{ text: "🛵 Предадена на куриера", callback_data: "hd:" + o.ref }],
    [{ text: "🗺 Google Maps", url: nav.g }, { text: "🚗 Waze", url: nav.w }]
  ] } };
}

// „Пратено ли е вече“ — Supabase cex_tg_sent, kind `dlv_msg_<номер>`.
const msgKind = (ref) => "dlv_msg_" + ref;
async function wasSent(ref) {
  const today = TG.sofiaDate();
  return !!((await TG.sentGet(msgKind(ref), today)) || (await TG.sentGet(msgKind(ref), TG.plusDays(today, -1))));
}

async function send(text, markup, ref) {
  if (!TG.ORDERS_CHAT_ID) return { ok: false, error: "no_group" };
  let r;
  try {
    r = await Promise.race([
      TG.tgSend(text, TG.ORDERS_CHAT_ID, null, markup),
      new Promise(res => setTimeout(() => res({ ok: false, error: "timeout" }), TIMEOUT_MS))
    ]);
  } catch (err) {
    r = { ok: false, error: String(err && err.message).slice(0, 120) };
  }
  if (!r.ok) console.error(JSON.stringify({ event: "orders_group_notify_failed", ref: ref, message: String(r.error).slice(0, 120) }));
  return r;
}

async function notify(o) {
  const m = build(o);
  const r = await send(m.text, m.markup, o.ref);
  if (r.ok) await TG.sentSave(msgKind(o.ref), TG.sofiaDate(), { at: new Date().toISOString() }).catch(() => {});
  return r;
}

// След потвърдено плащане: ако поръчката вече е в групата — само кратко „платена“, иначе цялото съобщение.
async function notifyPaid(o) {
  if (await wasSent(o.ref).catch(() => false)) return send(`✅ <b>${TG.escHtml(o.ref)}</b> е ПЛАТЕНА с карта.`, null, o.ref);
  return notify(o);
}

// От сметка на Barsy (Accounts_get) — за пътя след плащане с карта, където нямаме данните от заявката.
function fromAccount(a, ref, extra) {
  const da = (a && a.delivery_address) || {};
  const street = String(da.address || "").trim(), num = String(da.address_number || "").trim();
  let address = (street + (num && street.indexOf(num) < 0 ? " " + num : "")).trim();
  let details = String(da.address_floor || "").trim() || null;
  // Адресът стои ПЪРВИ в бележката („ДОСТАВКА: <адрес>[ · <вход/етаж>]“) — при поръчка с карта Barsy губи полето
  // „Адрес за доставка“ след плащането (delivery_type става „no“), затова бележката е надеждният източник.
  const lines = String(a.notes || "").split(/\r?\n/);
  const m = /^\s*ДОСТАВКА:\s*(.+)$/i.exec(lines[0] || "");
  let rest = lines;
  if (m) {
    const parts = m[1].split(" · ");
    if (!address) address = parts[0].trim();
    if (!details && parts.length > 1) details = parts.slice(1).join(" · ").trim();
    rest = lines.slice(1);
  }
  return Object.assign({
    ref: ref, accountId: a.account_id, address: address, details: details,
    phone: a.phone || "", name: a.contact_name || "", total: a.total_sum, note: rest.join("\n").trim()
  }, extra || {});
}

// „Предадена на куриера“ — записва се при нас (Supabase cex_tg_sent; for_date е DATE → номерът е в kind), не в Barsy.
const handoffKind = (ref) => "dlv_handoff_" + ref;
async function handoffGet(ref) {
  const today = TG.sofiaDate();
  return (await TG.sentGet(handoffKind(ref), today).catch(() => null)) || (await TG.sentGet(handoffKind(ref), TG.plusDays(today, -1)).catch(() => null));
}
async function handoffSave(ref, who) {
  await TG.sentSave(handoffKind(ref), TG.sofiaDate(), { by: who || "", at: new Date().toISOString() });
}

module.exports = { build, notify, notifyPaid, wasSent, fromAccount, handoffGet, handoffSave };
