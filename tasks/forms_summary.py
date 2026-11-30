# Обобщение на заявките от формата (линк във Вайбър) — само четене, празно → мълчи.
# python forms_summary.py sibies   → СИБИЕС (obj_key 2:*), пратени 07:00–09:30 днес (София)
# python forms_summary.py others   → всички други, пратени 14:00–23:59 днес (София)
import datetime as dt, json, sys, urllib.request
sys.stdout.reconfigure(encoding="utf8")
import lib
from lib import env, sb, sofia_now

mode = sys.argv[1] if len(sys.argv) > 1 else "others"
API = "https://motamo-api.vercel.app/api/cex-plan"
now = sofia_now()
day = now.date()
if mode == "sibies":
    a, b, title = dt.time(7, 0), dt.time(9, 30), "СИБИЕС 07:00–09:30"
else:
    a, b, title = dt.time(14, 0), dt.time(23, 59, 59), "останалите 14:00–23:59"
off = now - dt.datetime.utcnow().replace(microsecond=0)
def utc(t):
    return (dt.datetime.combine(day, t) - off).strftime("%Y-%m-%dT%H:%M:%S")
lo, hi = utc(a), utc(b)
rows = sb("cex_shop_requests?select=for_date,obj_key,rows,swap_qty,note,sent_at&source=eq.form&sent_at=gte.%s&sent_at=lte.%s&order=sent_at.asc" % (lo, hi)) or []
is_s = lambda k: k.startswith("2:")
rows = [r for r in rows if is_s(r["obj_key"]) == (mode == "sibies")]

def call(payload):
    payload = dict(payload, token=env("CEX_TOOL_TOKEN"))
    r = urllib.request.Request(API, json.dumps(payload).encode(), {"content-type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=60))

dates = sorted({r["for_date"] for r in rows})
names, silent = {}, {}
for d in dates:
    try:
        j = call({"action": "shop_requests", "date": d})
        for x in j.get("requests", []):
            names[(d, x["obj_key"])] = x.get("name") or x["obj_key"]
        silent[d] = [s["name"] for s in j.get("silent", []) if is_s(s["obj_key"]) == (mode == "sibies")]
    except Exception:
        pass

short = lambda n: n.replace("НACHI ", "").replace("Poke ", "P.").replace("CET ", "")
ART = {"140": "ERA", "74": "RAY", "143": "CORE", "81": "KAWA", "75": "ORO", "77": "AMO", "76": "KAI", "132": "P.MAI", "80": "MORI", "133": "P.RIO", "129": "P.ТОКЕ", "145": "соев сос"}
nm = lambda i: ART.get(str(i), str(i))

if not rows:
    print("SKIP" if mode == "sibies" else "SKIP")
    sys.exit(0)
out = ["📥 Заявки от формата · %s · %d пратени" % (title, len(rows))]
for d in dates:
    dd = dt.date.fromisoformat(d)
    dow = ["пн", "вт", "ср", "чт", "пт", "съб", "нд"][dd.weekday()]
    part = [r for r in rows if r["for_date"] == d]
    out.append("")
    out.append("За %s %s.%s:" % (dow, d[8:10], d[5:7]))
    tot = {}
    for r in part:
        lines = []
        for x in r["rows"] or []:
            if x["qty"] > 0:
                lines.append("%s %d" % (nm(x["id"]), x["qty"]))
                tot[x["id"]] = tot.get(x["id"], 0) + x["qty"]
        sw = ", ".join("%s %s" % (nm(k), v) for k, v in (r.get("swap_qty") or {}).items())
        out.append("• %s: %s%s%s" % (names.get((d, r["obj_key"]), r["obj_key"]), ", ".join(lines) or "без поръчка", (" · 🔁 смяна: " + sw) if sw else "", (" · бел.: " + r["note"]) if r.get("note") else ""))
    if tot:
        out.append("Общо: " + ", ".join("%s %d" % (nm(k), v) for k, v in sorted(tot.items(), key=lambda z: -z[1])))
    if silent.get(d):
        out.append("Още без заявка: " + ", ".join(silent[d]))
print("\n".join(out))
