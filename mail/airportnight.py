"""A night spent at an airport: a Plan row of a trip doc whose words say so ("sleep at the airport", "night bus to
the airport"), for a night with no bed booked, before a flight that leaves the next morning (or after one that lands
late that night). Claude says where to sleep in that terminal; tripmail writes it in the row (the Stay cell when it
is empty, the tip under your comments) and sends the night to Cairn as a bed of its own, with the tip, for its Today
page."""
import json
import re
from datetime import date, datetime, timedelta

# your words for it: sleeping, a night or a nap near "airport" in one sentence; an airport hotel is a bed, not this
MENTION = re.compile(r"\b(?:sleep\w*|slept|nights?|overnight|nap)\b[^.;\n]{0,40}\bairport\b|"
                     r"\bairport\b[^.;\n]{0,25}\b(?:sleep\w*|night|overnight|nap)\b", re.I)
HOTEL = re.compile(r"\bhotels?\b|\bhostel\b|\bairbnb\b", re.I)
LEAVES_BY, LANDS_FROM, LANDS_BY = "12:00", "20:00", "06:00"  # a morning flight; a landing late at night or before dawn
TYPE = "Night at the airport"
STAY_PREFIX, TIP_PREFIX = "Night at ", "Sleeping at the airport: "


def mentions(text):
    """Whether text speaks of spending the night at an airport."""
    return any(not HOTEL.search(m.group(0)) for m in MENTION.finditer(text or ""))


def nights_of(days):
    """The nights of a row's dates (start, end): each from start to the night before end; a row of one day is that
    night."""
    start, end = days
    return [start + timedelta(days=i) for i in range(max(1, (end - start).days))]


def booked(state, night):
    """Whether a bed is booked for the night (a stay in state["stays"], not cancelled)."""
    n = night.isoformat()
    return any(s.get("what") == "stay" and not s.get("cancelled") and s.get("start", "") <= n < s.get("end", "")
               for s in state.get("stays", {}).values())


def flight_for(state, airports, night):
    """(flight row, "dep" or "arr") of the flight that makes the night one at an airport: one leaving the next
    morning (first), else one landing late that night or before dawn; None when there is none."""
    rows = [r for r in state.get("seen", {}).values() if r.get("dep") in airports and r.get("arr") in airports]
    after, n = (night + timedelta(days=1)).isoformat(), night.isoformat()
    leaving = sorted((r for r in rows if r["dep_local"][:10] == after and r["dep_local"][11:16] < LEAVES_BY),
                     key=lambda r: r["dep_local"])
    if leaving:
        return leaving[0], "dep"
    landing = sorted((r for r in rows if (r["arr_local"][:10] == n and r["arr_local"][11:16] >= LANDS_FROM)
                      or (r["arr_local"][:10] == after and r["arr_local"][11:16] < LANDS_BY)), key=lambda r: r["arr_local"])
    return (landing[-1], "arr") if landing else None


def find(plan, state, airports, today):
    """[{night, airport, flight, side, row, note}] for the Plan table's rows that say you sleep at an airport, for each
    of their nights from today on with no bed booked and a flight that tells which airport."""
    import tripdocs
    out, cols = [], plan["cols"]
    for r, row in enumerate(plan["rows"][1:], 1):
        text = lambda name: row[cols[name]]["text"] if name in cols else ""  # noqa: E731
        note = " ".join(t for t in (text("place"), text("stay"), text("comments")) if t)
        days = tripdocs.parse_dates(text("dates"))
        if not days or not mentions(note) or text("stay") and not text("stay").startswith(STAY_PREFIX):
            continue
        for night in nights_of(days):
            found = night >= today and not booked(state, night) and flight_for(state, airports, night)
            if found:
                f, side = found
                out.append({"night": night.isoformat(), "airport": f[side], "flight": f["flight"], "side": side,
                            "time": f["dep_local"] if side == "dep" else f["arr_local"],
                            "other": f["arr"] if side == "dep" else f["dep"], "row": r, "note": note})
    return out


PROMPT = """Two travellers will spend the night of {night} at {name} ({code}) in {city}, {why}. Their note for that day:
"{note}"

Reply with JSON only, no other text:
{{"terminal": "...", "tip": "..."}}

- terminal: the terminal that flight {flight} {uses} at {code}, as the airport names it ("Terminal 1"); "" when the
  airport has one terminal or you are not sure.
- tip: 2 to 4 short sentences on the best place to sleep there that night: where in that terminal (level, hall or
  gate area; landside or airside, and whether one can go airside before check-in for the flight opens), seats
  without armrests or carpet, quiet, light and cold, what is open all night near it (food, toilets, showers), and a
  paid option (a lounge, sleeping pods or a hotel in or joined to the terminal) with its rough price, when there is
  one. At most about 70 words. Leave out what you could not find; no "I", no sources. Plain text, no Markdown.

Look it up on the web first: sleepinginairports.net's guide to this airport and the airport's own site, and recent
travellers' reports. Write only what the pages you read say is so now: no lounge, pod or hotel they do not name, no
hours or prices you did not read. End your reply with the JSON.
"""
TOOLS = ("WebSearch", "WebFetch")  # Claude looks it up: from memory it named a transit hotel the airport does not have


def prompt(item, airports):
    a, o = airports[item["airport"]], airports.get(item["other"])
    at = datetime.fromisoformat(item["time"])
    why = (f"before their flight {item['flight']} to {o.city if o else item['other']} at {at:%H:%M} on {at:%d.%m.%Y}"
           if item["side"] == "dep" else f"after their flight {item['flight']} from {o.city if o else item['other']} lands at {at:%H:%M}")
    return PROMPT.format(night=f"{date.fromisoformat(item['night']):%d.%m.%Y}", name=a.name, code=item["airport"],
                         city=a.city, why=why, note=item["note"], flight=item["flight"],
                         uses="leaves from" if item["side"] == "dep" else "lands at")


def parse(text):
    """{"terminal", "tip"} out of Claude's answer (a code fence or a line around the JSON is fine)."""
    data = json.loads(text[text.index("{"):text.rindex("}") + 1])
    one = lambda s: " ".join(str(s or "").split())  # noqa: E731
    out = {"terminal": one(data.get("terminal")), "tip": one(data.get("tip"))}
    if not out["tip"]:
        raise ValueError("no tip in the answer")
    return out


def stay_text(item, airports):
    """The Stay cell's words: "Night at Hong Kong airport (Terminal 1)"."""
    city = airports[item["airport"]].city if item["airport"] in airports else item["airport"]
    return f"{STAY_PREFIX}{city} airport" + (f" ({item['terminal']})" if item.get("terminal") else "")


def tip_text(item):
    return TIP_PREFIX + item["tip"]


def row_requests(plan, r, stay, tip):
    """Requests that write the stay into the row's Stay cell when it is empty, and the tip under your comments (its
    own paragraph, once); last cell first."""
    import tripdocs
    cols, row, out = plan["cols"], plan["rows"][r], []
    cells = [("comments", tip), ("stay", stay)]
    for col, text in sorted((c for c in cells if c[0] in cols), key=lambda c: -cols[c[0]]):
        cell = row[cols[col]]
        if col == "stay" and not cell["text"]:
            out += tripdocs._write(cell, text)
        elif col == "comments" and not any(p["text"].startswith(TIP_PREFIX) for p in cell.get("paras", [])):
            out += _append(cell, text) if cell["text"] else tripdocs._write(cell, text)
    return out


def _append(cell, text):
    """Insert text as a new paragraph at the end of a cell that has some, not bold."""
    import tripdocs
    i = cell["end"]  # before the cell's last newline
    return [{"insertText": {"location": {"index": i}, "text": "\n" + text}},
            {"updateTextStyle": {"range": {"startIndex": i + 1, "endIndex": i + 1 + tripdocs._len(text)},
                                 "textStyle": {"bold": False, **tripdocs.CELL_FONT}, "fields": "bold,weightedFontFamily"}}]


def cairn_stay(item, airports):
    """The night as a Cairn stay: at the airport (its code places it), with the tip for the Today page."""
    a = airports.get(item["airport"])
    night = date.fromisoformat(item["night"])
    return {"code": f"airport-{item['airport']}-{item['night']}", "what": "stay", "provider": "", "place": item["airport"],
            "country": a.country if a else "", "start": item["night"], "end": (night + timedelta(days=1)).isoformat(),
            "type": TYPE, "price": "", "hotel": (a.name if a else item["airport"]) + (f", {item['terminal']}" if item.get("terminal") else ""),
            "tip": item["tip"]}
