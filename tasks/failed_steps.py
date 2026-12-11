# Последна стъпка в tasks.yml: ако някоя задача е гръмнала, казва на собственика (веднъж на ден за задача).
# Стъпките са с continue-on-error, затова без това задачата пада мълчаливо и деплоят остава „зелен“.
# STEPS = ${{ toJSON(steps) }};  --dry = само печата.
import json, os, sys
from lib import sofia_now, notify, state_get, state_put

LABELS = {
    "watch": "наблюдател на поръчките", "turnover": "оборот на точката", "sutrin": "сутрешно съобщение за точката",
    "ceh_stock": "цех · суровини", "sait": "проверка на сайта", "ceh_vecher": "цех · вечерна проверка",
    "ceh_night": "цех · вечерно нулиране", "zayavki_sibies": "заявки СИБИЕС", "zayavki_others": "заявки от формата",
    "finansi": "финанси · седмична сверка", "finansi_srok": "финанси · срок на фактурите",
    "tochka_week": "точка · седмичен преглед", "hours": "часове за месеца", "novini": "новини",
    "ads": "реклама", "stokovi": "репорт сметки и стокови",
}

steps = json.loads(os.environ.get("STEPS") or "{}")
failed = [k for k, v in steps.items() if k in LABELS and v.get("outcome") == "failure"]
today = sofia_now().strftime("%Y-%m-%d")
told = state_get("task-failures")
new = [k for k in failed if told.get(k) != today]
if not new:
    print("паднали:", failed or "няма")
    sys.exit(0)
text = "⚠️ Не мина: %s. Данните от тях ги няма — прати ми това съобщение в Claude." % ", ".join(LABELS[k] for k in new)
print(text)
# отбелязваме „казано“ само ако Telegram е приел съобщението
if "--dry" not in sys.argv and notify(text, "Сайт"):
    state_put("task-failures", dict(told, **{k: today for k in new}))
