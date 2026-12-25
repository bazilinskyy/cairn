"""When your flights took off and landed, from ADS-B: the positions planes broadcast, as volunteers' receivers pick
them up and adsb.lol and adsb.fi share them (free, no key, live only). For flights AeroDataBox has only a timetable for
(VietJet in Vietnam), so tripmail can still put the times flown in the calendar and Cairn.

Run every 2 minutes (LaunchAgent nl.tue.tripmail-watch): it asks only while one of tripmail's flights (state["seen"])
may be in the air, from an hour before its departure to four hours after its arrival, by its callsign (the airline's
ICAO code and the number: VJ341 is VJC341), and keeps what it sees in tracks.json next to state.json. tripmail reads
the takeoff and landing from there (flown())."""
import json
import math
import re
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

SOURCES = ("https://api.adsb.lol/v2/callsign/{}", "https://opendata.adsb.fi/api/v2/callsign/{}")
BEFORE, AFTER = timedelta(hours=1), timedelta(hours=4)
NEAR_KM = 40         # a sighting this close to an airport, this low, is a takeoff or landing
LOW_FT = 6000
CLIMB, DESCENT = 2000, 1000  # feet a minute, to go from the lowest sighting back to the runway
KEEP = timedelta(days=30)


def callsigns(flight, icao):
    """ICAO callsigns a flight number flies under: the airline's ICAO code(s) and the number with and without zeros."""
    m = re.fullmatch(r"([A-Z0-9]{2})(\d{1,4})([A-Z]?)", flight)
    if not m:
        return []
    out = []
    for code in icao.get(m.group(1), []):
        for n in dict.fromkeys([m.group(2).lstrip("0") or "0", m.group(2)]):
            out.append(f"{code}{n}{m.group(3)}")
    return out


# airlines OpenFlights' airlines.dat has wrong or not at all (its VJ is Royal Air Cambodge, VietJet has no IATA code
# there; Sun PhuQuoc Airways began in 2025): tried first
ICAO = {"VJ": ["VJC"], "9G": ["SPQ"]}


def icao_codes(path):
    """{IATA airline code: [ICAO codes]}: ICAO's, then OpenFlights' airlines.dat, active airlines first."""
    import csv
    out = {}
    with open(path, encoding="utf-8", newline="") as f:
        rows = [r for r in csv.reader(f) if len(r) > 7 and re.fullmatch(r"[A-Z0-9]{2}", r[3]) and re.fullmatch(r"[A-Z]{3}", r[4])]
    for code, more in ICAO.items():
        out[code] = list(more)
    for r in sorted(rows, key=lambda r: r[7] != "Y"):
        out.setdefault(r[3], [])
        if r[4] not in out[r[3]]:
            out[r[3]].append(r[4])
    return out


def _utc(local, airport):
    return datetime.fromisoformat(local).replace(tzinfo=ZoneInfo(airport.tz)).astimezone(timezone.utc)


def watching(seen, airports, now):
    """Keys of the flights that may be in the air now."""
    out = []
    for k, r in seen.items():
        a, b = airports.get(r.get("dep")), airports.get(r.get("arr"))
        if a and b and r.get("dep_local") and r.get("arr_local"):
            if _utc(r["dep_local"], a) - BEFORE <= now <= _utc(r["arr_local"], b) + AFTER:
                out.append(k)
    return out


def sightings(answer):
    """[(utc ISO, altitude in feet or "ground", speed in knots, lat, lon)] of one source's answer."""
    out = []
    now = answer.get("now")
    for ac in answer.get("ac") or answer.get("aircraft") or []:
        if ac.get("lat") is None or ac.get("lon") is None or now is None:
            continue
        t = datetime.fromtimestamp(now / 1000 - float(ac.get("seen_pos") or ac.get("seen") or 0), timezone.utc)
        alt = ac.get("alt_baro", ac.get("alt_geom"))
        out.append([t.isoformat(timespec="seconds"), alt if alt == "ground" else int(alt or 0), round(ac.get("gs") or 0),
                    round(ac["lat"], 4), round(ac["lon"], 4)])
    return out


def km(lat1, lon1, lat2, lon2):
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    c = math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)
    return 6371 * math.acos(max(-1.0, min(1.0, c)))


def flown(track, dep, arr):
    """(takeoff, landing) as aware UTC datetimes from a flight's sightings, each None when not seen well enough: the
    takeoff from the first sighting in the air low near the departure airport (less the climb to that height), the
    landing from the first on the ground at the arrival airport after being in the air, else the last low sighting
    near it (plus the descent)."""
    pts = sorted({p[0]: tuple(p) for p in track}.values())
    near = lambda p, a: km(p[3], p[4], a.lat, a.lon) <= NEAR_KM
    up = [p for p in pts if p[1] != "ground"]
    off = on = None
    if up and near(up[0], dep) and up[0][1] <= LOW_FT:
        off = datetime.fromisoformat(up[0][0]) - timedelta(minutes=max(up[0][1], 0) / CLIMB)
    if up:
        down = [p for p in pts if p[1] == "ground" and p[0] > up[0][0] and near(p, arr)]
        low = [p for p in up if near(p, arr) and p[1] <= LOW_FT]
        if down:
            on = datetime.fromisoformat(down[0][0])
            low = [p for p in low if p[0] < down[0][0]]
            if low:  # between the last sighting in the air and the first on the ground
                on = min(on, datetime.fromisoformat(low[-1][0]) + timedelta(minutes=max(low[-1][1], 0) / DESCENT))
        elif low and low[-1] == up[-1]:  # the last sighting of all was low near the airport: it landed then
            on = datetime.fromisoformat(low[-1][0]) + timedelta(minutes=max(low[-1][1], 0) / DESCENT)
    if off and on and on <= off:
        return None, None
    return off, on


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "tripmail-watch"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


def main():
    import tripmail
    from parse import load_airports
    home = tripmail.home()
    cfg, _ = tripmail.load_config()
    if not cfg.get("flight_watch", True):
        return
    state = json.loads((home / "state.json").read_text()) if (home / "state.json").exists() else {}
    seen, now = state.get("seen", {}), datetime.now(timezone.utc)
    path = home / "tracks.json"
    tracks = json.loads(path.read_text()) if path.exists() else {}
    for k in [k for k, t in tracks.items() if now - datetime.fromisoformat(t["last"]) > KEEP]:
        del tracks[k]
    airports = None
    keys = []
    if seen:
        airports = load_airports(tripmail.REPO / cfg["airports_file"])
        keys = [k for k in watching(seen, airports, now) if not tracks.get(k, {}).get("landed")]
    if keys:
        icao = icao_codes(tripmail.REPO / "data" / "airlines.dat")
    for k in keys:
        r, t = seen[k], tracks.setdefault(k, {"points": []})
        t["last"] = now.isoformat(timespec="seconds")
        for cs in [t["callsign"]] if t.get("callsign") else callsigns(r["flight"], icao):  # the one seen, once seen
            for src in SOURCES:
                try:
                    got = [p for p in sightings(fetch(src.format(cs)))
                           if p[0] >= (_utc(r["dep_local"], airports[r["dep"]]) - BEFORE).isoformat()]
                except Exception as e:
                    print(f"{now:%Y-%m-%d %H:%M} {cs} {src.split('/')[2]}: {e!r}", file=sys.stderr)
                    continue
                if got:
                    t["callsign"] = cs
                    t["points"] = sorted({p[0]: list(p) for p in t["points"] + got}.values())
        off, on = flown(t["points"], airports[r["dep"]], airports[r["arr"]])
        t["off"], t["on"] = (x.isoformat(timespec="minutes") if x else "" for x in (off, on))
        # landed: on the ground at the arrival airport, or not seen for 20 minutes after a low pass near it
        t["landed"] = bool(on) and (now - on > timedelta(minutes=20))
    if keys or not path.exists():
        path.write_text(json.dumps(tracks, indent=1))


if __name__ == "__main__":
    main()
