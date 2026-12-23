"""Whether a flight that has been gives a right to fixed compensation, and the to-do to claim it.

After each flight lands, tripmail asks AeroDataBox (through Cairn) once for its actual times; with those and the
schedule as first booked (a schedule change keeps it, with the day its email came), these rules are checked:

- EU 261/2004 (EU, Iceland, Norway, Switzerland): a journey that starts there (any airline), or ends there on an
  airline from there. 3 hours or more late at the final destination of the booking, or a schedule change sent less than
  14 days ahead that moves it too far (departing 1-2 h earlier or arriving 2-4 h later, by notice), gives 250, 400 or
  600 € by distance (600 € halved when less than 4 hours late).
- UK 261: the same for journeys from the UK, or into it on a UK or EU airline, in pounds (220, 350, 520 £).
- Vietnam (Decree 208/2026, Circular 48/2026, in force 1 July 2026): a flight leaving Vietnam that leaves 4 hours or
  more after the schedule fixed at 15:00 Hanoi time the day before: 220,000-440,000 VND inside Vietnam, 28-165 USD
  abroad; claimed within 90 days.
- Canada (APPR): a journey to, from or in Canada 3 hours or more late at its end, for a delay within the airline's
  control: 400, 700 or 1000 CAD (a large airline's amounts), claimed within a year.

Other countries give no fixed sum for a delay (only care, a refund, or proven costs under the Montreal Convention).
Weather, air traffic control, security and strikes not by the airline's staff free the airline; a technical fault does
not, except in Vietnam. Checked December 2026; standard library only."""
import csv
import math
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import plan

EU = {"Austria", "Belgium", "Bulgaria", "Croatia", "Cyprus", "Czech Republic", "Denmark", "Estonia", "Finland", "France",
      "Germany", "Greece", "Hungary", "Ireland", "Italy", "Latvia", "Lithuania", "Luxembourg", "Malta", "Netherlands",
      "Poland", "Portugal", "Romania", "Slovakia", "Slovenia", "Spain", "Sweden", "Iceland", "Norway", "Liechtenstein",
      "Switzerland", "French Guiana", "Guadeloupe", "Martinique", "Reunion", "Mayotte"}
UK = {"United Kingdom"}
# airlines.dat (OpenFlights) gives some codes to airlines long gone; the ones flown that matter here
CARRIERS = {"VJ": "Vietnam", "VN": "Vietnam", "QH": "Vietnam", "VU": "Vietnam", "BL": "Vietnam", "9G": "Vietnam"}
LOOK = timedelta(days=14)    # flights that landed this long ago at most are looked up
RETRY = timedelta(hours=3)   # how long before asking again for a flight whose landing is not known yet
TRIES = 6
INFO = {"EU 261": "https://europa.eu/youreurope/citizens/travel/passenger-rights/air/index_en.htm",
        "UK 261": "https://www.caa.co.uk/passengers/resolving-travel-problems/delays-and-cancellations/delays/",
        "Vietnam's rules": "",  # the airline's own page on Circular 48/2026; VietJet's below
        "Canada's APPR": "https://rppa-appr.ca/eng"}
VIETJET = "https://www.vietjetair.com/en/pages/quy-dinh-chinh-sach-1791346035165/chinh-sach-quyen-loi-cua-hanh-khach-1793068718482"


def load_carriers(path):
    """airlines.dat: IATA code -> the airline's country (active airlines win), with CARRIERS over it."""
    out = {}
    with open(path, encoding="utf-8", newline="") as f:
        rows = [r for r in csv.reader(f) if len(r) > 7 and len(r[3]) == 2]
    for r in sorted(rows, key=lambda r: r[7] == "Y"):
        out[r[3]] = r[6]
    return {**out, **CARRIERS}


def _t(s):
    return datetime.fromisoformat(s) if s else None


def _at(local, airport):
    """A local time at an airport as an aware instant."""
    return local.replace(tzinfo=ZoneInfo(airport.tz))


def km(a, b):
    """Great-circle distance between two airports (with lat and lon), in km."""
    p1, p2, dl = math.radians(a.lat), math.radians(b.lat), math.radians(b.lon - a.lon)
    c = math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)
    return round(6371 * math.acos(max(-1.0, min(1.0, c))))


def _late(m):
    return f"{m // 60} h {m % 60:02d} min" if m >= 60 else f"{m} min"


# --- looking up what happened ---

def due_lookups(flights, actual, airports, now):
    """Ids of flights (state["seen"]) to ask AeroDataBox about now: landed (by the schedule) at least half an hour and at
    most LOOK ago, their landing not known yet, the last try RETRY ago or more, fewer than TRIES tries."""
    out = []
    for k, r in flights.items():
        if r.get("dep") not in airports or r.get("arr") not in airports:
            continue
        landed = _at(_t(r["arr_local"]), airports[r["arr"]])
        a = actual.get(k, {})
        if not (timedelta(minutes=30) <= now - landed <= LOOK) or a.get("final") or a.get("tries", 0) >= TRIES:
            continue
        if a.get("last") and now - datetime.fromisoformat(a["last"]) < RETRY:
            continue
        out.append(k)
    return out


def record(found, before, now):
    """What is kept of one look: found is {status, dep, arr, arr_kind, airline} (local "YYYY-MM-DDTHH:MM", "" when unknown) or
    None. Final once AeroDataBox says the flight arrived, or was cancelled or diverted; after TRIES looks, what is known
    by then is used."""
    a = {**before, "tries": before.get("tries", 0) + 1, "last": now.isoformat(timespec="minutes")}
    if found:
        a.update({k: found.get(k) or a.get(k, "") for k in ("status", "dep", "arr", "arr_kind", "airline")})
        a["final"] = a["status"] in ("Arrived", "Canceled", "Diverted")  # before that, times may be estimates
        if a["final"] and not a.get("found"):
            a["found"] = now.date().isoformat()
    if not a.get("found") and a["tries"] >= TRIES:
        a["found"] = now.date().isoformat()  # what is known by now is all there will be
    return a


# --- the rules ---

def journeys(flights, airports):
    """Lists of flights flown as one journey: the next flight of the same booking leaving the airport the one before
    landed at within 24 hours (a connection: compensation counts at the end of it)."""
    out = []
    for r in sorted(flights, key=lambda r: _at(_t(r["dep_local"]), airports[r["dep"]])):
        last = out[-1][-1] if out else None
        if last and set(last.get("codes") or []) & set(r.get("codes") or []) and r["dep"] == last["arr"]:
            gap = _at(_t(r["dep_local"]), airports[r["dep"]]) - _at(_t(last["arr_local"]), airports[last["arr"]])
            if timedelta(0) <= gap <= timedelta(hours=24):
                out[-1].append(r)
                continue
        out.append([r])
    return out


def _first(r):
    """(departure, arrival) as first booked: before a schedule change, else as now."""
    dep, arr = _t(r["dep_local"]), _t(r["arr_local"])
    if not r.get("was"):
        return dep, arr
    was = _t(r["was"])
    return was, _t(r["was_arr"]) if r.get("was_arr") else arr - (dep - was)


def _notice(r):
    """Days between the email of a schedule change and the departure first booked, or None (no change, or not known)."""
    if not r.get("was") or not r.get("was_at"):
        return None
    return (_first(r)[0].date() - datetime.fromisoformat(r["was_at"]).date()).days


def _arrived(r, a):
    """(actual arrival, how it is known: "gate", "runway" or "estimate") of one flight, or (None, "")."""
    if a.get("arr"):
        return _t(a["arr"]), a.get("arr_kind") or "runway"
    if a.get("dep"):  # left late: lands about as late
        return _t(r["arr_local"]) + (_t(a["dep"]) - _t(r["dep_local"])), "estimate"
    return None, ""


def _eu_amount(dist, inside, late, currency):
    """EU 261 / UK 261 article 7, by distance; the long-haul sum halved when less than 4 hours late."""
    euro, pound = currency == "€", (220, 350, 520, 260)
    a, b, c, half = (250, 400, 600, 300) if euro else pound
    if dist <= 1500:
        return a
    if inside or dist <= 3500:
        return b
    return c if late >= 240 else half


def _covered(j, airports, carriers, zone, airline_zone):
    first, last = j[0], j[-1]
    if airports[first["dep"]].country in zone:
        return True
    return airports[last["arr"]].country in zone and all(carriers.get(r["flight"][:2], "") in airline_zone for r in j)


def europe(j, actual, airports, carriers, law):
    """A claim under EU 261 or UK 261 for this journey, or None."""
    zone, airline_zone, cur = (EU, EU, "€") if law == "EU 261" else (UK, UK | EU, "£")
    if not _covered(j, airports, carriers, zone, airline_zone):
        return None
    first, last = j[0], j[-1]
    dist = km(airports[first["dep"]], airports[last["arr"]])
    inside = airports[first["dep"]].country in zone and airports[last["arr"]].country in zone
    changed = [r for r in j if _notice(r) is not None and _notice(r) < 14]
    got, how = _arrived(last, actual.get(last["id"], {}))
    end, arr0 = got or _t(last["arr_local"]), _first(last)[1]
    why, late, close = [], 0, False
    for r in changed:  # a schedule change sent less than 14 days ahead is a cancellation with another flight offered:
        n, d0 = _notice(r), _first(r)[0]  # owed when that flight leaves or arrives too far from the first booked
        earlier = (d0 - _t(r["dep_local"])).total_seconds() / 60
        later = int((end - arr0).total_seconds() // 60)
        if earlier > (60 if n < 7 else 120) or later > (120 if n < 7 else 240):
            late = max(late, later)
            why.append(f"{r['flight']} was rescheduled {n} day{'s' if n != 1 else ''} before it was due: departing "
                       f"{_t(r['dep_local']):%-d.%-m. %H:%M} instead of {d0:%-d.%-m. %H:%M}"
                       + (f", arriving {_late(later)} after the time first booked" if later > 0 else ""))
    if got:  # late against the schedule as it stands
        sched = _t(last["arr_local"])
        m = int((got - sched).total_seconds() // 60)
        if m >= 180 or (how != "gate" and m >= 165):
            close = m < 180 and not why
            late = max(late, m)
            what = {"gate": "at the gate", "runway": "landed; the doors open a few minutes later, and that counts",
                    "estimate": "estimated from its late departure"}[how]
            why.append(f"arrived in {airports[last['arr']].city} {_late(m)} late ({got:%H:%M} instead of {sched:%H:%M}, {what})")
    if not why:
        return None
    return {"law": law, "amount": f"{_eu_amount(dist, inside, late, cur)} {cur}", "km": dist, "why": why, "close": close,
            "deadline": None, "info": INFO[law]}


def vietnam(r, actual, airports):
    """A claim under Vietnam's rules for one flight leaving Vietnam, or None."""
    if airports[r["dep"]].country != "Vietnam":
        return None
    d0 = _first(r)[0]
    n = _notice(r)  # the schedule as at 15:00 Hanoi time the day before counts: a change sent before then sets it
    base = _t(r["dep_local"]) if n is not None and n >= 2 else d0
    a = actual.get(r["id"], {})
    left = _t(a["dep"]) if a.get("dep") else _t(r["dep_local"])
    m = int((left - base).total_seconds() // 60)
    if m < 240:
        return None
    dist = km(airports[r["dep"]], airports[r["arr"]])
    if airports[r["arr"]].country == "Vietnam":
        amount = "220,000 VND" if dist < 500 else "330,000 VND" if dist < 1000 else "440,000 VND"
    else:
        amount = f"{28 if dist < 1000 else 55 if dist < 2500 else 88 if dist < 5000 else 165} USD"
    return {"law": "Vietnam's rules", "amount": amount, "km": dist, "close": False, "info": VIETJET if r["flight"][:2] == "VJ" else "",
            "why": [f"{r['flight']} left {airports[r['dep']].city} {_late(m)} late ({left:%H:%M} instead of {base:%H:%M}"
                    + (")" if a.get("dep") else ", by its schedule)")],
            "deadline": (base.date() + timedelta(days=90)).isoformat()}


def canada(j, actual, airports):
    first, last = j[0], j[-1]
    if not any("Canada" in (airports[r["dep"]].country, airports[r["arr"]].country) for r in j):
        return None
    got, how = _arrived(last, actual.get(last["id"], {}))
    sched = _t(last["arr_local"])
    m = int((got - sched).total_seconds() // 60) if got else 0
    if m < 180:
        return None
    return {"law": "Canada's APPR", "amount": f"{400 if m < 360 else 700 if m < 540 else 1000} CAD",
            "km": km(airports[first["dep"]], airports[last["arr"]]), "close": False, "info": INFO["Canada's APPR"],
            "why": [f"arrived in {airports[last['arr']].city} {_late(m)} late ({got:%H:%M} instead of {sched:%H:%M})"],
            "deadline": (got.date() + timedelta(days=365)).isoformat()}


EXCUSE = {"EU 261": "The airline owes nothing if the cause was extraordinary: bad weather, air traffic control, security, "
                    "a strike outside the airline. A technical fault or a crew shortage is not one: ask the airline for the cause.",
          "Vietnam's rules": "Not owed for weather, security, the authorities, strikes, the airport or air traffic control, "
                             "or a technical fault after the captain took the plane (also when the plane's flight before was late for these).",
          "Canada's APPR": "Only for a delay within the airline's control, not needed for safety: ask the airline for the cause."}
EXCUSE["UK 261"] = EXCUSE["EU 261"]


def claims(flights, actual, airports, carriers):
    """{claim id: claim} for the flights that have been (dicts from state["seen"] with "id", and "was", "was_arr",
    "was_at" from a schedule change), by journey; each claim with law, amount, km, why, close, deadline, info and its
    flights. A journey under EU 261 is not also checked under UK 261."""
    out = {}
    known = [r for r in flights if r["dep"] in airports and r["arr"] in airports]
    for j in journeys(known, airports):
        if not actual.get(j[-1]["id"], {}).get("found"):  # its end not known yet: a delay counts at the end
            continue
        found = europe(j, actual, airports, carriers, "EU 261") or europe(j, actual, airports, carriers, "UK 261") \
            or canada(j, actual, airports)
        if found:
            out["claim:" + j[-1]["id"]] = {**found, "flights": j}
        for r in j:
            v = vietnam(r, actual, airports)
            if v:
                out["claim:vn:" + r["id"]] = {**v, "flights": [r]}
    return out


def todo(c, airports, airlines, day):
    """The Things to-do for one claim, scheduled `day` (when the landing was known), due within 30 days (or by the
    claim's own deadline when sooner). c["airline"]: the airline's name as AeroDataBox gives it, else airlines.dat's."""
    j = c["flights"]
    numbers = ", ".join(r["flight"] for r in j)
    route = f"{airports[j[0]['dep']].city} → {airports[j[-1]['arr']].city}"
    code = plan.booking(j[0])
    airline = c.get("airline") or (airlines.get(j[-1]["flight"][:2]) or ("", "the airline"))[1]
    due = min(day + timedelta(days=30), datetime.fromisoformat(c["deadline"]).date()) if c["deadline"] else day + timedelta(days=30)
    head = "check whether you can claim" if c["close"] else "claim"
    lines = [f"{route}, {j[0]['dep_local'][:10]} ({numbers}{', booking ' + code if code else ''}): " + "; ".join(c["why"]) + ".",
             f"{c['km']:,} km: {c['amount']} for each passenger on the booking ({c['law']}).",
             EXCUSE[c["law"]],
             f"Claim with {airline} first, on its website's claim form, with the booking code and boarding passes."
             + (f" Claim by {datetime.fromisoformat(c['deadline']):%-d.%-m.%Y}." if c["deadline"] else
                " In the Netherlands a claim can be made for 2 years; an airline that refuses can be taken to the ILT or a claims agency."),
             ]
    if c["info"]:
        lines.append(c["info"])
    return {"title": f"{head} {c['law']} compensation for {numbers}: {c['amount']} each", "when": day.isoformat(),
            "due": max(due, day).isoformat(), "notes": "\n".join(lines)}
