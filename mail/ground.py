"""Trains, buses and ferries: legs from booking emails, and station time zones from GeoNames towns.

Operators are recognised by sender (or by schema.org BusReservation / TrainReservation / BoatReservation markup);
each has a small rule. A station's time zone comes from the biggest GeoNames town whose name starts the station
name ("Bruxelles Midi" -> Brussels), else the home time zone.
"""
import csv
import io
import re
import subprocess
import tempfile
import unicodedata
import zipfile
from dataclasses import replace
from datetime import datetime, timedelta
from math import cos, radians
from pathlib import Path

from parse import DATE_RX, Leg, TIME_RX, _dates, reservations

MODES = {"BusReservation": "bus", "TrainReservation": "train", "BoatReservation": "ferry"}
SENDERS = {  # sender domain part -> mode
    "nsinternational": "train", "ns.nl": "train", "sncf": "train", "bahn": "train", "eurostar": "train",
    "trainline": "train", "thalys": "train", "renfe": "train", "cp.pt": "train", "oebb": "train", "sbb": "train",
    "flixbus": "bus", "flix.com": "bus", "redbus": "bus", "rnetickets": "bus", "rede-expressos": "bus",
    "alsa": "bus", "blablacar": "bus", "12go": "bus", "nuego": "bus", "lcrc": "train",
    "ferry": "ferry", "directferries": "ferry", "atlanticoline": "ferry", "stenaline": "ferry", "dfds": "ferry",
}
CITIES_URL = "https://download.geonames.org/export/dump/cities1000.zip"


def _norm(s):
    s = "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", s).strip().lower()


def load_cities(path):
    """GeoNames cities1000.txt: normalised town name (and alternate names of towns over 20,000) -> time zone,
    the most populous town winning."""
    best = {}
    with open(path, encoding="utf-8", newline="") as f:
        for row in csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE):
            if len(row) < 18 or not row[17]:
                continue
            pop = int(row[14] or 0)
            names = {row[1], row[2]} | (set(row[3].split(",")) if pop >= 20000 else set())
            for n in names:
                k = _norm(n)
                if k and pop > best.get(k, (-1, ""))[0]:
                    best[k] = (pop, row[17])
    return {k: tz for k, (_, tz) in best.items()}


def zone_near(path):
    """zone(lat, lon): the time zone of the nearest GeoNames town within about a degree, else "". The towns are
    read on the first call."""
    grid = {}

    def zone(lat, lon):
        if not grid:
            with open(path, encoding="utf-8", newline="") as f:
                for row in csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE):
                    if len(row) >= 18 and row[17]:
                        a, b = float(row[4]), float(row[5])
                        grid.setdefault((int(a // 1), int(b // 1)), []).append((a, b, row[17]))
        near = [t for i in (-1, 0, 1) for j in (-1, 0, 1) for t in grid.get((int(lat // 1) + i, int(lon // 1) + j), [])]
        return min(near, key=lambda t: (t[0] - lat) ** 2 + ((t[1] - lon) * cos(radians(lat))) ** 2)[2] if near else ""
    return zone


def station_tz(name, cities, home_tz):
    """Time zone of a station: the longest leading run of words that is a known town."""
    for part in re.split(r"\s+-\s+|,|\(", name or ""):
        words = _norm(part).split(" ")
        for n in range(len(words), 0, -1):
            tz = cities.get(" ".join(words[:n]))
            if tz:
                return tz
    return home_tz


def town_tz(name, cities):
    """station_tz, or "" when the name has no known town (a street, a hospital: 12Go's '12 Test Street')."""
    return station_tz(name, cities, "")


def mode_of(sender, html):
    """train / bus / ferry when this email is a ground booking, else None."""
    for r in reservations(html, tuple(MODES)) if html else []:
        return MODES[r["@type"]]
    s = sender.lower()
    return next((m for k, m in SENDERS.items() if k in s), None)


def _clean(name):
    name = re.sub(r",?\s*departure time:[^)]*", "", name or "").strip()
    return re.sub(r"\s*\(\s*\)", "", name).strip()


def _clock(value):
    """Local clock time from an ISO time, ignoring its offset (some operators send a wrong one)."""
    try:
        return datetime.fromisoformat(value.strip()[:19])
    except (AttributeError, ValueError):
        return None


def _leg(mode, service, dep, arr, t0, t1, cities, home_tz, codes=(), dep_place="", arr_place=""):
    if t1 is not None and t1 == t0:  # 12Go's first markup block: its arrival time is the departure's
        t1 = None
    guess = t1 is None and t0 is not None
    if guess:
        t1 = t0 + timedelta(hours=1)
    elif t0 and t1 and t1 <= t0:
        t1 += timedelta(days=1)
    return Leg(re.sub(r"\s+", "", service or ""), dep, arr, t0, t1, tuple(codes), "", t0.date() if t0 else None, mode,
               station_tz(dep_place or dep, cities, home_tz), station_tz(arr_place or arr, cities, home_tz), guess)


def _markup(html, mode, cities, home_tz):
    out = []
    for r in reservations(html, tuple(MODES)):
        f = r.get("reservationFor") or {}
        m = MODES.get(r.get("@type"), mode)
        stops = {"bus": ("departureBusStop", "arrivalBusStop"), "train": ("departureStation", "arrivalStation"),
                 "ferry": ("departureBoatTerminal", "arrivalBoatTerminal")}[m]
        dep, arr = (f.get(k) or {} for k in stops)
        service = str(f.get("trainNumber") or "") if m == "train" else ""
        code = str(r.get("reservationNumber") or "").strip()
        out.append(_leg(m, service, _clean(dep.get("name")), _clean(arr.get("name")), _clock(f.get("departureTime")),
                        _clock(f.get("arrivalTime")), cities, home_tz, (code,) if code else (),
                        (dep.get("address") or {}).get("addressLocality", ""), (arr.get("address") or {}).get("addressLocality", "")))
    return out


def _ns(lines, year_hint, cities, home_tz):
    """NS International: per journey a date, then time / station / (track) / train number / time / station."""
    if any(re.match(r"(?i)^departure:.*\bat \d{1,2}:\d{2}$", l) for l in lines):
        return _ns_tables(lines, year_hint, cities, home_tz)
    out, day, stops, service = [], None, [], ""
    for line in lines + ["Outward journey"]:
        if re.match(r"(?i)^(outward|return) journey$", line):
            if day and len(stops) >= 2:
                out.append(_leg("train", service, stops[0][1], stops[-1][1], stops[0][0], stops[-1][0], cities, home_tz))
            day, stops, service = None, [], ""
            continue
        d = _dates(line, year_hint)
        if d and day is None:
            day = d[0][1]
        elif day and re.fullmatch(r"\d{1,2}:\d{2}", line):
            h, m = map(int, line.split(":"))
            stops.append([day.replace(hour=h, minute=m), None])
        elif stops and stops[-1][1] is None and not line.lower().startswith(("track", "platform", "spoor")):
            stops[-1][1] = line
        elif re.fullmatch(r"[A-Z]{1,4} ?\d{2,5}", line) and not service:
            service = line
    return out


def _ns_tables(lines, year_hint, cities, home_tz):
    """NS International's layout until 2023: per journey 'Outward' or 'Return', the route 'A - B', then 'Departure:
    <date> at HH:MM' and 'Arrival: …' (the payment date and the travel time are not the journey's)."""
    out, route, times = [], None, {}

    def flush():
        if route and "departure" in times:
            out.append(_leg("train", "", route[0], route[1], times["departure"], times.get("arrival"), cities, home_tz))

    for line in lines:
        if re.fullmatch(r"(?i)outward|return", line):
            flush()
            route, times = None, {}
        elif route is None and " - " in line and not re.search(r"\d", line):
            a, b = (x.strip() for x in line.split(" - ", 1))
            route = (a, b)
        else:
            m = re.match(r"(?i)^(departure|arrival):[\s|]*(.+?)\s+at\s+(\d{1,2}):(\d{2})$", line)
            dates = _dates(m.group(2), year_hint) if m else []
            if dates and m.group(1).lower() not in times:
                times[m.group(1).lower()] = dates[0][1].replace(hour=int(m.group(3)), minute=int(m.group(4)))
    flush()
    return out


def _sncf(html, lines, year_hint, cities, home_tz):
    """SNCF Connect: origin and destination in data-select attributes, 'Outbound: <date> at HH:MM'."""
    tag = lambda k: re.search(rf'data-select="travel-summary-{k}"[^>]*>([^<]+)<', html)
    o, d = tag("origin"), tag("destination")
    if not (o and d):
        return []
    codes, out = [], []
    for i, line in enumerate(lines):
        if line.lower() == "references" and i + 1 < len(lines):
            codes = [c.strip() for c in lines[i + 1].split(",") if c.strip()]
    for line in lines:
        m = re.match(r"(?i)^(outbound|return):\s*(.+?)\s+at\s+(\d{1,2}):(\d{2})", line)
        dates = _dates(m.group(2), year_hint) if m else []
        if dates:
            t = dates[0][1].replace(hour=int(m.group(3)), minute=int(m.group(4)))
            a, b = (o.group(1).strip(), d.group(1).strip())
            out.append(_leg("train", "", *((a, b) if m.group(1).lower() == "outbound" else (b, a)), t, None, cities, home_tz, codes))
    return out


TWELVE = re.compile(r"(\d{1,2})/(\d{1,2})/(\d{4}),?\s+(\d{1,2}):(\d{2})\s*([AP]M)", re.I)


def _redbus(lines, cities, home_tz):
    """redBus: route 'A-B', then 'dd/mm/yyyy, hh:mm AM' for boarding and dropping."""
    route = next((m for m in (re.fullmatch(r"([^\d|:-][^|:-]*?)\s*-\s*([^|:-]+)", l) for l in lines) if m), None)
    times = []
    for line in lines:
        for m in TWELVE.finditer(line):
            d, mo, y, h, mi, ap = m.groups()
            h = int(h) % 12 + (12 if ap.upper() == "PM" else 0)
            times.append(datetime(int(y), int(mo), int(d), h, int(mi)))
    if not route or not times:
        return []
    return [_leg("bus", "", route.group(1).strip(), route.group(2).strip(), times[0], times[1] if len(times) > 1 else None,
                 cities, home_tz)]


def _twelvego(lines, cities, home_tz):
    """12Go's receipt (the ticket, with markup, follows later): 'Booking number:' and the code, 'Route: A-B',
    'Departure: 07:30 PM, 05 Jan 2027'. No arrival time."""
    code = route = t0 = None
    for i, line in enumerate(lines):
        line = line.strip()
        m = re.match(r"(?i)^booking number:\s*(\w*)$", line)
        if m and not code:
            code = m.group(1) or (lines[i + 1].strip() if i + 1 < len(lines) else "")
        m = re.match(r"(?i)^route:\s*(.+)$", line)
        if m and not route:
            r = m.group(1).strip()
            route = r.split(" - ", 1) if " - " in r else r.split("-", 1)
        m = re.match(r"(?i)^departure:\s*(\d{1,2}):(\d{2})\s*([AP]M),?\s*(\d{1,2} \w{3} \d{4})$", line)
        if m and not t0:
            h, mi, ap, day = m.groups()
            try:
                t0 = datetime.strptime(day, "%d %b %Y").replace(hour=int(h) % 12 + (12 if ap.upper() == "PM" else 0), minute=int(mi))
            except ValueError:
                pass
    if not route or len(route) != 2 or not t0:
        return []
    return [_leg("bus", "", route[0].strip(), route[1].strip(), t0, None, cities, home_tz, (code,) if code else ())]


def _lcr(lines, cities, home_tz):
    """Laos-China Railway's ticket email: 'Start at 14:05 on 03/01/2027, Vientiane Station-Luang Prabang Station,
    train code D88' per train (its words broken over lines), the 'order number' once. No arrival time."""
    text = re.sub(r"\s+", " ", " ".join(lines))
    code = re.search(r"(?i)order number\s*(\w+)", text)
    out = []
    for m in re.finditer(r"(?i)start at\s*(\d{1,2}):(\d{2})\s*on\s*(\d{1,2})\s*/\s*(\d{1,2})\s*/\s*(\d{4})\s*,\s*"
                         r"(.+?)\s*-\s*(.+?)\s*,\s*train code\s*(\w+)", text):
        h, mi, d, mo, y = map(int, m.groups()[:5])
        out.append(_leg("train", m.group(8), m.group(6), m.group(7), datetime(y, mo, d, h, mi), None, cities, home_tz,
                        (code.group(1),) if code else ()))
    return out


PDF_DAY = r"(\d{1,2} \w{3} \d{4})"


def pdf_arrivals(legs, pdf):
    """The legs, an arrival that was a guess taken from the ticket PDF where it gives one (12Go: 'Date: 05 Jan 2027
    07:30 (7:30 AM)' or 'Date: 05 Jan 2027 (Pick-up time 07:30)', then 'Estimated Arrival 05 Jan 2027 11:00')."""
    from dataclasses import replace
    times, t0 = {}, None
    for line in pdf or []:
        m = re.match(rf"(?i)^date:\s*{PDF_DAY}\s*(?:(\d{{1,2}}):(\d{{2}})|\(pick-up time (\d{{1,2}}):(\d{{2}})\))", line.strip())
        if m:
            day, h, mi = m.group(1), m.group(2) or m.group(4), m.group(3) or m.group(5)
            try:
                t0 = datetime.strptime(day, "%d %b %Y").replace(hour=int(h), minute=int(mi))
            except ValueError:
                t0 = None
            continue
        m = re.match(rf"(?i)^estimated arrival:?\s*{PDF_DAY}\s+(\d{{1,2}}):(\d{{2}})", line.strip())
        if m and t0:
            try:
                times[t0] = datetime.strptime(m.group(1), "%d %b %Y").replace(hour=int(m.group(2)), minute=int(m.group(3)))
            except ValueError:
                pass
            t0 = None
    return [replace(l, arr_local=times[l.dep_local], arr_guess=False)
            if l.arr_guess and l.dep_local in times and times[l.dep_local] > l.dep_local else l for l in legs]


def pdf_passengers(pdf):
    """The names under a ticket PDF's 'PASSENGERS' heading (12Go: 'Jan Testers (01 Jan 1990, Passport …)'), where
    the email itself names only the lead passenger."""
    out = []
    for i, line in enumerate(pdf or []):
        if re.match(r"(?i)^passengers\b", line.strip()):
            for n in pdf[i + 1:i + 12]:
                m = re.match(r"^([^\W\d_][^\W\d_'’-]*(?:[\s'’-]+[^\W\d_]+){1,3})\s*\(", n.strip())
                if not m:
                    break
                out.append(m.group(1))
    return list(dict.fromkeys(out))


def _rne(lines, cities, home_tz):
    """Rede Expressos: 'Departure: HH:MM, YYYY-MM-DD' and 'Arrival: …', each followed by the place."""
    found, code = {}, ""
    for i, line in enumerate(lines):
        m = re.match(r"(?i)^(departure|arrival):\s*(\d{1,2}):(\d{2}),\s*(\d{4})-(\d{2})-(\d{2})", line)
        if m and i + 1 < len(lines):
            h, mi, y, mo, d = map(int, m.groups()[1:])
            found[m.group(1).lower()] = (datetime(y, mo, d, h, mi), lines[i + 1])
        if re.match(r"(?i)^book\w* details:?$", line) and i + 1 < len(lines):
            code = lines[i + 1]
    if "departure" not in found:
        return []
    (t0, a), (t1, b) = found["departure"], found.get("arrival", (None, ""))
    return [_leg("bus", "", a, b, t0, t1, cities, home_tz, (code,) if code else ())]


def _atlanticoline(lines, cities, home_tz):
    """Atlânticoline (the Azores' ferries; the details are only in the PDF): after each 'Journey N' come the column
    names, then the date, the departure and arrival ports, the product, the passengers, and the two times."""
    code = ""
    for i, line in enumerate(lines):
        m = re.match(r"(?i)^booking (?:number|id):?\s*(\d{4,})?$", line.strip())
        if m:
            code = m.group(1) or (lines[i + 1].strip() if i + 1 < len(lines) and lines[i + 1].strip().isdigit() else "")
            break
    starts = [i for i, l in enumerate(lines) if re.fullmatch(r"(?i)journey \d+", l.strip())] + [len(lines)]
    out = []
    for a, b in zip(starts, starts[1:]):
        block = [l.strip() for l in lines[a + 1:b] if l.strip()]
        day = next((k for k, l in enumerate(block) if re.fullmatch(r"\d{1,2}\.\d{1,2}\.\d{4}", l)), None)
        times = [l for l in block if re.fullmatch(r"\d{1,2}:\d{2}", l)]
        if day is None or day + 2 >= len(block) or not times:
            continue
        d = datetime.strptime(block[day], "%d.%m.%Y")
        at = [d.replace(hour=int(t.split(":")[0]), minute=int(t.split(":")[1])) for t in times[:2]]
        leg = _leg("ferry", "", block[day + 1], block[day + 2], at[0], at[1] if len(at) > 1 else None, cities, home_tz,
                   (code,) if code else ())
        out.append(replace(leg, dep_tz="Atlantic/Azores", arr_tz="Atlantic/Azores"))  # small ports GeoNames lacks
    return out


PDF_TEXT = 'function run(a){ObjC.import("PDFKit");var d=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(a[0]));' \
           'return d.isNil()?"":d.string.js}'


def _pdfs(msg):
    """The bytes of each PDF attached to the email, also those inside a zip (China Southern zips its itinerary)."""
    for part in msg.walk():
        name, kind = (part.get_filename() or "").lower(), part.get_content_type()
        if kind == "application/pdf" or name.endswith(".pdf"):
            yield part.get_payload(decode=True) or b""
        elif kind in ("application/zip", "application/x-zip-compressed") or name.endswith(".zip"):
            try:
                with zipfile.ZipFile(io.BytesIO(part.get_payload(decode=True) or b"")) as z:
                    for info in z.infolist():
                        if info.filename.lower().endswith(".pdf") and info.file_size < 20_000_000:
                            yield z.read(info)
            except (zipfile.BadZipFile, OSError):
                continue


def pdf_lines(msg):
    """Lines of text of the email's PDF attachments, read by macOS PDFKit (through osascript); [] elsewhere or when
    a PDF cannot be read."""
    out = []
    for data in _pdfs(msg):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "attachment.pdf"
            path.write_bytes(data)
            try:
                r = subprocess.run(["osascript", "-l", "JavaScript", "-e", PDF_TEXT, str(path)], capture_output=True,
                                   text=True, timeout=60)
            except (OSError, subprocess.TimeoutExpired):
                continue
        out += r.stdout.splitlines() if r.returncode == 0 else []
    return out


def legs(sender, subject, html, lines, year_hint, cities, home_tz, mode, local_tz=None):
    """Legs of a ground booking, each journey once (some emails repeat their markup; the copy with an arrival time
    wins). local_tz(day, side): the time zone where you stay around that day ("dep": the night before, "arr": the
    night after), for a stop with no known town in its name (else it would get home_tz)."""
    out = {}
    for leg in _legs(sender, subject, html, lines, year_hint, cities, home_tz, mode):
        k = (leg.key, leg.dep_local)
        if k not in out or (out[k].arr_guess and not leg.arr_guess):
            out[k] = leg
    if local_tz:
        fixed = {}
        for k, leg in out.items():
            day0, day1 = (t.date() if t else None for t in (leg.dep_local, leg.arr_local))
            dep = leg.dep_tz if leg.dep_tz != home_tz or town_tz(leg.dep, cities) or not day0 else local_tz(day0, "dep") or leg.dep_tz
            arr = leg.arr_tz if leg.arr_tz != home_tz or town_tz(leg.arr, cities) or not day1 else local_tz(day1, "arr") or leg.arr_tz
            fixed[k] = replace(leg, dep_tz=dep, arr_tz=arr)
        out = fixed
    return list(out.values())


def _legs(sender, subject, html, lines, year_hint, cities, home_tz, mode):
    s = sender.lower()
    if html and reservations(html, tuple(MODES)):
        return _markup(html, mode, cities, home_tz)
    if "nsinternational" in s:
        return _ns(lines, year_hint, cities, home_tz)
    if "sncf" in s:
        return _sncf(html, lines, year_hint, cities, home_tz)
    if "redbus" in s:
        return _redbus(lines, cities, home_tz)
    if "rnetickets" in s or "rede-expressos" in s:
        return _rne(lines, cities, home_tz)
    if "atlanticoline" in s:
        return _atlanticoline(lines, cities, home_tz)
    if "12go" in s:
        return _twelvego(lines, cities, home_tz)
    if "lcrc" in s:
        return _lcr(lines, cities, home_tz)
    return []
