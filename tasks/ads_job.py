# Агент „Реклама“ в облака: дневен преглед на Meta кампанията „Празнично суши“ + поръчки от реклама от сайта.
# Поръчките идват от Supabase (order_attribution). Разходът от Meta иска GitHub secret META_TOKEN (ads_read към акаунт 1536704666764521);
# без него пращам само поръчките и казвам, че Meta още не е свързан.   python ads_job.py [--dry]
import datetime as dt, json, os, sys, urllib.error, urllib.parse, urllib.request
from lib import env, sb, sofia_now, notify, heartbeat
from llm import ask

DRY = "--dry" in sys.argv
CAMPAIGN = "120254939512530729"   # „Празнично суши · 14-18 и 21-23.12“ (преди: „Делници“ 120254238856630729)
G = "https://graph.facebook.com/v21.0/"
START, END, BUDGET = dt.date(2026, 12, 14), dt.date(2026, 12, 23), 80.0
NAME = "Празнично суши"


def graph(path, **q):
    q["access_token"] = env("META_TOKEN")
    return json.load(urllib.request.urlopen(G + path + "?" + urllib.parse.urlencode(q), timeout=60))


def act(lst, name):
    for a in lst or []:
        if a.get("action_type") == name:
            return float(a.get("value") or 0)
    return 0.0


def meta(preset):
    d = graph(CAMPAIGN + "/insights", fields="spend,impressions,reach,frequency,inline_link_clicks,cpc,actions,action_values", date_preset=preset)
    r = (d.get("data") or [{}])[0]
    return {"spend": float(r.get("spend") or 0), "impr": int(r.get("impressions") or 0), "clicks": int(r.get("inline_link_clicks") or 0),
            "cpc": float(r.get("cpc") or 0), "freq": float(r.get("frequency") or 0), "buys": act(r.get("actions"), "omni_purchase") or act(r.get("actions"), "purchase"),
            "value": act(r.get("action_values"), "omni_purchase") or act(r.get("action_values"), "purchase")}


def orders():
    """Поръчки от сайта (order_attribution). „Facebook/Instagram“ = клик от реклама (fbclid / utm paid) ИЛИ идване от facebook/instagram;
    „с клик от реклама“ = само fbclid / utm paid. Meta брои повече (виждания без клик) — затова сверяваме с тези числа."""
    today = sofia_now().date()
    rows = sb("order_attribution?created_at=gte.%sT00:00:00%%2B02:00&select=created_at,total,utm_medium,utm_source,fbclid,referrer" % START.isoformat()) or []
    def clicked(x): return bool(x.get("fbclid")) or x.get("utm_medium") == "paid"
    def fb(x):
        r = str(x.get("referrer") or "").lower()
        return clicked(x) or "facebook" in r or "instagram" in r or "fb.com" in r or str(x.get("utm_source") or "").lower() in ("facebook", "instagram", "fb", "ig")
    day = lambda d: [x for x in rows if str(x.get("created_at", ""))[:10] == d.isoformat()]  # UTC дата; за дневен преглед е достатъчно
    s = lambda rs: round(sum(float(x.get("total") or 0) for x in rs), 2)
    part = lambda rs: "%d от FB/IG (%s €), от тях %d с клик от реклама" % (len([x for x in rs if fb(x)]), s([x for x in rs if fb(x)]), len([x for x in rs if clicked(x)]))
    return {"line": "Сайт (наши данни): днес %s · вчера %s · от старта %s · всички поръчки от старта: %d" % (
        part(day(today)), part(day(today - dt.timedelta(days=1))), part(rows), len(rows)),
        "fb": len([x for x in rows if fb(x)]), "fb_sum": s([x for x in rows if fb(x)])}


today = sofia_now().date()
y = today - dt.timedelta(days=1)
head = "📣 Реклама „%s“ · данни за %s" % (NAME, y.strftime("%d.%m"))
_o = orders()
ord_line = _o["line"]
if today < START:
    text = "📣 Реклама „%s“ тръгва %s.\n%s" % (NAME, START.strftime("%d.%m"), ord_line)
elif not env("META_TOKEN"):
    text = head + "\nMeta още не е свързан с облака (липсва META_TOKEN) — разходът не се чете.\n" + ord_line
else:
    try:
        info = graph(CAMPAIGN, fields="name,effective_status,start_time,stop_time")
        d1, tot, dnes = meta("yesterday"), meta("maximum"), meta("today")
        weekend = y.weekday() >= 5
        days_done = sum(1 for i in range((min(y, END) - START).days + 1) if (START + dt.timedelta(days=i)).weekday() < 5)
        days_all = sum(1 for i in range((END - START).days + 1) if (START + dt.timedelta(days=i)).weekday() < 5)
        expect = BUDGET * days_done / days_all
        facts = ("Статус: %s · край %s\nВчера (%s%s): %.2f € · %d показв. · %d клика (CPC %.2f €) · покупки: %g (%.0f €)\n"
                 "Днес до момента: %.2f € · %d показв. · %d клика\nОбщо от старта: %.2f € от %.0f € (очаквано до днес ≈ %.0f €) · показв. %d · покупки %g%s\n%s") % (
            info.get("effective_status"), END.strftime("%d.%m"), y.strftime("%d.%m"), ", уикенд — няма показване" if weekend else "", d1["spend"], d1["impr"], d1["clicks"], d1["cpc"], d1["buys"], d1["value"],
            dnes["spend"], dnes["impr"], dnes["clicks"], tot["spend"], BUDGET, expect, tot["impr"], tot["buys"], (" → цена на покупка %.2f €" % (tot["spend"] / tot["buys"])) if tot["buys"] else "", ord_line
            + ("\nСверка: Meta брои %g покупки, сайтът вижда %d от FB/IG → цена на поръчка по сайта %.2f € (Meta: %s)" % (tot["buys"], _o["fb"], tot["spend"] / _o["fb"], ("%.2f €" % (tot["spend"] / tot["buys"])) if tot["buys"] else "—") if _o["fb"] else ""))
        note = ask("Данни за рекламата (граница за цена на покупка 6 €, CPC над 0,60 € е лошо, честота над 3 = умора, нули в делничен ден при активна кампания = заседнала):\n" + facts +
                   "\nНапиши 3 кратки реда „Какво значи“: тълкуване (харчи ли се по план), сравнение, и ЕДНО действие за днес (или „нищо“). Прост български, без markdown, нищо не измисляй; предположенията ги означи.",
                   system="Ти си агент „Реклама“ на MOTAMO. Само четеш и предлагаш; нищо не променяш.", max_tokens=2500)
        text = head + "\n" + facts + (("\n\nКакво значи\n" + note) if note else "")
    except Exception as e:
        text = head + "\n📣 Реклама: Meta не отговори днес (%s)\n%s" % (type(e).__name__, ord_line)

print(text)
if not DRY:
    notify(text)
    heartbeat("ads")
