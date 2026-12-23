"""Decide what one parsed email changes in the Travel calendar and in Cairn.

The calendar and Cairn are passed in as objects with has_flight / create|add / update / delete, so the rules
can be tested without EventKit or a server. state["legs"] remembers the legs tripmail created. Trains, buses and
ferries go to Cairn too (for the lines on its map), with the id of their calendar event.
"""
import re
from dataclasses import replace
from datetime import datetime

from parse import Leg, is_passenger, merge_codes


def _row(leg):
    return {"flight": leg.key, "dep": leg.dep, "arr": leg.arr,
            "dep_local": leg.dep_local.isoformat() if leg.dep_local else None,
            "arr_local": leg.arr_local.isoformat() if leg.arr_local else None}


def enrich(parsed, lookup, cache, now, limit):
    """Airports and times of each future leg from lookup(flight, day) -> Leg | None (AeroDataBox), for what the email
    does not give: times only when it has none (a departure alone keeps it, and the arrival moves with it), airports only
    when it gives none. One lookup per flight and day, kept in cache; at most `limit` lookups per calendar month."""
    month = now.strftime("%Y-%m")
    if cache.get("month") != month:
        cache["month"], cache["count"] = month, 0
    known = cache.setdefault("flights", {})
    legs = []
    for leg in parsed.legs:
        day = leg.when
        if leg.mode != "flight" or not leg.flight or not day or day < now.date():
            legs.append(leg)
            continue
        key = f"{leg.flight} {day.isoformat()}"
        if key not in known:
            if cache["count"] >= limit:
                legs.append(leg)
                continue
            cache["count"] += 1
            found = lookup(leg.flight, day)
            known[key] = _row(found) if found and found.complete else None
        hit = known[key]
        # one flight number can fly several hops: a full route in the email is the passenger's, so the lookup only
        # gives times for that same route, or the route when the email has none
        if hit and leg.dep and leg.arr and (hit["dep"], hit["arr"]) != (leg.dep, leg.arr):
            hit = None
        # the booking's own times win: a lookup is kept for good and made when the email comes, weeks ahead, when
        # its schedule may be an old one (a flight looked up at 14:40 left at the ticket's 13:20)
        if hit and leg.dep_local and leg.arr_local:
            hit = None
        if hit and leg.dep_local:  # a schedule change gives the new departure only: it wins, the arrival moves with it
            shift = leg.dep_local - datetime.fromisoformat(hit["dep_local"])
            legs.append(replace(leg, dep=hit["dep"], arr=hit["arr"], arr_local=datetime.fromisoformat(hit["arr_local"]) + shift))
            continue
        legs.append(replace(leg, dep=hit["dep"], arr=hit["arr"], dep_local=datetime.fromisoformat(hit["dep_local"]),
                            arr_local=datetime.fromisoformat(hit["arr_local"])) if hit else leg)
    return replace(parsed, legs=legs)


# what an airline sends before a flight already booked: information, reminders, check-in; never a booking to read
INFO = (r"(?i)useful information|important information|informa[cç][aã]o [uú]til|travel (?:information|reminder)|"
        r"reisinformatie|reisherinnering|before you (?:go|fly)|check-?in (?:is )?(?:now )?open|online check-?in|inchecken")


def apply(parsed, sender, subject, received, state, cal, con, names, now, airports):
    """Apply one email; returns alert lines (empty when there is nothing to report)."""
    legs = state.setdefault("legs", [])
    seen = state.setdefault("seen", {})  # every future flight the owner is on, also ones tripmail did not create
    ground = state.setdefault("ground", {})  # the same for trains, buses and ferries (for busy blocks)
    if parsed.kind == "other":
        return []
    if not is_passenger(parsed.passengers, names):  # a booking already taken as the owner's stays theirs (12Go's
        codes = set(parsed.codes) | {c for l in parsed.legs for c in l.codes}  # ticket names only the lead passenger)
        if not codes or not any(codes & set(e.get("codes") or []) for e in legs):
            return []
    alerts = []
    where = f"{sender} | {subject} | {received.isoformat()}"
    in_email = {(l.key, l.when.isoformat()) for l in parsed.legs if l.when}
    about_future = bool(parsed.latest_date and parsed.latest_date >= now.date())  # alerts only for trips still ahead

    def owned(leg):
        """The stored leg for this flight: same booking code (or, without codes, same day); a stored leg for
        another day only when that day is not itself in this email (a schedule change moved it)."""
        day = leg.when.isoformat() if leg.when else None
        fallback = None
        for e in legs:
            if (leg.mode != "flight" and leg.codes and set(leg.codes) & set(e["codes"]) and leg.dep_local
                    and e["dep_local"] == leg.dep_local.isoformat() and e["flight"].split(":")[0] == leg.key.split(":")[0]):
                return e  # the ticket after its receipt (12Go): same booking and minute, the stops named another way
            if e["flight"] != leg.key:
                continue
            same_day = day is not None and e["dep_local"][:10] == day
            if leg.codes and e["codes"]:
                if not set(leg.codes) & set(e["codes"]):
                    continue
                if same_day or day is None:
                    return e
                if (e["flight"], e["dep_local"][:10]) not in in_email:
                    fallback = fallback or e
            elif same_day:
                return e
        return fallback

    def unsee(leg, keep=None):
        """Forget registry entries for this flight number and booking (another day than `keep`)."""
        for sid in [k for k, r in seen.items() if r["flight"] == leg.key and (not leg.codes or not r["codes"]
                    or set(leg.codes) & set(r["codes"])) and k != keep and (r["flight"], r["dep_local"][:10]) not in in_email]:
            del seen[sid]

    def unsee_ground(leg, keep=None):
        for sid in [k for k, r in ground.items() if r["flight"] == leg.key and k != keep
                    and (not leg.codes or not r["codes"] or set(leg.codes) & set(r["codes"]))]:
            del ground[sid]

    def see(leg, price=""):
        """price: the booking's, on its first leg only (one price per booking in the docs); kept when an email
        about the same leg has none."""
        if leg.mode == "flight":
            sid = f"{leg.key}@{leg.when.isoformat()}"
            unsee(leg, keep=sid)
            seen[sid] = {**_row(leg), "codes": merge_codes(seen.get(sid, {}).get("codes", []), leg.codes),
                         "checkin_url": leg.checkin_url, "price": price or seen.get(sid, {}).get("price", "")}
        else:
            sid = f"{leg.key}@{leg.dep_local.isoformat()}"
            unsee_ground(leg, keep=sid)
            ground[sid] = {**_row(leg), "codes": merge_codes(ground.get(sid, {}).get("codes", []), leg.codes), "mode": leg.mode, "tz": list(leg.tz(airports)),
                           "price": price or ground.get(sid, {}).get("price", "")}

    def remove(e):
        if e["event_id"]:
            cal.delete(e["event_id"])
        if e["contrail_id"]:
            con.delete(e["contrail_id"])
        legs.remove(e)

    if parsed.kind == "cancel":
        if not parsed.legs and parsed.codes:  # e.g. "your booking #123 has been cancelled"
            for e in [e for e in legs if set(e["codes"]) & set(parsed.codes)]:
                remove(e)
            for reg in (seen, ground):
                for sid in [k for k, r in reg.items() if set(r["codes"]) & set(parsed.codes)]:
                    del reg[sid]
            return alerts
        for leg in parsed.legs:
            in_email.clear()
            unsee(leg)
            unsee_ground(leg)
            e = owned(leg)
            if e:
                remove(e)
            elif about_future:
                alerts.append(f"Cancellation for {leg.flight} not applied, its event was not made by tripmail: {where}")
        return alerts

    filled = []  # a schedule change that gives the new departure only ("will now depart at 20:00"): the flight it
    for leg in parsed.legs:  # moves keeps its length, so the arrival moves with it
        e = owned(leg) if leg.mode == "flight" and leg.dep_local and not leg.arr_local else None
        if e and e.get("dep_local") and e.get("arr_local") and leg.dep in ("", e["dep"]) and leg.arr in ("", e["arr"]):
            shift = leg.dep_local - datetime.fromisoformat(e["dep_local"])
            leg = replace(leg, dep=e["dep"], arr=e["arr"], arr_local=datetime.fromisoformat(e["arr_local"]) + shift)
        filled.append(leg)
    parsed = replace(parsed, legs=filled)
    complete = [l for l in parsed.legs if l.complete]
    prices = state.setdefault("prices", {})  # booking code -> price, from a receipt that has no trip in it (12go)
    price = getattr(parsed, "price", "")
    if price and parsed.codes and not complete:
        for c in parsed.codes:
            prices[c] = price
        for reg in (seen, ground):  # its trip came first: its first leg gets the price
            mine = sorted((r for r in reg.values() if set(r.get("codes", [])) & set(parsed.codes)), key=lambda r: r["dep_local"] or "")
            if mine and not any(r.get("price") for r in mine):
                mine[0]["price"] = price
    if parsed.codes and not complete:  # an e-ticket after the booking: its codes join the booking's (the airline's
        for reg in (seen, ground):     # code to a booking known by the agency's number)
            for r in reg.values():
                if set(r.get("codes", [])) & set(parsed.codes):
                    r["codes"] = merge_codes(r["codes"], parsed.codes)
        for e in legs:
            if set(e["codes"]) & set(parsed.codes):
                e["codes"] = merge_codes(e["codes"], parsed.codes)
    if not complete:
        if about_future and parsed.looks_like_flight and not any(owned(l) for l in parsed.legs) and not re.search(INFO, subject):
            alerts.append(f"Could not read flight: {where}")
        return alerts

    rebooked = []
    for old in parsed.old_legs:
        unsee(old)
        e = owned(old)
        if e:
            rebooked.append(f"Rebooked from {e['flight']} on {e['dep_local'][:10]}")
            remove(e)

    local_now = now.astimezone()
    first = min(complete, key=lambda l: l.instants(airports)[0] if all(l.tz(airports)) else local_now)
    for leg in complete:
        if not all(leg.tz(airports)) or leg.instants(airports)[0] <= local_now:
            continue
        see(leg, (price or next((prices[c] for c in leg.codes if c in prices), "")) if leg is first else "")
        e = owned(leg)
        if e:
            e["codes"] = merge_codes(e["codes"], leg.codes)  # the event's notes get them in the calendar's pass
            if all(e[k] == v for k, v in _row(leg).items()):
                continue
            row = _row(leg)
            if e.get("dep_local") != row["dep_local"]:  # rescheduled: the time first booked is kept, to show both
                was = e.get("was") or e["dep_local"]
                if was == row["dep_local"]:
                    for k in ("was", "was_arr", "was_at"):
                        e.pop(k, None)  # moved back
                else:  # with the arrival first booked, and the day of the latest change (for compensation: claims.py)
                    e.update(was=was, was_arr=e.get("was_arr") or e["arr_local"], was_at=received.isoformat())
            if e["event_id"]:
                what = (f"rescheduled, departs {row['dep_local'][11:16]}" + (f" (was {e['was'][11:16]})" if e.get("was") else "")
                        if e.get("dep_local") != row["dep_local"] else
                        "arrival time" if e.get("arr_local") != row["arr_local"] else "airport")
                cal.update(e["event_id"], leg, f"Updated {now.date().isoformat()}: {what} ({sender})")
            if e["contrail_id"]:
                con.update(e["contrail_id"], leg, e.get("was", ""))
            e.update(row)
            continue
        notes = list(rebooked)
        prev = next((e for e in legs if set(e["codes"]) & set(leg.codes) and (e["dep"], e["arr"]) == (leg.dep, leg.arr)
                     and (e["flight"], e["dep_local"][:10]) not in in_email), None)
        if prev:
            notes.append(f"Rebooked from {prev['flight']} on {prev['dep_local'][:10]}")
            remove(prev)
        day = leg.dep_local.date()
        if leg.mode == "flight":
            in_cal, in_con = cal.has_flight(leg.flight, day), con.has_flight(leg.flight, leg.dep, leg.arr, day)
        else:  # trains, buses, ferries: any event starting at the same moment is this one; Cairn keeps one
            in_cal, in_con = cal.has_event_at(leg.instants(airports)[0]), False  # trip per minute and mode itself
        if parsed.kind == "change" and not notes and (in_cal or in_con or leg.mode != "flight"):
            alerts.append(f"Change for {leg.key} on {day} not applied, its event was not made by tripmail: {where}")
            continue
        event_id = None if in_cal else cal.create(leg, notes)
        contrail_id = None if in_con else con.add(leg, event_id)
        if event_id or contrail_id:
            legs.append({**_row(leg), "codes": list(leg.codes), "event_id": event_id, "contrail_id": contrail_id})
    return alerts
