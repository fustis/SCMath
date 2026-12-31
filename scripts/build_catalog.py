import json, os, glob, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "stalzone-database")
OUT = os.path.join(ROOT, "data", "catalog.json")

# id -> icon path (relative to DB)
icon_by_id = {}
for p in glob.glob(os.path.join(DB, "ru", "icons", "**", "*.png"), recursive=True):
    icon_by_id[os.path.splitext(os.path.basename(p))[0]] = os.path.relpath(p, DB)

def find_weight(o):
    if isinstance(o, dict):
        n = o.get("name")
        if isinstance(n, dict) and n.get("key") == "core.tooltip.info.weight" and isinstance(o.get("value"), (int, float)):
            return o["value"]
        for v in o.values():
            r = find_weight(v)
            if r is not None:
                return r
    elif isinstance(o, list):
        for v in o:
            r = find_weight(v)
            if r is not None:
                return r
    return None

items = {}
for p in glob.glob(os.path.join(DB, "ru", "items", "**", "*.json"), recursive=True):
    try:
        d = json.load(open(p, encoding="utf-8"))
    except Exception:
        continue
    iid = d.get("id")
    if not iid:
        continue
    name = ((d.get("name") or {}).get("lines") or {}).get("ru")
    if not name:
        continue
    size = d.get("size") or {}
    items[iid] = {
        "id": iid,
        "name": name,
        "category": d.get("category") or "",
        "color": d.get("color") or "",
        "status": (d.get("status") or {}).get("state") or "",
        "weight": find_weight(d),
        "icon": icon_by_id.get(iid),
        "source": "db",
    }

# merge analyzer catalog for items absent from DB
ana = json.load(open("/home/Fusty/Projects/FustyMarketAnalyzer/assets/ru.json", encoding="utf-8"))
local_icons = os.path.expanduser("~/.local/share/FustyMarketAnalyzer/icons")
added = 0
for it in ana:
    iid = it["id"]
    if iid in items:
        continue
    icon = os.path.join(local_icons, "ru-%s.png" % iid)
    icon_rel = None
    if os.path.exists(icon):
        # copy into project icons dir
        dst_dir = os.path.join(ROOT, "data", "extra_icons")
        os.makedirs(dst_dir, exist_ok=True)
        dst = os.path.join(dst_dir, iid + ".png")
        with open(icon, "rb") as fi, open(dst, "wb") as fo:
            fo.write(fi.read())
        icon_rel = os.path.relpath(dst, DB)
    items[iid] = {
        "id": iid,
        "name": it["name"],
        "category": it.get("cat") or "",
        "color": "",
        "status": it.get("state") or "",
        "icon": icon_rel,
        "source": "analyzer",
    }
    added += 1

lst = sorted(items.values(), key=lambda x: x["name"].lower())
os.makedirs(os.path.dirname(OUT), exist_ok=True)
json.dump(lst, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
with_icon = sum(1 for x in lst if x["icon"])
print("total", len(lst), "from_db", len(lst)-added, "from_analyzer", added, "with_icon", with_icon)
