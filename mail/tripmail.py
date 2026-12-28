#!/usr/bin/env python3
"""tripmail: read new Gmail messages, put the owner's flights, trains, buses, ferries, stays and rental cars into the
Travel calendar and Cairn.

Called flightmail until it read more than flights. An install from then keeps that name where changing it would cost
something: ~/.flightmail/flightmail.app holds the Calendar and Things permissions (rebuilding it makes macOS ask
again) and runs mail/flightmail.py, a link to this file; its folder ~/.flightmail keeps the state and the logs.
Run hourly on mini through that app (see mail/install.sh).
  tripmail.py              read new mail and apply it
  tripmail.py --dry-run    read and log what would change; writes nothing, state untouched
  tripmail.py calendars    list the calendars EventKit can see
  tripmail.py history [--days N] [--dry-run]   past stays, rental cars, trains, buses and ferries into Cairn
  tripmail.py events [--days N]   the Travel calendar's events as JSON in its folder (events.json), changing nothing
Never exits non-zero: failures are logged and posted to Discord (an applet that fails shows a blocking dialog).
"""
import argparse
import email
import io
import zipfile
import imaplib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import unicodedata
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from email import policy
from email.header import decode_header, make_header
from email.utils import parseaddr, parsedate_to_datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from parse import Leg, is_passenger, is_pnr, load_airlines, load_airports, merge_codes, parse_email  # noqa: E402
import sync  # noqa: E402
import ground  # noqa: E402
import plan  # noqa: E402
import stays  # noqa: E402
import tripdocs  # noqa: E402
from jobs import Jobs, fix_for  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
AIRLINES_URL = "https://raw.githubusercontent.com/jpatokal/openflights/master/data/airlines.dat"
GMAIL_QUERY = ("flight OR flights OR vlucht OR vluchten OR flug OR vol OR vuelo OR voo OR boarding OR itinerary OR "
               "reisoverzicht OR reisplan OR PNR OR boekingscode OR \"booking reference\" OR reserveringsnummer OR "
               "e-ticket OR geannuleerd OR cancelled OR rebooked OR omgeboekt OR category:reservations OR "
               "train OR trein OR treinreis OR bus OR busreis OR coach OR ferry OR veerboot OR bilhete OR billet OR "
               "flixbus OR sncf OR nsinternational OR redbus OR 12go OR rnetickets OR "
               "from:booking.com OR from:airbnb.com OR from:hostelworld.com OR from:trip.com OR from:hotels.com OR "
               "from:expediamail.com OR from:expedia.com OR from:discovercars.com OR from:vipcars.com")


def home():
    """tripmail's folder: ~/.tripmail, or ~/.flightmail for an install from before the rename."""
    env = os.environ.get("TRIPMAIL_HOME") or os.environ.get("FLIGHTMAIL_HOME")
    if env:
        return Path(env).expanduser()
    old = Path.home() / ".flightmail"
    return old if old.is_dir() else Path.home() / ".tripmail"


def now():
    return datetime.now()


def log(msg):
    print(f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}", flush=True)


def load_config():
    """The "tripmail" sections of default.config + config, and of secret (the older name "flightmail" works too)."""
    def read(name):
        p = REPO / name
        return json.loads(p.read_text()) if p.exists() else {}
    sect = lambda f: {**f.get("flightmail", {}), **f.get("tripmail", {})}  # the section by either name
    cfg = {**sect(read("default.config")), **sect(read("config"))}
    cfg["airports_file"] = read("config").get("airports_file") or read("default.config").get("airports_file", "data/airports.dat")
    cfg["data_dir"] = read("config").get("data_dir") or read("default.config").get("data_dir", "data")  # Cairn's, for jobs-tripmail.json
    if not (sect(read("config")).get("cairn_url") or sect(read("config")).get("contrail_url")):  # Cairn on its own port
        cfg["cairn_url"] = f"http://127.0.0.1:{read('config').get('port') or read('default.config').get('port', 3000)}"
    return cfg, sect(read("secret"))


def tripmail_jobs(cfg, dry=False):
    """Where this run says how its jobs went (data/jobs-tripmail.json, read by Cairn); a config without data_dir
    (the tests') writes nowhere."""
    return Jobs(REPO / cfg.get("data_dir", "data") / "jobs-tripmail.json", dry or not cfg.get("data_dir"))


def load_carriers(cfg):
    """Airline code -> its country (claims.py), from the airlines.dat load_reference keeps."""
    import claims
    return claims.load_carriers(REPO / "data" / "airlines.dat")


def load_reference(cfg):
    """Airports, airlines and GeoNames towns (for station time zones), downloaded into data/ when missing."""
    data = REPO / "data"
    airlines, towns = data / "airlines.dat", data / "cities1000.txt"
    if not airlines.exists():
        urllib.request.urlretrieve(AIRLINES_URL, airlines)
    if not towns.exists():
        with urllib.request.urlopen(ground.CITIES_URL, timeout=120) as r:
            zipfile.ZipFile(io.BytesIO(r.read())).extract("cities1000.txt", data)
    flown = REPO / cfg.get("data_dir", "data") / "flights.json"
    try:
        FLOWN.update(x.get(k) for x in json.loads(flown.read_text()) for k in ("from", "to") if x.get(k))
    except (OSError, ValueError, AttributeError):
        pass
    return load_airports(REPO / cfg["airports_file"], ground.zone_near(towns)), load_airlines(airlines), ground.load_cities(towns)


def load_state():
    p = home() / "state.json"
    return json.loads(p.read_text()) if p.exists() else {}


def save_state(state):
    p = home() / "state.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1))
    tmp.replace(p)


def send_discord(text, sec):
    url = sec.get("discord_webhook")
    if not url:
        return
    for chunk in [text[i:i + 1900] for i in range(0, len(text), 1900)] or [""]:
        req = urllib.request.Request(url, json.dumps({"content": chunk}).encode(), method="POST", headers={
            "Content-Type": "application/json", "User-Agent": "tripmail"})  # Discord refuses urllib's default agent
        urllib.request.urlopen(req, timeout=20).close()


# --- Gmail (read only) ---

def fetch_new(cfg, sec, state, since_days=None, query=None):
    """(uid, message) for new messages in All Mail that match the travel query (or this one), oldest first; with
    since_days, all matching messages of that many days instead (a rescan). Never changes the mailbox."""
    imap = imaplib.IMAP4_SSL("imap.gmail.com", 993, timeout=120)  # a stalled connection fails instead of hanging
    try:
        imap.login(cfg["gmail_user"], sec["gmail_app_password"])
        _, boxes = imap.list()
        box = next(b.decode().rsplit(' "/" ', 1)[-1] for b in boxes if b"\\All" in b)
        imap.select(box, readonly=True)  # EXAMINE
        validity = imap.response("UIDVALIDITY")[1][0].decode()
        if state.get("uidvalidity") not in (None, validity):
            state.pop("last_uid", None)
        state["uidvalidity"] = validity
        if state.get("last_uid") and not since_days:
            criteria = ["UID", f"{state['last_uid'] + 1}:*"]
        else:
            since = (now() - timedelta(days=int(since_days or cfg.get("lookback_days", 365)))).strftime("%d-%b-%Y")
            criteria = ["SINCE", since]
        query = query or cfg.get("gmail_query") or GMAIL_QUERY
        _, data = imap.uid("SEARCH", "X-GM-RAW", '"' + query.replace('"', '\\"') + '"', *criteria)
        uids = sorted(int(u) for u in data[0].split() if since_days or int(u) > state.get("last_uid", 0))
        out = []
        for uid in uids:
            _, parts = imap.uid("FETCH", str(uid), "(BODY.PEEK[])")
            raw = next(p[1] for p in parts if isinstance(p, tuple))
            msg = email.message_from_bytes(raw, policy=policy.compat32)
            if parseaddr(msg.get("From", ""))[1].lower() != cfg["gmail_user"].lower():  # skip sent mail
                out.append((uid, msg))
            else:
                out.append((uid, None))  # keeps last_uid moving past sent mail
        return out
    finally:
        try:
            imap.logout()
        except Exception:
            pass


NEAR_KM = 50
ACTIVITY = {"Ride": "ride", "GravelRide": "ride", "MountainBikeRide": "ride", "EBikeRide": "ride", "Run": "run",
            "TrailRun": "run", "Hike": "hike", "Walk": "walk", "Swim": "swim", "Kayaking": "paddle", "Canoeing": "paddle",
            "StandUpPaddling": "paddle", "Surfing": "surf", "AlpineSki": "ski day", "BackcountrySki": "ski day",
            "NordicSki": "ski day", "RockClimbing": "climb"}


def _km(town, at):
    """Kilometres between a {lat, lon} and a (lat, lon)."""
    from math import asin, cos, radians, sin, sqrt
    (a, b), (c, d) = (town["lat"], town["lon"]), at
    h = sin(radians(c - a) / 2) ** 2 + cos(radians(a)) * cos(radians(c)) * sin(radians(d - b) / 2) ** 2
    return 12742 * asin(sqrt(h))


# --- Travel calendar (EventKit) ---

EMOJI = plan.EMOJI


def event_title(leg, airports):
    """The owner's style: "✈️ KL1234: Amsterdam - Lisbon" (airport cities from airports.dat); trains, buses and
    ferries use station names, and the service number when there is one: "🚆 EC9236: Breda - Bruxelles Midi"."""
    if leg.mode != "flight":
        return f"{EMOJI.get(leg.mode, '🚌')} {leg.flight + ': ' if leg.flight else ''}{leg.dep} - {leg.arr}"
    return f"✈️ {leg.flight}: {airport_place(leg.dep, airports)} - {airport_place(leg.arr, airports)}"


_SHARED = {}
FLOWN = set()  # airports you have flown from or to (Cairn's flights.json), set by load_reference
NOT_AIRLINES = re.compile(r"(?i)air force|\bafb\b|air base|naval|\bnas\b|\bjrb\b|army|heliport|seaplane|executive|municipal")


def airport_place(code, airports):
    """An airport's city, with its code when the city has another airport that airlines fly to ("Bangkok DMK",
    "London LGW"), so the event says which; the code alone when airports.dat does not know it. airports.dat lists
    every field, so another one counts only in the same country, when it is no air base, heliport, municipal or
    executive field, and is an international airport or one you have flown (San Diego: not Brown Field)."""
    if code not in airports:
        return code
    key = (id(airports), frozenset(FLOWN))
    if key not in _SHARED:
        busy = {}
        for k, a in airports.items():
            if (k in FLOWN or re.search(r"(?i)international", a.name)) and not NOT_AIRLINES.search(a.name):
                busy.setdefault((a.city, a.country), set()).add(k)
        _SHARED[key] = busy
    a = airports[code]
    return f"{a.city} {code}" if _SHARED[key].get((a.city, a.country), set()) - {code} else a.city


def title_has_flight(title, flight):
    """True when the title holds this flight number with any airline prefix: EJU1234, U21234, U2 1234."""
    return bool(re.search(rf"(?<![A-Za-z0-9])[A-Z0-9]{{2,3}}\s?{flight[2:]}(?!\d)", title or ""))


CODE_LINE = re.compile(r"(?i)^(confirmation code|booking|reservation number|booking code|booking / reservation number)\b")


def with_codes(notes, codes):
    """An event's notes with a "Booking code:" line for each code not in them yet: below the lines that already give
    codes (Confirmation Code, Booking, Reservation Number), else on top. The notes as they were when all are there."""
    notes = notes or ""
    missing = [c for c in codes if c not in notes]
    if not missing:
        return notes
    lines = notes.split("\n") if notes else []
    at = next((i for i, line in enumerate(lines) if CODE_LINE.match(line)), None)
    while at is not None and at < len(lines) and CODE_LINE.match(lines[at]):
        at += 1
    lines.insert(at or 0, "Booking code: " + ", ".join(missing))
    return "\n".join(lines)


def retitle_targets(state, airports, today):
    """[(event id, old title, new title)] for tripmail's flights from today on whose title gains an airport."""
    out = []
    for e in state.get("legs", []):
        dep, arr = e.get("dep", ""), e.get("arr", "")
        if (e.get("event_id") and (e.get("dep_local") or "") >= today and dep in airports and arr in airports
                and e.get("mode", "flight") == "flight"):
            old = f"✈️ {e['flight']}: {airports[dep].city} - {airports[arr].city}"
            new = f"✈️ {e['flight']}: {airport_place(dep, airports)} - {airport_place(arr, airports)}"
            if new != old:
                out.append((e["event_id"], old, new))
    return out


GOOGLE_FLIGHT = re.compile(r"Flight ([A-Z0-9]{2}) ?(\d{1,4}) from ([A-Z]{3}) to ([A-Z]{3})")


def tripmail_title(title, airports):
    """tripmail's title for a flight event Google made from the airline's email ("Flight KL 639 from AMS to SAN" →
    "✈️ KL639: Amsterdam - San Diego"), so all flights in the calendar read alike; and for one of tripmail's whose
    airport code is no longer needed or is now ("San Diego SAN" → "San Diego", airport_place). None when it stays."""
    title = (title or "").strip()
    m = GOOGLE_FLIGHT.fullmatch(title)
    if m:
        if m.group(3) not in airports or m.group(4) not in airports:
            return None
        return f"✈️ {m.group(1)}{m.group(2)}: {airport_place(m.group(3), airports)} - {airport_place(m.group(4), airports)}"
    m = re.fullmatch(r"✈️ ([A-Z0-9]{2}\d{1,4}): (.+) - (.+)", title)
    if not m:
        return None

    def side(text):
        c = re.fullmatch(r"(.+) ([A-Z]{3})", text)
        return airport_place(c.group(2), airports) if c and c.group(2) in airports and airports[c.group(2)].city == c.group(1) else text
    new = f"✈️ {m.group(1)}: {side(m.group(2))} - {side(m.group(3))}"
    return new if new != title else None


def code_targets(state, today):
    """[(event id or None, flight or ride key, day, codes)] for every flight, train, bus and ferry from today on that
    tripmail knows with booking codes (past trips are left as they are): its codes from the email (seen, ground) and
    from the leg tripmail made (legs), whose event it is. For the calendar's pass that puts them in the events' notes."""
    out = {}
    for e in state.get("legs", []):
        if (e.get("dep_local") or "") >= today:
            out[(e["flight"], e["dep_local"][:10])] = [e.get("event_id"), e["codes"]]
    for reg in ("seen", "ground"):
        for r in state.get(reg, {}).values():
            if (r.get("dep_local") or "") >= today:
                t = out.setdefault((r["flight"], r["dep_local"][:10]), [None, []])
                t[1] = merge_codes(t[1], r.get("codes", []))
    return [(ev, key, day, codes) for (key, day), (ev, codes) in sorted(out.items(), key=lambda kv: kv[0][1]) if codes]


GUESS_NOTE = "Arrival time not in the email: the end time is a guess."


def event_notes(leg, notes):
    pnr = next((c for c in leg.codes if is_pnr(c)), None)
    if not pnr and leg.mode != "flight" and leg.codes:  # bus and train bookings are often just numbers
        pnr = leg.codes[0]
    lines = ([f"Confirmation Code: {pnr}"] if pnr else []) + ([f"Booking: {leg.agency}"] if leg.agency else [])
    lines = with_codes("\n".join(lines), leg.codes).split("\n") if leg.codes else lines  # the rest: Travelfrom's
    lines.append(f"tripmail {leg.codes[0] if leg.codes else '-'} {leg.key}")
    if leg.arr_guess:
        lines.append(GUESS_NOTE)
    return "\n".join(lines + list(notes))


class EventKitCalendar:
    def __init__(self, account, title, airports):
        import EventKit
        self.EK, self.airports = EventKit, airports
        store = EventKit.EKEventStore.alloc().init()
        done, result = threading.Event(), {}

        def handler(granted, error):
            result["granted"] = bool(granted)
            done.set()

        if hasattr(store, "requestFullAccessToEventsWithCompletion_"):  # macOS 14+
            store.requestFullAccessToEventsWithCompletion_(handler)
        else:
            store.requestAccessToEntityType_completion_(EventKit.EKEntityTypeEvent, handler)
        done.wait(120)
        if not result.get("granted"):
            raise RuntimeError("No calendar access: allow flightmail (the app's name) in System Settings > Privacy & Security > Calendars")
        self.store = EventKit.EKEventStore.alloc().init()
        self.cal = self.calendar(account, title)

    def calendar(self, account, title):
        cals = [c for c in self.store.calendarsForEntityType_(self.EK.EKEntityTypeEvent)
                if c.title() == title and c.source().title() == account]
        if len(cals) != 1:
            raise RuntimeError(f"Expected one calendar {title!r} in account {account!r}, found {len(cals)}")
        return cals[0]

    @staticmethod
    def _ns(dt):
        from Foundation import NSDate
        return NSDate.dateWithTimeIntervalSince1970_(dt.timestamp())

    def has_flight(self, flight, day, other_than=None):
        """An event with this flight number in its title from the day before to the day after its departure day
        (this Mac's days: an evening Las Vegas departure is the next day in Amsterdam); other_than: not this event."""
        start = datetime(day.year, day.month, day.day) - timedelta(days=1)
        pred = self.store.predicateForEventsWithStartDate_endDate_calendars_(
            self._ns(start), self._ns(start + timedelta(days=3)), [self.cal])
        return any(title_has_flight(ev.title(), flight) and ev.eventIdentifier() != other_than
                   for ev in self.store.eventsMatchingPredicate_(pred) or [])

    def has_event_at(self, start):
        """Any event in the calendar starting within five minutes of this moment."""
        pred = self.store.predicateForEventsWithStartDate_endDate_calendars_(
            self._ns(start - timedelta(minutes=5)), self._ns(start + timedelta(minutes=5)), [self.cal])
        t = start.timestamp()
        return any(not ev.isAllDay() and abs(ev.startDate().timeIntervalSince1970() - t) <= 300
                   for ev in self.store.eventsMatchingPredicate_(pred) or [])

    def _fill(self, ev, leg):
        from Foundation import NSTimeZone
        dep, arr = leg.instants(self.airports)
        ev.setTitle_(event_title(leg, self.airports))
        # the zone first: set after the dates, EventKit keeps their clock time in this Mac's zone and reads it in the
        # new one (a 10:00 Azores ferry became 12:00 there)
        ev.setTimeZone_(NSTimeZone.timeZoneWithName_(leg.tz(self.airports)[0]))
        ev.setStartDate_(self._ns(dep))
        ev.setEndDate_(self._ns(arr))
        a = self.airports.get(leg.dep) if leg.mode == "flight" else None
        ev.setLocation_(f"{a.name}, {a.city}" if a else leg.dep)

    def _save(self, ev):
        ok, err = self.store.saveEvent_span_commit_error_(ev, self.EK.EKSpanThisEvent, True, None)
        if not ok:
            raise RuntimeError(f"Could not save event {ev.title()}: {err}")

    def create(self, leg, notes):
        ev = self.EK.EKEvent.eventWithEventStore_(self.store)
        ev.setCalendar_(self.cal)
        self._fill(ev, leg)
        ev.setNotes_(event_notes(leg, notes))
        ev.addAlarm_(self.EK.EKAlarm.alarmWithRelativeOffset_(-15 * 60))
        self._save(ev)
        return ev.eventIdentifier()

    def update(self, event_id, leg, note):
        ev = self.store.eventWithIdentifier_(event_id)
        if ev is None:
            log(f"event {event_id} for {leg.flight} is gone, not updated")
            return
        self._fill(ev, leg)
        notes = ev.notes() or ""
        if not leg.arr_guess:  # the arrival is known now (a ticket, a timetable)
            notes = notes.replace("\n" + GUESS_NOTE, "").replace(GUESS_NOTE, "")
        m = re.match(r"(Updated \S+:).*(\(.*\))$", note)
        if m:  # a second update that day from the same sender replaces the first's line
            notes = "\n".join(l for l in notes.split("\n") if not (l.startswith(m.group(1)) and l.endswith(m.group(2))))
        ev.setNotes_((notes + "\n" + note).strip())
        self._save(ev)

    def retitle(self, targets, dry=False):
        """Coming flights' events still titled the old way ("✈️ FD1234: Bangkok - Udon Thani", targets from
        retitle_targets) get the airport where their city has several ("Bangkok DMK"); a title changed by hand stays."""
        changed = 0
        for event_id, old, new in targets:
            ev = self.store.eventWithIdentifier_(event_id)
            if ev is None or str(ev.title() or "") != old:
                continue
            log(f"{'would retitle' if dry else 'retitle'} event {old!r} to {new!r}")
            if not dry:
                ev.setTitle_(new)
                self._save(ev)
            changed += 1
        return changed

    def harmonise(self, today, dry=False, days=400):
        """Coming flights' events that Google made from the airline's email get tripmail's title, and tripmail's own
        their airport codes as airport_place now has them (tripmail_title)."""
        start = datetime.combine(today, datetime.min.time())
        pred = self.store.predicateForEventsWithStartDate_endDate_calendars_(
            self._ns(start), self._ns(start + timedelta(days=days)), [self.cal])
        changed = 0
        for ev in self.store.eventsMatchingPredicate_(pred) or []:
            old = str(ev.title() or "")
            new = tripmail_title(old, self.airports)
            if new:
                log(f"{'would retitle' if dry else 'retitle'} event {old!r} to {new!r}")
                if not dry:
                    ev.setTitle_(new)
                    self._save(ev)
                changed += 1
        return changed

    def add_codes(self, targets, dry=False):
        """Booking codes into the notes of the events of targets (code_targets): tripmail's own event by its id; for
        a flight it did not make (or whose event's id is gone), the events around that day with its number in the
        title. Codes already in the notes are left alone; returns how many events changed."""
        changed = 0
        for event_id, key, day, codes in targets:
            evs = [ev for ev in [self.store.eventWithIdentifier_(event_id) if event_id else None] if ev is not None]
            if not evs and re.fullmatch(r"[A-Z0-9]{2}\d{1,4}", key):  # not made by tripmail, or its id is gone (Google's
                start = datetime.fromisoformat(day) - timedelta(days=1)  # sync); a train, bus or ferry has no number
                pred = self.store.predicateForEventsWithStartDate_endDate_calendars_(  # to know its event by
                    self._ns(start), self._ns(start + timedelta(days=3)), [self.cal])
                evs = [ev for ev in self.store.eventsMatchingPredicate_(pred) or [] if title_has_flight(ev.title(), key)]
            for ev in evs:
                old = str(ev.notes() or "")
                new = with_codes(old, codes)
                if new != old:
                    log(f"{'would add' if dry else 'added'} booking code(s) {[c for c in codes if c not in old]} to event {ev.title()} {day}")
                    if not dry:
                        ev.setNotes_(new)
                        self._save(ev)
                    changed += 1
        return changed

    def delete(self, event_id):
        """Delete an event (from any calendar)."""
        ev = self.store.eventWithIdentifier_(event_id)
        if ev is not None:
            ok, err = self.store.removeEvent_span_commit_error_(ev, self.EK.EKSpanThisEvent, True, None)
            if not ok:
                raise RuntimeError(f"Could not delete event {event_id}: {err}")


# --- check-in to-dos, busy blocks, trip banners ---

THINGS_CREATE = """on run argv
  set {theTitle, theNotes, y, m, d, proj, dy, dm, dd} to argv
  set dt to current date
  set day of dt to 1
  set year of dt to (y as integer)
  set month of dt to (m as integer)
  set day of dt to (d as integer)
  set due to current date
  set day of due to 1
  set year of due to (dy as integer)
  set month of due to (dm as integer)
  set day of due to (dd as integer)
  tell application "Things3"
    set td to make new to do with properties {name:theTitle, notes:theNotes}
    set project of td to project proj
    schedule td for dt
    set due date of td to due
    return id of td
  end tell
end run"""
THINGS_UPDATE = """on run argv
  set {theId, theTitle, theNotes, y, m, d, proj, dy, dm, dd} to argv
  set dt to current date
  set day of dt to 1
  set year of dt to (y as integer)
  set month of dt to (m as integer)
  set day of dt to (d as integer)
  set due to current date
  set day of due to 1
  set year of due to (dy as integer)
  set month of due to (dm as integer)
  set day of due to (dd as integer)
  tell application "Things3"
    try
      set td to to do id theId
      if status of td is open then
        set name of td to theTitle
        set notes of td to theNotes
        set project of td to project proj
        schedule td for dt
        set due date of td to due
      end if
    end try
  end tell
end run"""
THINGS_FIND = """on run argv
  tell application "Things3"
    repeat with td in to dos of project (item 2 of argv)
      if notes of td contains (item 1 of argv) then return id of td
    end repeat
  end tell
  return ""
end run"""
THINGS_CANCEL = """on run argv
  tell application "Things3"
    try
      set td to to do id (item 1 of argv)
      if status of td is open then set status of td to canceled
    end try
  end tell
end run"""

THINGS_OPEN = """on run argv
  tell application "Things3"
    set ids to id of (to dos of project (item 1 of argv) whose status is open)
    set nms to name of (to dos of project (item 1 of argv) whose status is open)
    set nts to notes of (to dos of project (item 1 of argv) whose status is open)
  end tell
  set out to ""
  repeat with i from 1 to count of ids
    set out to out & (item i of ids) & (character id 31) & (item i of nms) & (character id 31) & (item i of nts) & (character id 30)
  end repeat
  return out
end run"""
THINGS_DONE = """on run argv
  tell application "Things3"
    set td to to do id (item 1 of argv)
    if status of td is open then
      set notes of td to (notes of td) & linefeed & (item 2 of argv)
      set status of td to completed
    end if
  end tell
end run"""


class ThingsTodos:
    """Check-in and arrival-form to-dos in a Things project, through AppleScript (flightmail.app holds the Automation permission)."""

    def __init__(self, project):
        self.project = project

    def args(self, spec):
        """Title, notes, scheduled day, project and due day (spec["due"], else the scheduled day)."""
        y, m, d = spec["when"].split("-")
        dy, dm, dd = spec.get("due", spec["when"]).split("-")
        return [spec["title"], spec["notes"], y, str(int(m)), str(int(d)), self.project, dy, str(int(dm)), str(int(dd))]

    def _osa(self, script, args):
        r = subprocess.run(["osascript", "-e", script, *args], capture_output=True, text=True, timeout=60)
        if r.returncode:
            raise RuntimeError(f"Things: {r.stderr.strip()}")
        return r.stdout.strip()

    def create(self, spec):
        return self._osa(THINGS_CREATE, self.args(spec))

    def update(self, ref, spec):
        self._osa(THINGS_UPDATE, [ref] + self.args(spec))

    def remove(self, ref):  # cancel, so it stays visible in the logbook
        self._osa(THINGS_CANCEL, [ref])

    def open_todos(self):
        """[(id, title, notes)] of the project's open to-dos, yours too."""
        out = self._osa(THINGS_OPEN, [self.project])
        return [tuple((x.split("\x1f") + ["", ""])[:3]) for x in out.split("\x1e") if x.strip()]

    def complete(self, ref, note):
        """Tick a to-do off, with a line added to its notes."""
        self._osa(THINGS_DONE, [ref, note])

    def trip(self, spec, key):
        """A trip's to-do with its checklist, which AppleScript cannot make: through Things' URL scheme (adding needs
        no token), then found by key (in its notes) for its id. One whose notes have key already is kept instead."""
        found = self._osa(THINGS_FIND, [key, self.project])
        if found:
            return found
        attrs = {"title": spec["title"], "notes": spec["notes"], "when": spec["when"], "list": self.project,
                 "checklist-items": [{"type": "checklist-item", "attributes": {"title": t, "completed": done}}
                                     for t, done in spec["checklist"]]}
        if spec["deadline"]:
            attrs["deadline"] = spec["deadline"]
        data = json.dumps([{"type": "to-do", "attributes": attrs}])
        subprocess.run(["open", "-g", "things:///json?reveal=false&data=" + urllib.parse.quote(data)], check=True, timeout=30)
        for _ in range(20):
            time.sleep(1)
            found = self._osa(THINGS_FIND, [key, self.project])
            if found:
                return found
        raise RuntimeError(f"Things: the to-do {spec['title']!r} did not appear (are Things URLs on?)")


class WorkBlocks:
    """Busy blocks in the work calendar, in calsplit's style so its nightly cleanup deletes them once past."""
    TITLE, MARKER = "🛑 Vibe-busy", "[auto-split]"
    BUSY = "Busy"  # the owner's own all-day "Busy" event already blocks the day: no block then

    def __init__(self, ek, account, title):
        self.ek, self.cal = ek, ek.calendar(account, title)

    def busy_all_day(self, start, end):
        """Whether an all-day event titled BUSY in the work calendar overlaps start..end."""
        pred = self.ek.store.predicateForEventsWithStartDate_endDate_calendars_(self.ek._ns(start), self.ek._ns(end), [self.cal])
        return any(ev.isAllDay() and (ev.title() or "").strip() == self.BUSY
                   for ev in self.ek.store.eventsMatchingPredicate_(pred) or [])

    def _fill(self, ev, spec):
        start, end = (datetime.fromisoformat(t) for t in spec)
        ev.setTitle_(self.TITLE)
        ev.setStartDate_(self.ek._ns(start))
        ev.setEndDate_(self.ek._ns(end))
        ev.setNotes_(f"{self.MARKER}\ntripmail: travelling")
        ev.setAvailability_(self.ek.EK.EKEventAvailabilityBusy)
        for alarm in list(ev.alarms() or []):  # no alerts, also none the calendar adds by default
            ev.removeAlarm_(alarm)

    def create(self, spec):
        ev = self.ek.EK.EKEvent.eventWithEventStore_(self.ek.store)
        ev.setCalendar_(self.cal)
        self._fill(ev, spec)
        self.ek._save(ev)
        return ev.eventIdentifier()

    def update(self, ref, spec):
        ev = self.ek.store.eventWithIdentifier_(ref)
        if ev is not None:
            self._fill(ev, spec)
            self.ek._save(ev)

    def remove(self, ref):
        self.ek.delete(ref)


class Banners:
    """All-day trip banners in the travel calendar, free time, with the owner's usual alerts (15:00 the day before
    and 09:00 on the day); none when an all-day event of the owner already covers the trip."""
    MARK = "flightmail trip"  # its older name: in the notes of the banners made so far

    def __init__(self, ek):
        self.ek = ek

    def _days(self, spec):
        start, end = (datetime.fromisoformat(spec[k]) for k in ("start", "end"))
        return start, end

    def _fill(self, ev, spec):
        start, end = self._days(spec)
        ev.setTitle_(spec["name"])
        ev.setAllDay_(True)
        ev.setStartDate_(self.ek._ns(start))
        ev.setEndDate_(self.ek._ns(end))
        ev.setAvailability_(self.ek.EK.EKEventAvailabilityFree)
        ev.setNotes_(self.MARK)

    def create(self, spec):
        start, end = self._days(spec)
        pred = self.ek.store.predicateForEventsWithStartDate_endDate_calendars_(
            self.ek._ns(start), self.ek._ns(end + timedelta(days=1)), [self.ek.cal])
        if any(ev.isAllDay() and self.MARK not in (ev.notes() or "") for ev in self.ek.store.eventsMatchingPredicate_(pred) or []):
            log(f"banner {spec['name']} {spec['start']}: an all-day event already covers it, left alone")
            return None
        ev = self.ek.EK.EKEvent.eventWithEventStore_(self.ek.store)
        ev.setCalendar_(self.ek.cal)
        self._fill(ev, spec)
        for minutes in (-15 * 60, 9 * 60):
            ev.addAlarm_(self.ek.EK.EKAlarm.alarmWithRelativeOffset_(minutes * 60))
        self.ek._save(ev)
        return ev.eventIdentifier()

    def update(self, ref, spec):
        ev = self.ek.store.eventWithIdentifier_(ref)
        if ev is not None:
            self._fill(ev, spec)
            self.ek._save(ev)

    def remove(self, ref):
        self.ek.delete(ref)


class CarEvents:
    """A rental car's pick-up and drop-off (car_events) as events in the travel calendar: half an hour at the time the
    booking gives, in the town's zone, with an alert an hour before; all day (the time in the title) when the time
    or the zone is not known."""

    def __init__(self, ek):
        self.ek = ek

    def _fill(self, ev, spec):
        from Foundation import NSTimeZone
        ev.setTitle_(spec["title"])
        ev.setLocation_(spec["location"])
        ev.setNotes_(spec["notes"])
        if spec["time"] and spec["tz"]:
            start = datetime.fromisoformat(f"{spec['day']}T{spec['time']}").replace(tzinfo=ZoneInfo(spec["tz"]))
            ev.setAllDay_(False)
            ev.setTimeZone_(NSTimeZone.timeZoneWithName_(spec["tz"]))  # the zone first (EventKitCalendar._fill)
            ev.setStartDate_(self.ek._ns(start))
            ev.setEndDate_(self.ek._ns(start + timedelta(minutes=30)))
        else:
            day = datetime.fromisoformat(spec["day"])
            ev.setAllDay_(True)
            ev.setStartDate_(self.ek._ns(day))
            ev.setEndDate_(self.ek._ns(day))

    def create(self, spec):
        ev = self.ek.EK.EKEvent.eventWithEventStore_(self.ek.store)
        ev.setCalendar_(self.ek.cal)
        self._fill(ev, spec)
        before = -60 if spec["time"] and spec["tz"] else -9 * 60  # all day: at 15:00 the day before
        ev.addAlarm_(self.ek.EK.EKAlarm.alarmWithRelativeOffset_(before * 60))
        self.ek._save(ev)
        return ev.eventIdentifier()

    def update(self, ref, spec):
        ev = self.ek.store.eventWithIdentifier_(ref)
        if ev is not None:
            self._fill(ev, spec)
            self.ek._save(ev)

    def remove(self, ref):
        self.ek.delete(ref)


def car_events(state, places, now):
    """{"car-up:" / "car-back:" + code: spec} for the pick-up and drop-off of each coming rental car in state["stays"],
    not cancelled: title, day, time ("" when the email gives none), the town's zone, where (the desk the email names,
    else the town) and notes. No drop-off for a car whose only day is its pick-up's and whose drop-off has no time (a
    contract signed at the counter: Goldcar's)."""
    today, zone, out = now.date().isoformat(), stay_zone(state, places), {}
    for code, s in state.get("stays", {}).items():
        if s.get("what") != "car" or s.get("cancelled") or not s.get("start"):
            continue
        for key, side, verb in (("pickup", "up", "Pick up"), ("dropoff", "back", "Return")):
            at = s.get(key) or s.get("start" if side == "up" else "end") or ""
            day, clock = at[:10], at[11:16]
            if not day or day < today or side == "back" and s.get("end", s["start"]) == s["start"] and not clock:
                continue
            tz = ground.town_tz(s.get("place") or "", places) or zone(date.fromisoformat(day), "arr" if side == "up" else "dep")
            desk = s.get(key + "_at") or ""
            where = car_where(s, key)
            who = s.get("provider") or "Rental car"
            title = f"🚗 {verb} the car{f' at {clock}' if clock and not tz else ''}: {who}"
            notes = "\n".join(x for x in (f"Desk: {desk}" if desk and s.get(key + "_address") else "", f"Booking code: {code}",
                                         s.get("link") or "", "tripmail") if x)
            out[f"car-{side}:{code}"] = {"title": title, "day": day, "time": clock, "tz": tz, "location": where, "notes": notes}
    return out


def airport_desks(state, airports):
    """A rental car desk at an airport, with no street address from the email: the airport's name and town as its
    address ("Malaga Luchthaven (AGP)", or a car picked up by the airport's code: "Málaga-Costa del Sol Airport,
    Malaga"), the one sure place it is; a desk elsewhere keeps none (no guess)."""
    for s in state.get("stays", {}).values():
        if s.get("what") != "car" or s.get("cancelled"):
            continue
        for key in ("pickup", "dropoff"):
            if s.get(key + "_address"):
                continue
            desk = s.get(key + "_at") or ""
            code = re.search(r"\(([A-Z]{3})\)", desk) or re.fullmatch(r"([A-Z]{3})", s.get("place") or "")
            a = airports.get(code.group(1)) if code else None
            if a:
                s[key + "_address"] = f"{a.name}, {a.city}"


def car_where(s, key):
    """Where a rental car's pick-up ("pickup") or drop-off ("dropoff") is, for a calendar event or a map: the desk's
    street address (with the desk's name before it when it is not in it), else the desk, else the town."""
    desk, place, address = s.get(key + "_at") or "", s.get("place") or "", s.get(key + "_address") or ""
    where = desk if not place or place.lower() in desk.lower() else ", ".join(x for x in (desk, place) if x)
    return address or where


def run_car_events(state, store, places, now):
    """The car events (car_events) in step in the calendar, kept in state["car_events"]; a past one is left alone."""
    owned, desired = state.setdefault("car_events", {}), car_events(state, places, now)
    steps = plan.reconcile(desired, owned)
    for i in steps["create"]:
        owned[i] = {"ref": store.create(desired[i]), "spec": desired[i]}
    for i in steps["update"]:
        if owned[i]["ref"]:
            store.update(owned[i]["ref"], desired[i])
        owned[i]["spec"] = desired[i]
    for i in steps["remove"]:
        if owned[i]["ref"] and owned[i]["spec"]["day"] >= now.date().isoformat():
            store.remove(owned[i]["ref"])
        del owned[i]


def open_extras(cfg, cal):
    """Things, work-calendar blocks and banners; cal is the EventKitCalendar of the travel calendar."""
    return (ThingsTodos(cfg.get("things_project", "✈️ Travel")),
            WorkBlocks(cal, cfg.get("work_calendar_account", "TUe"), cfg.get("work_calendar_title", "Calendar")),
            Banners(cal))


def open_docs(cfg, dry):
    """The trip docs in Google Drive, when a folder is configured and tripmail is signed in to Google."""
    token, client = home() / "google_token.json", home() / "google_client.json"
    if not cfg.get("trip_docs_folder") or not token.exists():
        return None
    return tripdocs.TripDocs(tripdocs.Google(client, token, cfg.get("trip_docs_template")), cfg["trip_docs_folder"], log, dry, cfg.get("trip_docs_skip", []),
                              cfg.get("trip_docs_shared", []))


def local_cancel_by(s, places):
    """A Stay whose cancel_by carries the email's own UTC offset ("2027-02-15 02:59 +03:00", ZenHotels) with it in
    the town's time ("2027-02-14 15:59"), as every other cancel_by is; the time as given when the town is unknown."""
    m = re.fullmatch(r"(\d{4}-\d\d-\d\d \d\d:\d\d) ([+-]\d\d:\d\d)", s.cancel_by or "")
    if not m:
        return s
    tz = ground.town_tz(s.place or "", places)
    when = datetime.fromisoformat(f"{m.group(1).replace(' ', 'T')}{m.group(2)}")
    return stays.replace(s, cancel_by=(when.astimezone(ZoneInfo(tz)) if tz else when).strftime("%Y-%m-%d %H:%M"))


def note_stay(state, s, now):
    """Keep a booking (or mark it cancelled) in state["stays"]; bookings over for a month are forgotten."""
    reg = state.setdefault("stays", {})
    if s.kind == "booking":  # what an earlier read (or a hand) filled in stays when this read leaves it empty
        new = {k: v.isoformat() if hasattr(v, "isoformat") else v for k, v in s.__dict__.items() if k != "kind"}
        old = reg.get(s.code, {})
        reg[s.code] = {**old, **{k: v or old.get(k, v) for k, v in new.items()}}
        if not old:  # first seen now: only such bookings get a to-do to cancel them (cancel_todos)
            reg[s.code]["noted"] = now.isoformat(timespec="minutes")
        reg[s.code].pop("cancelled", None)
        named = old.get("named", {})
        if named.get("town") and reg[s.code]["place"] == named.get("from"):  # its English name (name_stays) kept
            reg[s.code]["place"] = old["place"]
            reg[s.code]["country"] = old.get("country") or reg[s.code]["country"]
    elif s.code in reg:
        reg[s.code]["cancelled"] = True
    elif s.code:  # never booked here (history() sent it to Cairn, or this state forgot it): sync_stays finds it by code
        day = lambda d: d.isoformat() if hasattr(d, "isoformat") else d
        reg[s.code] = {"what": s.what, "provider": s.provider, "code": s.code, "place": s.place or "",
                       "start": day(s.start) or "", "end": day(s.end or s.start) or now.date().isoformat(), "cancelled": True}
    oldest = (now.date() - timedelta(days=30)).isoformat()
    for code in [c for c, r in reg.items() if (r.get("end") or "9999") < oldest]:
        del reg[code]


def stay_zone(state, places):
    """zone(day, side): the time zone of the town you stay in (state["stays"]): for a departure ("dep") the stay that
    ends that day, for an arrival ("arr") the one that starts that day, else one that day falls in; "" when none.
    For a bus stop with no town in its name ('12 Test Street': ground.legs)."""
    def zone(day, side):
        d = day.isoformat()
        rows = [r for r in state.get("stays", {}).values() if r.get("what") == "stay" and not r.get("cancelled")
                and r.get("start") and r.get("end")]
        edge = [r for r in rows if r["end" if side == "dep" else "start"] == d]
        for r in edge + [r for r in rows if r["start"] <= d < r["end"]]:
            tz = ground.town_tz(r.get("place") or "", places)
            if tz:
                return tz
        return ""
    return zone


NAME_PROMPT = """A booking email from {provider} names the place of a stay ({start} to {end}) only as "{place}"{country}.
{hint}
Where is that, in English? Answer with JSON only, no other text:
{{"town": "...", "area": "...", "country": "..."}}
town: the city or town as travellers name it in English; for a district of a big city, the city ("Hong Kong", not
"Mong Kok"; "Tokyo", not "Shinjuku");
area: that district or neighbourhood in English when the place is one, else "";
country: the country or territory in English ("Hong Kong", "Japan").
A name may be misspelt or written with a variant character. If you are not sure where it is, answer {{}}."""


def name_stays(state, ask, dry=False):
    """A coming stay whose place the email names only in another script ("北角", a host's name for North Point in
    Hong Kong, which neither the Today page's reader nor Cairn's map can place: it put the bed at the airport) gets its
    English town and country from Claude, once (state["stays"][code]["named"] keeps the answer, and note_stay keeps
    the name when the same email is read again). Nothing when Claude is not sure."""
    import stays as stays_mod
    for s in state.get("stays", {}).values():
        place = s.get("place") or ""
        if s.get("cancelled") or not place or stays_mod.LATIN.search(place) or "named" in s:
            continue
        if dry:
            log(f"would ask Claude where stay {place} {s.get('start')} is")
            continue
        country = f", {s['country']}" if s.get("country") else ""
        try:
            text = ask(NAME_PROMPT.format(provider=s.get("provider") or "a booking site", place=place, country=country,
                                          start=s.get("start"), end=s.get("end"), hint=s.get("hint") or ""))
            data = json.loads(text[text.index("{"):text.rindex("}") + 1])
        except Exception as e:  # asked again next run
            log(f"no English name for stay {place}: {e!r}")
            continue
        one = lambda k: " ".join(str(data.get(k) or "").split())  # noqa: E731
        town, area, land = one("town"), one("area"), one("country")
        s["named"] = {"from": place}
        if not stays_mod.LATIN.search(town):
            log(f"Claude does not know where stay {place} is")
            continue
        s["named"].update(town=town, area=area, country=land)
        s["place"] = town
        s["country"] = s.get("country") or land
        log(f"stay {place} {s.get('start')} is in {', '.join(x for x in (area, town, land) if x)}")


def claude_asker(cfg, sec, dry=False):
    """ask(prompt, tools=()): Claude's answer, with how it went kept for Cairn's health page (a login that ran out
    went unseen for weeks)."""
    claude = cfg.get("claude_path") or shutil.which("claude") or str(Path.home() / ".local/bin/claude")
    model = cfg.get("suggestions_model", "sonnet")
    jobs = tripmail_jobs(cfg, dry)

    def ask(prompt, tools=()):
        what = "Trip-doc suggestions by Claude (tripmail)"
        try:
            out = tripdocs.ask_claude(prompt, claude, model, token=sec.get("claude_token", ""), tools=tools)
        except Exception as e:
            jobs.mark("suggestions", what, e, fix_for(e))
            raise
        jobs.mark("suggestions", what)
        return out
    return ask


STAY_FIELDS = ("code", "what", "provider", "place", "country", "start", "end", "type", "price", "hotel")
# sent only when the email said them, so a stay read before is not sent again for nothing


def sync_stays(state, con, dry=False):
    """Cairn's copy of each hotel, Airbnb and rental car in state["stays"], for its map; Cairn keeps them after
    tripmail forgets them. New and changed ones are posted, cancelled ones deleted; each remembers what was sent.
    A cancelled booking this state never sent (history() sent it, or an earlier state did) is found in Cairn by its code."""
    in_cairn = None  # Cairn's stays by booking code, asked once and only when needed
    for s in state.get("stays", {}).values():
        sent = s.get("contrail")
        if s.get("cancelled"):
            if sent is None:
                if in_cairn is None:
                    in_cairn = {t.get("code"): t["id"] for t in con.stays() if t.get("code")}
                sent = [in_cairn.get(s["code"]), "cancelled"]
            if sent[0]:  # not one Cairn kept out (no id)
                log(f"{'would delete' if dry else 'delete'} Cairn stay {s['place']} {s['start']} (cancelled)")
                if not dry:
                    con.delete(f"stays/{sent[0]}")
            if not dry:
                s["contrail"] = [None, "cancelled"]  # done: not asked again
            continue
        body = {k: s.get(k) or "" for k in STAY_FIELDS}
        for k in ("address", "paid", "cancel_by", "pickup", "dropoff", "pickup_at", "dropoff_at", "pickup_address",
                  "dropoff_address"):  # only when known: the
            # stays sent without one are not all sent again
            if s.get(k):
                body[k] = s[k]
        signature = json.dumps(body, sort_keys=True)
        if sent and sent[1] == signature:
            continue
        log(f"{'would send' if dry else 'send'} Cairn stay {s['what']} {s['place']} {s['start']}..{s['end']}")
        if not dry:
            answer = con.add_stay(body)  # {"ignored": ...} without an id: you deleted it in Cairn, or it is a car's
            if "id" not in answer:      # counter contract; remembered all the same, so it is not sent again
                log(f"Cairn kept stay {s['place']} {s['start']} out: {answer.get('ignored') or answer}")
            s["contrail"] = [answer.get("id"), signature]


def sync_airport_nights(state, con, airports, dry=False):
    """The nights at an airport (state["airport_nights"], from the trip docs) as Cairn stays, with where to sleep there
    for its Today page: each sent once and when it changes; a gone one (a bed booked, the flight gone) deleted."""
    import airportnight
    items = state.get("airport_nights", {})
    for key, it in list(items.items()):
        sent = it.get("contrail")
        if it.get("gone"):
            if sent and sent[0]:
                log(f"{'would delete' if dry else 'delete'} Cairn's night at {it['airport']} on {it['night']}")
                if not dry:
                    con.delete(f"stays/{sent[0]}")
            if not dry:
                del items[key]
            continue
        body = airportnight.cairn_stay(it, airports)
        signature = json.dumps(body, sort_keys=True)
        if sent and sent[1] == signature:
            continue
        log(f"{'would send' if dry else 'send'} Cairn the night at {it['airport']} on {it['night']}")
        if not dry:
            answer = con.add_stay(body)
            it["contrail"] = [answer.get("id"), signature]


def sync_codes(state, con, today):
    """The booking codes of the coming flights, trains, buses and ferries tripmail put in Cairn, for its Today page: each
    sent once, and again when it changes (an e-ticket's code after the booking's). Cairn's own (from a boarding pass)
    stays."""
    codes = {(key, day): c for _, key, day, c in code_targets(state, today)}
    for e in state.get("legs", []):
        booking = ", ".join(codes.get((e["flight"], (e.get("dep_local") or "")[:10]), []))
        if e.get("contrail_id") and booking and booking != e.get("booking_sent"):
            con.set_booking(e["contrail_id"], booking, e.get("booking_sent", ""))
            e["booking_sent"] = booking


def _ahead(kind, spec, now):
    if kind == "todos":  # until it is due: a booking cancelled after its to-do's day still takes the to-do away
        return max(spec["when"], spec.get("due", "")) >= now.date().isoformat()
    if kind == "blocks":
        return datetime.fromisoformat(spec[0]) > now.astimezone()
    return spec["end"] >= now.date().isoformat()


def entry_todos(flights, airports, now, home=()):
    """{"entry:" + flight id: spec}: a to-do for each coming flight into a country that wants an online form before
    arrival (entry.FORMS), not into the home country."""
    import entry
    home_countries = {airports[c].country for c in home if c in airports}
    legs = [{**r, "id": k, "dep_country": airports[r["dep"]].country, "arr_country": airports[r["arr"]].country}
            for k, r in flights.items()]
    return {"entry:" + r["id"]: entry.todo(c, r, airports[r["arr"]].city, now) for c, r in entry.entries(legs)
            if c not in home_countries and datetime.fromisoformat(r["arr_local"]) > now}


def merge_rides(state):
    """The same train, bus or ferry read twice from two emails of one booking (the agency's and the operator's, each
    naming the stops its own way): same mode, same departure minute, a booking code in common. The one tripmail made
    events for stays (else the one with more codes, then the longer name); the others are forgotten, so the doc's row
    of a forgotten one is emptied."""
    ground, made = state.get("ground", {}), {e["flight"] + "@" + e["dep_local"] for e in state.get("legs", [])}
    for k in sorted(ground):
        r = ground.get(k)
        if not r:
            continue
        twins = [j for j, x in ground.items() if x.get("mode") == r.get("mode") and x["dep_local"][:16] == r["dep_local"][:16]
                 and set(x.get("codes") or []) & set(r.get("codes") or [])]
        if len(twins) > 1:
            keep = max(twins, key=lambda j: (j in made, len(ground[j].get("codes") or []), len(j)))
            for j in twins:
                if j != keep:
                    log(f"{j} is {keep} again: forgotten")
                    del ground[j]


def ride_ends(state, con, now):
    """Where each coming train, bus or ferry leaves and arrives ([lat, lon, lat, lon] in state["ground"][id]["ends"]),
    as Cairn placed them, for telling which towns a ride whose email gives addresses goes between."""
    ground = state.get("ground", {})
    need = [r for r in ground.values() if not r.get("ends") and r["dep_local"][:10] >= now.date().isoformat()]
    if not need:
        return
    placed = con.ground_ends()
    for r in need:
        ends = placed.get((r.get("mode"), r["dep_local"][:16]))
        if ends:
            r["ends"] = ends


BUY = re.compile(r"(?i)^\s*(?:buy|book|get|order)\b.*?\b(tickets?|bus|train|ferry|boat|flights?|plane)\b(?:\s+(?:for|from))?"
                 r"\s+(?:the\s+)?(?:(bus|train|ferry|boat|flight|plane)\s+)?(?:from\s+)?(.+?)\s+(?:to|-|–|→)\s+(.+?)\s*$")


def bought(title, notes, today):
    """(mode or "", from, to, day or None) of a to-do of yours to buy a ticket ("buy ticket for bus Quy Nhon to Hoi An",
    "book train Vientiane to Luang Prabang for 20.12"), else None. The day from a date= in its notes (a search link),
    else from the title."""
    m = BUY.match(title)
    if not m:
        return None
    kind = (m.group(2) or m.group(1)).lower()
    mode = {"boat": "ferry", "plane": "flight", "flights": "flight", "ticket": "", "tickets": ""}.get(kind, kind)
    a, b = m.group(3), re.sub(r"\s+(?:for|on|at|by)\s+.*$|\s+\d.*$", "", m.group(4))
    day = None
    d = re.search(r"\bdate=(\d{4}-\d\d-\d\d)", notes or "")
    if d:
        day = date.fromisoformat(d.group(1))
    else:
        d = re.search(r"\b(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\b", title)
        if d:
            y = int(d.group(3)) if d.group(3) else today.year
            day = date(y + 2000 if y < 100 else y, int(d.group(2)), int(d.group(1)))
            if not d.group(3) and day < today - timedelta(days=60):
                day = date(day.year + 1, day.month, day.day)
    return mode, a.strip(), b.strip(), day


def tick_bought(state, things, airports, where, now):
    """Tick off your to-dos to buy a ticket (bought) once its booking is here: a coming flight, train, bus or ferry
    between those towns (by name, or for a ride whose email gives addresses, within 25 km of them) on that day, or the
    only one between them in the next 120 days when the to-do names no day. Its notes get the booking."""
    import ground as groundmod
    today = now.date()
    rides = [dict(r, mode=r.get("mode") or "bus") for r in state.get("ground", {}).values()]
    flights = [dict(r, mode="flight") for r in state.get("seen", {}).values() if r.get("dep") in airports and r.get("arr") in airports]
    norm = lambda s: re.sub(r"[^a-z]", "", ground._norm(s.replace("Đ", "D").replace("đ", "d")))  # noqa: E731

    def near(name, spot, label, km):
        p = where(name) if where else None
        n, lab = norm(name), norm(label)
        return bool(n and lab and (n in lab or lab in n)) or bool(p and spot and groundmod.km_apart(p, spot) <= km)

    def between(x, a, b):
        if x["mode"] == "flight":
            da, db = airports[x["dep"]], airports[x["arr"]]
            return near(a, (da.lat, da.lon), da.city, 50) and near(b, (db.lat, db.lon), db.city, 50)
        e = x.get("ends") or []
        return near(a, tuple(e[:2]) if e else None, x["dep"], 25) and near(b, tuple(e[2:]) if e else None, x["arr"], 25)

    for ref, title, notes in things.open_todos():
        want = bought(title, notes, today)
        if not want:
            continue
        mode, a, b, day = want
        found = [x for x in rides + flights if x["dep_local"][:10] >= today.isoformat() and (not mode or x["mode"] == mode)
                 and (x["dep_local"][:10] == day.isoformat() if day else x["dep_local"][:10] <= (today + timedelta(days=120)).isoformat())
                 and between(x, a, b)]
        if len(found) != 1 and not (day and found):
            continue
        x = min(found, key=lambda x: x["dep_local"])
        when = datetime.fromisoformat(x["dep_local"])
        code = plan.booking(x) if x.get("codes") else ""
        what = x["flight"] if x["mode"] == "flight" else f"{x['dep']} → {x['arr']}"
        things.complete(ref, f"Booked: {what}, {when:%-d.%-m.%Y %H:%M}" + (f", booking {code}" if code else "") + " (tripmail)")
        log(f"to-do {title!r} ticked off: {what} {when:%Y-%m-%d %H:%M} is booked")


def look_up_landings(state, con, cache, limit, airports, now):
    """Actual times of the flights that landed lately (claims.due_lookups), into state["actual"] by flight id; at most
    `limit` AeroDataBox lookups a month, with enrich's (cache)."""
    import claims
    month = now.strftime("%Y-%m")
    if cache.get("month") != month:
        cache["month"], cache["count"] = month, 0
    seen, actual = state.get("seen", {}), state.setdefault("actual", {})
    for k in [k for k in actual if k not in seen]:  # gone from seen (a month after): forgotten too
        del actual[k]
    for k in claims.due_lookups(seen, actual, airports, now):
        if cache["count"] >= limit:
            break
        cache["count"] += 1
        r = seen[k]
        actual[k] = claims.record(con.actual(r["flight"], date.fromisoformat(r["dep_local"][:10])), actual.get(k, {}), now)
        log(f"{r['flight']} {r['dep_local'][:10]}: {actual[k]}")


def add_tracks(state, tracks, airports, now):
    """Takeoffs and landings the ADS-B watcher saw (watch.py, tracks.json) into state["actual"], for a flight
    AeroDataBox has been asked about and gave no landing for: its times are local at each airport, and once landed the
    flight is not asked about again."""
    import watch
    actual, seen = state.get("actual", {}), state.get("seen", {})
    for k, t in tracks.items():
        a, r = actual.get(k), seen.get(k)
        if not a or not r or a.get("arr") or not t.get("landed") or r.get("dep") not in airports or r.get("arr") not in airports:
            continue
        local = lambda x, ap: datetime.fromisoformat(x).astimezone(ZoneInfo(airports[ap].tz)).strftime("%Y-%m-%dT%H:%M") if x else ""
        a.update({"dep": a.get("dep") or local(t.get("off"), r["dep"]), "arr": local(t.get("on"), r["arr"]),
                  "arr_kind": "runway", "source": "ADS-B", "final": True})
        a.setdefault("found", now.date().isoformat())
        if a.get("status") in ("", "Unknown", None):
            a["status"] = "Arrived"
        log(f"{r['flight']} {r['dep_local'][:10]} flown by ADS-B: {a['dep'] or '?'} - {a['arr']}")


def flown_targets(state):
    """[(leg entry, Leg with the times flown, note)] for flights that have landed whose times flown (state["actual"]:
    AeroDataBox's, else the ADS-B watcher's) are not yet in their event and in Cairn. The departure stays the
    timetable's when only the landing is known."""
    actual, seen, out = state.get("actual", {}), state.get("seen", {}), []
    for e in state.get("legs", []):
        k = f"{e['flight']}@{(e.get('dep_local') or '')[:10]}"
        a, r = actual.get(k), seen.get(k)
        if not a or not r or not a.get("arr") or not (a.get("final") or a.get("found")) or r.get("dep_local") != e.get("dep_local"):
            continue
        dep, arr = a.get("dep") or e["dep_local"][:16], a["arr"]
        if e.get("flown") == [dep, arr] or arr <= dep:
            continue
        leg = Leg(e["flight"], e["dep"], e["arr"], datetime.fromisoformat(dep), datetime.fromisoformat(arr), tuple(e.get("codes") or ()))
        how = "ADS-B" if a.get("source") == "ADS-B" else "AeroDataBox"
        where = "on the runway" if a.get("arr_kind") == "runway" else "at the gate"
        note = f"Flown: {dep[11:16]} - {arr[11:16]} ({where}, {how})" if a.get("dep") else f"Landed: {arr[11:16]} ({where}, {how})"
        out.append((e, leg, note))
    return out


def apply_flown(state, cal, con, airports):
    """The times flown into each flight's event (tripmail's own) and its Cairn flight (departure and duration)."""
    for e, leg, note in flown_targets(state):
        if e.get("event_id"):
            cal.update(e["event_id"], leg, note)
        if e.get("contrail_id"):
            dep, arr = leg.instants(airports)
            con.flown(e["contrail_id"], leg, int((arr - dep).total_seconds() // 60))
        e["flown"] = [f"{leg.dep_local:%Y-%m-%dT%H:%M}", f"{leg.arr_local:%Y-%m-%dT%H:%M}"]


def double_todos(state, now):
    """{"double:" + the two codes: spec}: a to-do for two bookings (state["stays"], not cancelled) that share a night
    still ahead: one to cancel (two bookings of one hotel are two rooms: none). Scheduled two days before the first of them stops being free to cancel (cancel_by, in
    the property's time) and due that day; without such a day, today and due the day before the first night."""
    today = now.date().isoformat()
    rows = sorted((r for r in state.get("stays", {}).values() if r.get("what") == "stay" and not r.get("cancelled")
                   and r.get("code") and r.get("start") and (r.get("end") or "") > max(r["start"], today)),
                  key=lambda r: (r["start"], r["code"]))
    name = lambda r: r.get("hotel") or " ".join(x for x in (r.get("type"), "in", r.get("place")) if x) or r.get("provider") or "a stay"
    same = lambda s: re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKD", s).lower())
    out = {}
    for i, a in enumerate(rows):
        for b in rows[i + 1:]:
            first, last = max(a["start"], b["start"], today), min(a["end"], b["end"])
            if first >= last or (a.get("hotel") and same(a["hotel"]) == same(b.get("hotel") or "")):
                continue  # no night shared, or two rooms of one hotel
            free = sorted((r for r in (a, b) if re.match(r"\d{4}-", r.get("cancel_by") or "") and r["cancel_by"][:10] >= today),
                          key=lambda r: r["cancel_by"])
            due = free[0]["cancel_by"][:10] if free else max(today, (date.fromisoformat(first) - timedelta(days=1)).isoformat())
            when = max(today, (date.fromisoformat(due) - timedelta(days=2)).isoformat())
            lines = [f"{name(r)} ({r.get('provider') or 'booked'}, {r['start']} to {r['end']}"
                     + (f", {r['price']}" if r.get("price") else "")
                     + (f"; free to cancel until {r['cancel_by']}" if re.match(r"\d{4}-", r.get("cancel_by") or "") else
                        "; not free to cancel" if r.get("cancel_by") == "no" else "") + ")"
                     + (f"\n{r['link']}" if r.get("link") else "") for r in (a, b)]
            out[f"double:{a['code']}+{b['code']}"] = {
                "title": f"cancel one of two bookings for {max(a['start'], b['start'])}" + (f" in {a['place']}" if a.get("place") and a.get("place") == b.get("place") else ""),
                "when": when, "due": due, "notes": "Two bookings share a night:\n" + "\n".join(lines)}
    return out


def cancel_deadline(cancel_by):
    """The day a to-do to cancel is due, from "YYYY-MM-DD HH:MM" when it stops being free: that day when it is free
    until 23:59, else the day before (your way of keeping them)."""
    day = date.fromisoformat(cancel_by[:10])
    return (day if cancel_by[11:16] == "23:59" else day - timedelta(days=1)).isoformat()


def cancel_todos(state, now):
    """{"cancel:" + code: spec}: "cancel flat in Faro" (the stay's type, "car" for a rental car; "flat 2 in Faro" for
    a second one) for each booking first seen since this came in (its "noted" stamp), not cancelled, not yet begun,
    free to cancel: due on the day free cancellation ends (cancel_deadline; for a car with no such day, its pick-up,
    which rental desks keep free until then), scheduled the day before; the booking's link in its notes. A booking
    that cannot be cancelled for free ("no") gets none, nor one whose deadline is past."""
    today = now.date().isoformat()
    rows = sorted((r for r in state.get("stays", {}).values() if r.get("noted") and not r.get("cancelled") and r.get("code")
                   and r.get("what") in ("stay", "car") and (r.get("start") or "") > today and r.get("cancel_by") != "no"),
                  key=lambda r: (r["noted"], r["code"]))
    out, used = {}, {}
    for r in rows:
        free = r.get("cancel_by") or ""
        if not re.match(r"\d{4}-\d\d-\d\d", free):
            free = (r.get("pickup") or "") if r["what"] == "car" else ""
        checked = bool(r.get("cancel_by"))
        if not re.match(r"\d{4}-\d\d-\d\d", free):  # no deadline known: the day before the first night
            free, checked = r["start"] + " 00:00", False
        due = cancel_deadline(free)
        if due < today:
            continue
        kind = "car" if r["what"] == "car" else (r.get("type") or "booking").lower()
        base = (kind, r.get("place") or r.get("provider") or "")
        used[base] = used.get(base, 0) + 1
        title = f"cancel {kind}" + (f" {used[base]}" if used[base] > 1 else "") + (f" in {base[1]}" if base[1] else "")
        when = max(today, (date.fromisoformat(due) - timedelta(days=1)).isoformat())
        lines = [r.get("link") or "",
                 f"{r.get('hotel') or r.get('provider') or ''}, {r['start']} to {r.get('end') or r['start']}. Booking code: {r['code']}".lstrip(", "),
                 f"Free to cancel until {free}." if checked else "When free cancellation ends was not in the email: check it."]
        out["cancel:" + r["code"]] = {"title": title, "when": when, "due": due, "notes": "\n".join(x for x in lines if x),
                                      "code": r["code"], "link": r.get("link") or "", "provider": r.get("provider") or ""}
    return out


def yours_already(spec, todos):
    """Whether one of your open to-dos [(id, title, notes)] is this cancel to-do already: the same title, the booking's
    code or link in its notes, or "cancel … in <the town>" with the booking site in its notes ("cancel hotel in San
    Diego" with a zenhotels.com link, for a ZenHotels hostel there)."""
    flat = lambda x: re.sub(r"[^a-z0-9]", "", (x or "").lower())
    town = re.search(r" in (.+)$", spec["title"])
    for _, title, notes in todos:
        t = title.strip().lower()
        if t == spec["title"].lower() or spec["code"] in (notes or "") or (spec["link"] and spec["link"] in (notes or "")):
            return True
        if town and spec.get("provider") and t.startswith("cancel ") and t.endswith(" in " + town.group(1).lower()) \
                and flat(spec["provider"]) in flat(notes):
            return True
    return False


def claim_todos(state, airports, carriers, airlines):
    """{"claim:..." : spec}: a to-do for each journey (or flight leaving Vietnam) that gives a right to compensation
    (claims.py), scheduled the day its landing was known. The time first booked comes from the leg tripmail made."""
    import claims
    first = {(e["flight"], e.get("dep_local")): e for e in state.get("legs", []) if e.get("was")}
    actual = state.get("actual", {})
    flights = []
    for k, r in state.get("seen", {}).items():
        if k in actual:
            e = first.get((r["flight"], r["dep_local"]), {})
            flights.append({**r, "id": k, **{x: e[x] for x in ("was", "was_arr", "was_at") if e.get(x)}})
    out = {}
    for i, c in claims.claims(flights, actual, airports, carriers).items():
        a = actual.get(c["flights"][-1]["id"], {})
        out[i] = claims.todo({**c, "airline": a.get("airline", "")}, airports, airlines, date.fromisoformat(a["found"]))
    return out


def run_extras(state, todos, blocks, banners, airports, now, home, work_tz="Europe/Amsterdam", forms=True, claimed=None):
    """Keep a check-in to-do per journey of a booking (before its first flight) in state["seen"], an arrival-form
    to-do per flight into a country that wants one (entry.py), the compensation to-dos in claimed, a busy block per future flight or ground leg
    (state["ground"]) in working hours on a day without an all-day "Busy" event, a to-do for two bookings that share a night
    (double_todos), and a banner per trip, in step. Items that are past are forgotten, never changed."""
    seen, ground = state.setdefault("seen", {}), state.setdefault("ground", {})
    oldest = (now.date() - timedelta(days=30)).isoformat()
    for reg in (seen, ground):
        for k in [k for k, r in reg.items() if r["arr_local"][:10] < oldest]:
            del reg[k]
    known = {k: r for k, r in seen.items() if r["dep"] in airports and r["arr"] in airports}
    future = {k: r for k, r in known.items() if datetime.fromisoformat(r["dep_local"]) > now}
    rides = {**future, **{"ground:" + k: r for k, r in ground.items() if datetime.fromisoformat(r["dep_local"]) > now}}
    todos_wanted = {k: plan.todo(r, airports, now) for k, r in plan.first_of_bookings(known).items() if k in future}
    if forms:
        todos_wanted.update(entry_todos(known, airports, now, home))
    todos_wanted.update(claimed or {})
    todos_wanted.update(double_todos(state, now))
    cancels = cancel_todos(state, now)
    todos_wanted.update(cancels)
    want = {"todos": todos_wanted,
            "blocks": {k: [t.isoformat() for t in b] for k, r in rides.items()
                       for b in [plan.block(r, airports)] if plan.in_work_hours(*b, work_tz) and not blocks.busy_all_day(*b)},
            "banners": {t["id"]: t for t in plan.trips(list(known.values()), home, airports)
                        if t["end"] >= now.date().isoformat()}}
    for kind, store in (("todos", todos), ("blocks", blocks), ("banners", banners)):
        owned, desired = state.setdefault(kind, {}), want[kind]
        steps = plan.reconcile(desired, owned)
        mine = None
        for i in steps["create"]:
            if kind == "todos" and i in cancels:  # one you made yourself stays yours: never changed or cancelled here
                mine = todos.open_todos() if mine is None else mine
                if yours_already(desired[i], mine):
                    owned[i] = {"ref": None, "spec": desired[i]}
                    continue
            owned[i] = {"ref": store.create(desired[i]), "spec": desired[i]}
        for i in steps["update"]:
            if owned[i]["ref"]:
                store.update(owned[i]["ref"], desired[i])
            owned[i]["spec"] = desired[i]
        for i in steps["remove"]:
            if owned[i]["ref"] and _ahead(kind, owned[i]["spec"], now):
                store.remove(owned[i]["ref"])
            del owned[i]


def trip_todos(state, created, things, now):
    """A "trip to Faro" to-do (plan.trip_todo) for each doc this run made, linking it, once; state["docs"]["todos"]
    keeps them."""
    reg = state.setdefault("docs", {}).setdefault("todos", {})
    done = state["docs"].get("done", {})
    for doc_id, title in created.items():
        specs = [d["spec"] for d in done.values() if d["doc"] == doc_id]
        if doc_id in reg or not specs:
            continue
        booked = {s["what"] if s.get("mode", "flight") == "flight" else s["mode"] for s in specs}
        link = f"https://docs.google.com/document/d/{doc_id}/edit"
        name = re.sub(r"\s+\d{4}(?:\s+\d+)?$", "", title)  # "Portugal 2026 2" -> "Portugal"
        spec = plan.trip_todo(name, link, min(s["start"] for s in specs), booked, now)
        reg[doc_id] = {"ref": things.trip(spec, doc_id), "spec": spec}


# --- Cairn (HTTP API on mini) ---

class CairnHTTP:
    def __init__(self, url, airports, airlines):
        self.url, self.airports, self.airlines, self._flights = url.rstrip("/"), airports, airlines, None

    def _call(self, method, path, body=None):
        req = urllib.request.Request(self.url + path, json.dumps(body).encode() if body is not None else None,
                                     method=method, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read() or b"null")

    def _payload(self, leg):
        dep, arr = leg.instants(self.airports)
        minutes = int((arr - dep).total_seconds() // 60)
        return {"date": f"{leg.dep_local:%Y-%m-%d %H:%M:%S}", "from": leg.dep, "to": leg.arr, "flight_number": leg.flight,
                "airline": (self.airlines.get(leg.flight[:2]) or ("", ""))[1], "duration": f"{minutes // 60:02d}:{minutes % 60:02d}",
                "seat": "", "seat_type": "", "class": "", "reason": "", "plane": "", "registration": "", "trip": "", "note": ""}

    def has_flight(self, flight, dep, arr, day):
        """Same day and same route, or same day and same flight number: older imports spell numbers differently."""
        if self._flights is None:
            self._flights = self._call("GET", "/api/flights")
        return any((f.get("date") or "")[:10] == day.isoformat()
                   and ((f.get("from"), f.get("to")) == (dep, arr) or f.get("flight_number") == flight) for f in self._flights)

    def lookup(self, flight, day):
        """Airports and scheduled local times from AeroDataBox through Cairn; None when unknown or unavailable."""
        try:
            r = self._call("POST", "/api/flights/lookup", {"flight_number": flight, "date": day.isoformat()})
            dep = datetime.fromisoformat(r["departure_time"]).replace(tzinfo=None)
            arr = datetime.fromisoformat(r["arrival_time"]).replace(tzinfo=None)
        except (urllib.error.URLError, KeyError, TypeError, ValueError) as e:
            log(f"lookup {flight} {day}: {e!r}")
            return None
        return Leg(flight, r.get("from", ""), r.get("to", ""), dep, arr) if r.get("from") and r.get("to") else None

    def actual(self, flight, day):
        """What AeroDataBox knows of a flight that has been: {status, dep, arr, arr_kind ("gate" or "runway"), airline}
        (local times "YYYY-MM-DDTHH:MM", "" when unknown), or None."""
        try:
            r = self._call("POST", "/api/flights/lookup", {"flight_number": flight, "date": day.isoformat()})
        except (urllib.error.URLError, ValueError) as e:
            log(f"actual times of {flight} {day}: {e!r}")
            return None
        return {"status": r.get("status", ""), "dep": r.get("departure_actual", ""), "arr": r.get("arrival_actual", ""),
                "arr_kind": r.get("arrival_actual_kind", ""), "airline": r.get("airline", "")}

    def flown(self, cid, leg, minutes):
        """A flight's departure and duration as flown."""
        try:
            self._call("PUT", self._path(cid), {"date": f"{leg.dep_local:%Y-%m-%d %H:%M:%S}",
                                                "duration": f"{minutes // 60:02d}:{minutes % 60:02d}"})
        except urllib.error.HTTPError as e:
            if e.code != 404:  # deleted by hand
                raise
        self._flights = None

    def ground_ends(self):
        """{(mode, "YYYY-MM-DDTHH:MM"): [lat, lon, lat, lon]} of the trains, buses and ferries Cairn has placed."""
        out = {}
        for g in self._call("GET", "/api/ground") or []:
            ends = [g.get(k) for k in ("from_lat", "from_lon", "to_lat", "to_lon")]
            if all(isinstance(x, (int, float)) for x in ends) and g.get("date"):
                out[(g.get("mode"), g["date"][:16].replace(" ", "T"))] = ends
        return out

    def _ground(self, leg):
        dep, arr = leg.instants(self.airports)
        minutes = int((arr - dep).total_seconds() // 60)
        return {"date": f"{leg.dep_local:%Y-%m-%d %H:%M:%S}", "arrival": f"{leg.arr_local:%Y-%m-%d %H:%M:%S}",
                "mode": leg.mode, "service": leg.flight, "from": leg.dep, "to": leg.arr,
                "duration": f"{minutes // 60:02d}:{minutes % 60:02d}", "source": "flightmail"}  # its older name: what Cairn knows these by

    @staticmethod
    def _path(cid):
        """Cairn ids of ground trips and stays are kept as "ground/12" and "stays/3", of flights as plain numbers."""
        return f"/api/{cid}" if "/" in str(cid) else f"/api/flights/{cid}"

    def add(self, leg, event_id=None):
        if leg.mode != "flight":  # Cairn keeps one trip per departure minute and mode: posting it again updates it
            trip = {**self._ground(leg), **({"event_id": event_id} if event_id else {})}
            return f"ground/{self._call('POST', '/api/ground', trip)['id']}"
        f = self._call("POST", "/api/flights", self._payload(leg))
        self._flights = None
        return f["id"]

    def update(self, cid, leg, was=""):
        """was: a rescheduled flight's departure as first booked ("" when it keeps it), for the Today page."""
        body = self._ground(leg) if leg.mode != "flight" else {**self._payload(leg), "rescheduled_from": was.replace("T", " ")[:16]}
        self._call("PUT", self._path(cid), body)
        self._flights = None

    def set_booking(self, cid, booking, before=""):
        """The booking code of a flight or ride, unless Cairn has one tripmail did not send (`before`: what it sent)."""
        if "/" not in str(cid):
            if self._flights is None:
                self._flights = self._call("GET", "/api/flights")
            has = next((f.get("booking") or "" for f in self._flights if f.get("id") == cid), None)
            if has is None or has not in ("", before):
                return
        try:
            self._call("PUT", self._path(cid), {"booking": booking})
        except urllib.error.HTTPError as e:
            if e.code != 404:  # deleted by hand
                raise

    def delete(self, cid):
        try:
            self._call("DELETE", self._path(cid))
        except urllib.error.HTTPError as e:
            if e.code != 404:  # already deleted by hand
                raise
        self._flights = None

    def add_stay(self, stay):
        """Cairn adds the stay, or updates the one with the same booking code."""
        return self._call("POST", "/api/stays", stay)

    def stays(self):
        """Cairn's hotels, Airbnbs and rental cars."""
        return self._call("GET", "/api/stays") or []

    def been_before(self, names, start, end, home=(), km=NEAR_KM):
        """Where the user was near the trip's places (names, as the doc has them) before it began, as text for the
        suggestions: per place the towns within km that Cairn has them in, with their days, visits, years and what
        they did there (activities by kind, climbs ridden); and what they would still like to do there: the famous
        climbs not ridden yet, the places saved in Cairn's wish list. A name is the town of that name nearest to where the
        trip's flights land (Cairn's flights of its days), else the biggest; none near a home airport."""
        q = urllib.parse.quote
        ports = self._call("GET", "/api/airports") or {}
        days = (start.isoformat(), end.isoformat())
        arrivals = [f["to"] for f in self._call("GET", "/api/flights") or [] if days[0] <= (f.get("date") or "")[:10] <= days[1]
                    and f.get("to") not in home]
        land = [(a["lat"], a["lon"]) for a in (ports.get(c) for c in arrivals) if a and a.get("lat") is not None]
        homes = [(a["lat"], a["lon"]) for a in (ports.get(c) for c in home) if a and a.get("lat") is not None]
        anchors = []
        for name in names:
            found = self._call("GET", "/api/towns?q=" + q(re.split(r"\s[-–—(]", name)[0].strip())) or []
            town = min(found, key=lambda t: min(_km(t, p) for p in land)) if land and found else (found or [None])[0]
            if not town or land and min(_km(town, p) for p in land) > 300 or any(_km(town, h) < km for h in homes):
                continue
            if not any(_km(town, (a["lat"], a["lon"])) < km / 2 for a in anchors):
                anchors.append(town)
        for code in arrivals:  # and where the flights land, for an island or a region named after one of its towns
            port = ports.get(code) or {}
            town = {"name": port.get("city") or code, "lat": port.get("lat"), "lon": port.get("lon")}
            if town["lat"] is not None and not any(_km(town, (a["lat"], a["lon"])) < km / 2 for a in anchors):
                anchors.append(town)
        if not anchors:
            return ""
        before = f"{start - timedelta(days=1):%Y-%m-%d}"
        cities = self._call("GET", f"/api/cities?to={before}") or []
        climbs = [c for c in self._call("GET", "/api/climbs") or [] if c.get("lat") is not None]
        ridden = [c for c in climbs if c.get("times") and (c.get("first") or "") <= before]
        saved = [p for p in (self._call("GET", "/api/wishlist") or {}).get("saved") or [] if p.get("lat") is not None]
        out = []
        for a in anchors:
            near = sorted((c for c in cities if _km(a, (c["lat"], c["lon"])) <= km), key=lambda c: (-c["days"], c["name"]))[:12]
            rode = [c for c in ridden if _km(a, (c["lat"], c["lon"])) <= km]
            ahead = sorted((c for c in climbs if not c.get("times") and _km(a, (c["lat"], c["lon"])) <= km),
                           key=lambda c: -(c.get("ele") or 0))[:5]
            wish = [p for p in saved if _km(a, (p["lat"], p["lon"])) <= km][:8]
            more = (f" Famous climbs I have not ridden: " + ", ".join(c["name"] + (f" ({c['ele']:,} m)" if c.get("ele") else "")
                                                                     for c in ahead) + "." if ahead else "") + \
                   (" Places I saved to go to: " + ", ".join(p.get("name") or "a saved place" for p in wish) + "." if wish else "")
            if not near and not rode:
                out.append(f"- Around {a['name']}: never been.{more}")
                continue
            towns = []
            for c in near:
                did = self._call("GET", f"/api/city/{c['id']}?to={before}").get("activities") or []
                kinds = {}
                for x in did:
                    k = ACTIVITY.get(x.get("sport"), "")
                    if k and not re.search(r"Virtual", x.get("sport") or ""):
                        kinds[k] = kinds.get(k, 0) + 1
                years = c["first"][:4] if c["first"][:4] == c["last"][:4] else f"{c['first'][:4]}–{c['last'][:4]}"
                what = ", ".join(f"{n} {k}{'s' if n > 1 else ''}" for k, n in sorted(kinds.items(), key=lambda kv: -kv[1]))
                towns.append(f"{c['name']} ({c['days']} day{'s' if c['days'] > 1 else ''} on {c['visits']} visit"
                             f"{'s' if c['visits'] > 1 else ''}, {years}{': ' + what if what else ''})")
            line = f"- Around {a['name']} (within {km} km): " + ("; ".join(towns) if towns else "no town")
            if rode:
                line += ". Climbs ridden: " + ", ".join(f"{c['name']} ({c['first'][:4]})" for c in rode)
            out.append(line + "." + more)
        return "\n".join(out)


def open_stores(cfg, airports, airlines):
    return (EventKitCalendar(cfg.get("calendar_account", "Google"), cfg.get("calendar_title", "Travel"), airports),
            CairnHTTP(cfg.get("cairn_url") or cfg.get("contrail_url", "http://127.0.0.1:3000"), airports, airlines))


class Logged:
    """Logs every change; with dry=True only logs (has_flight still asks the real store)."""

    def __init__(self, store, name, dry):
        self.store, self.name, self.dry, self.n = store, name, dry, 0

    def has_flight(self, *a):
        return self.store.has_flight(*a)

    def lookup(self, *a):
        return self.store.lookup(*a)

    def actual(self, *a):  # a question too
        return self.store.actual(*a)

    def ground_ends(self):  # and this
        return self.store.ground_ends()

    def open_todos(self):  # and this
        return self.store.open_todos()

    def has_event_at(self, *a):
        return self.store.has_event_at(*a)

    def add_codes(self, targets):  # logs each event itself
        return self.store.add_codes(targets, self.dry)

    def retitle(self, targets):  # this too
        return self.store.retitle(targets, self.dry)

    def harmonise(self, today):  # and this
        return self.store.harmonise(today, self.dry)

    def busy_all_day(self, *a):  # a question, also asked in a dry run
        return self.store.busy_all_day(*a)

    def been_before(self, *a):  # a question too
        return self.store.been_before(*a)

    def stays(self):  # and Cairn's stays, asked for a cancelled one this state never sent
        return self.store.stays()

    def __getattr__(self, action):
        def call(*a):
            leg = next((x for x in a if isinstance(x, Leg)), None)
            log(f"{'would ' if self.dry else ''}{action} {self.name}: {leg.flight + ' ' + str(leg.dep_local) if leg else a[0]}")
            if self.dry:
                self.n += 1
                return f"dry{self.n}"
            return getattr(self.store, action)(*a)
        return call


def merge_alerts(alerts):
    """One line per flight for "not applied" alerts (the latest email wins); exact repeats dropped."""
    merged = {}
    for a in alerts:
        key = a.split(" not applied")[0] if " not applied" in a else a
        merged.pop(key, None)
        merged[key] = a
    return list(merged.values())


def run(args, cfg, sec):
    state = load_state()
    first_run = not state.get("last_uid")
    probe = dict(state) if args.dry_run or args.rescan_days else state
    messages = fetch_new(cfg, sec, probe, since_days=args.rescan_days)
    log(f"{len(messages)} new message(s)")
    if not messages and not state.get("seen") and not state.get("stays"):
        if not args.dry_run:
            save_state(state)
        return []
    airports, airlines, places = load_reference(cfg)
    cal, con = open_stores(cfg, airports, airlines)
    extras = open_extras(cfg, cal)
    cal, con = Logged(cal, "calendar", args.dry_run), Logged(con, "cairn", args.dry_run)
    work = json.loads(json.dumps(state)) if args.dry_run else state
    cache_file = home() / "lookups.json"  # a cache, kept even in dry runs: lookups use the free monthly quota
    cache = json.loads(cache_file.read_text()) if cache_file.exists() else {}
    limit = int(cfg.get("lookup_monthly_limit", 100))
    alerts = []
    for uid, msg in messages:
        s = msg is not None and stays.parse_email(msg)
        if s:
            s = local_cancel_by(s, places)
            log(f"uid {uid} {s.what} {s.kind}: {s.provider} {s.place} {s.start}..{s.end} {s.type} {s.price}")
            note_stay(work, s, now())
        if msg is not None and not s:
            parsed = parse_email(msg, airports, airlines, places, cfg.get("home_timezone", "Europe/Amsterdam"),
                                 stay_zone(work, places))
            if parsed.kind != "other" or parsed.legs:
                name, addr = parseaddr(msg.get("From", ""))
                sender = str(make_header(decode_header(name))) if name else addr.rsplit("@", 1)[-1]
                subject = " ".join(str(make_header(decode_header(msg.get("Subject", "")))).split())  # unfold
                try:
                    received = parsedate_to_datetime(msg.get("Date")).date()
                except (TypeError, ValueError):
                    received = now().date()
                log(f"uid {uid} {parsed.kind}: {sender} | {subject} | " + ", ".join(
                    f"{l.flight} {l.dep}-{l.arr} {l.dep_local}" for l in parsed.legs))
                if parsed.kind in ("booking", "change"):
                    parsed = sync.enrich(parsed, con.lookup, cache, now(), limit)
                    cache_file.parent.mkdir(parents=True, exist_ok=True)
                    cache_file.write_text(json.dumps(cache, indent=1))
                alerts += sync.apply(parsed, sender, subject, received, work, cal, con,
                                     cfg.get("passenger_names", []), now(), airports)
        work["last_uid"] = max(uid, work.get("last_uid", 0))  # a rescan never moves it back
        if not args.dry_run:
            save_state(work)
    try:  # an event tripmail made for a coming flight the calendar already had (Gmail adds them too): its own goes
        for e in [e for e in work.get("legs", []) if e.get("event_id") and (e.get("dep_local") or "") >= now().date().isoformat()
                  and e.get("dep") in airports and e.get("arr") in airports]:
            if cal.has_flight(e["flight"], date.fromisoformat(e["dep_local"][:10]), e["event_id"]):
                log(f"{e['flight']} {e['dep_local'][:10]} has another event in the calendar: tripmail's deleted")
                cal.delete(e["event_id"])
                e["event_id"] = None
        if not args.dry_run:
            save_state(work)
    except Exception as e:
        log(f"doubled flight events not checked: {e!r}")
    try:  # booking codes that came later (an e-ticket after the booking) or are not in an event made by others
        cal.add_codes(code_targets(work, now().date().isoformat()))
    except Exception as e:
        log(f"booking codes not put in the calendar: {e!r}")
    try:  # older events of coming flights: the airport where the city has several
        targets = retitle_targets(work, airports, now().date().isoformat())
        if targets:
            cal.retitle(targets)
    except Exception as e:
        log(f"flight events not retitled: {e!r}")
    try:  # flights Google put in the calendar from the airline's email: titled as tripmail's own
        cal.harmonise(now().date())
    except Exception as e:
        log(f"Google's flight events not retitled: {e!r}")
    ask = claude_asker(cfg, sec, args.dry_run)
    if cfg.get("stay_names", True):
        try:  # a stay named only in another script: its English town, before Cairn gets it
            name_stays(work, ask, args.dry_run)
        except Exception as e:
            log(f"stays not named: {e!r}")
    try:
        airport_desks(work, airports)
        sync_stays(work, con, args.dry_run)
        if not args.dry_run:
            save_state(work)
    except Exception as e:  # never in the way of the rest of the run
        log(f"stays not sent to Cairn: {e!r}")
        alerts.append(f"Hotels and rental cars not updated in Cairn: {e!r}")
    try:
        sync_codes(work, con, now().date().isoformat())
        if not args.dry_run:
            save_state(work)
    except Exception as e:
        log(f"booking codes not sent to Cairn: {e!r}")
    claimed = {}
    if cfg.get("trip_claims", True):
        try:  # actual times of flights that landed lately, and what they give a right to
            look_up_landings(work, con, cache, limit, airports, now().astimezone())
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            cache_file.write_text(json.dumps(cache, indent=1))
            tracks_file = home() / "tracks.json"  # the ADS-B watcher's (watch.py)
            if tracks_file.exists():
                add_tracks(work, json.loads(tracks_file.read_text()), airports, now().astimezone())
            claimed = claim_todos(work, airports, load_carriers(cfg), airlines)
            if not args.dry_run:
                save_state(work)
        except Exception as e:
            log(f"compensation not checked: {e!r}")
    if cfg.get("flown_times", True):
        try:  # the times flights were flown, into their events and Cairn
            apply_flown(work, cal, con, airports)
            if not args.dry_run:
                save_state(work)
        except Exception as e:
            log(f"times flown not applied: {e!r}")
    try:  # rides read twice, and where coming ones go (Cairn places them), for the docs and the to-dos below
        merge_rides(work)
        ride_ends(work, con, now())
        if not args.dry_run:
            save_state(work)
    except Exception as e:
        log(f"rides not placed: {e!r}")
    where = ground.place_finder(REPO / "data" / "cities1000.txt")
    if extras and cfg.get("tick_bought", True):
        try:
            tick_bought(work, Logged(extras[0], "things", args.dry_run), airports, where, now())
        except Exception as e:
            log(f"bought tickets not ticked off: {e!r}")
    if extras:
        todos, blocks, banners = (Logged(x, name, args.dry_run) for x, name in zip(extras, ("things", "work calendar", "banner")))
        run_extras(work, todos, blocks, banners, airports, now(), cfg.get("home_airports", ["AMS", "EIN", "RTM"]),
                   cfg.get("home_timezone", "Europe/Amsterdam"), cfg.get("trip_forms", True), claimed)
        if not args.dry_run:
            save_state(work)
        if cfg.get("car_events", True):
            try:  # a rental car's pick-up and drop-off in the travel calendar
                run_car_events(work, Logged(CarEvents(extras[2].ek), "car event", args.dry_run), places, now())
                if not args.dry_run:
                    save_state(work)
            except Exception as e:
                log(f"car events not made: {e!r}")
    docs = open_docs(cfg, args.dry_run)
    if docs:
        docs.where = where
        try:
            docs.run(work, airports, now(), cfg.get("home_airports", ["AMS", "EIN", "RTM"]))
            if extras and cfg.get("trip_todos", True):
                trip_todos(work, docs.created, Logged(extras[0], "things", args.dry_run), now())
            if cfg.get("trip_plugs", True):
                docs.plugs(work, airports, now(), cfg.get("home_airports", ["AMS", "EIN", "RTM"]))
            if cfg.get("trip_prices", True):
                docs.prices(work, now())
            if cfg.get("airport_nights", True):
                try:  # where to sleep on a night your doc says you spend at an airport
                    docs.airport_nights(work, airports, now(), ask)
                except Exception as e:
                    log(f"airport nights not looked at: {e!r}")
            if cfg.get("trip_suggestions", True):
                ours = cfg.get("home_airports", ["AMS", "EIN", "RTM"])

                def history(names, start, end):  # where the user was near the trip's places before, from Cairn
                    try:
                        return con.been_before(names, start, end, ours)
                    except Exception as e:  # Cairn down: suggestions without it
                        log(f"no history for suggestions: {e!r}")
                        return ""
                docs.suggest(work, now(), ask, history)
        finally:
            if not args.dry_run:
                save_state(work)
    if work.get("airport_nights"):
        try:
            sync_airport_nights(work, con, airports, args.dry_run)
            if not args.dry_run:
                save_state(work)
        except Exception as e:
            log(f"airport nights not sent to Cairn: {e!r}")
    alerts = merge_alerts(alerts)
    for a in alerts:
        log("ALERT " + a)
    told = work.setdefault("alerted", {})  # posted before (mail read again, a rescan): not posted twice
    fresh = [a for a in alerts if a not in told]
    if fresh and not args.dry_run:
        head = "tripmail first run: emails to check" if first_run else "tripmail: emails to check"
        send_discord(head + "\n" + "\n".join(f"- {a}" for a in fresh), sec)
        today = now().date().isoformat()
        told.update({a: today for a in fresh})
        for a in [a for a, day in told.items() if day < (now() - timedelta(days=365)).date().isoformat()]:
            del told[a]  # a year on, the trip is long over
        save_state(work)
    return alerts


STAYS_QUERY = ("from:booking.com OR from:airbnb.com OR from:hostelworld.com OR from:trip.com OR from:hotels.com OR "
               "from:expediamail.com OR from:expedia.com OR from:discovercars.com OR from:vipcars.com OR rentalcars OR "
               "from:couchsurfing.com OR from:bewelcome.org OR "
               + " OR ".join(f"from:{k.strip('.')}" for k in stays.RENTALS if k != "rentalcars.com"))  # Localrent, Hertz, ...


def reread_stays(args, cfg, sec):
    """`tripmail.py stays --days N`: the booking mail of the last N days read again for the stays and rental cars alone
    (what a newer tripmail reads from them: whether one is paid, until when it is free to cancel, an address), kept and
    sent to Cairn; nothing else of a run (no calendar, to-dos, docs or alerts), so it needs no calendar access and runs
    from any shell. Then what Cairn has is set beside what the mail says: a coming booking Cairn lacks, or has with
    other days. With --dry-run nothing is kept or sent."""
    state = load_state()
    work = json.loads(json.dumps(state)) if args.dry_run else state
    days = min(args.days, 400) if args.days != 6000 else 120
    messages = fetch_new(cfg, sec, {}, since_days=days, query=args.query or STAYS_QUERY)
    log(f"stays: {len(messages)} message(s) of the last {days} days")
    before = json.dumps(work.get("stays", {}), sort_keys=True)
    towns = load_reference(cfg)[2]
    for uid, msg in messages:
        s = msg is not None and stays.parse_email(msg)
        if s and not isinstance(s, list):
            note_stay(work, local_cancel_by(s, towns), now())
    if cfg.get("stay_names", True):
        name_stays(work, claude_asker(cfg, sec, args.dry_run), args.dry_run)
    airport_desks(work, load_reference(cfg)[0])
    changed = json.dumps(work.get("stays", {}), sort_keys=True) != before
    con = CairnHTTP(cfg.get("cairn_url") or cfg.get("contrail_url", "http://127.0.0.1:3000"), *load_reference(cfg)[:2])
    sync_stays(work, con, args.dry_run)
    if not args.dry_run:
        save_state(work)
    for line in stays_beside_cairn(work, con.stays(), now().date().isoformat()):
        log(line)
    log(f"stays: {'changed' if changed else 'nothing new'}{' (dry run: nothing kept or sent)' if args.dry_run else ''}")


def stays_beside_cairn(state, in_cairn, today):
    """What to tell about the coming bookings in state["stays"] that Cairn (its stays) does not show as the mail has
    them: one it lacks (deleted there, or never sent), one with other days; the place and days only, never a code."""
    by_code = {t.get("code"): t for t in in_cairn if t.get("code")}
    out = []
    for r in sorted(state.get("stays", {}).values(), key=lambda r: r.get("start") or ""):
        if r.get("cancelled") or not r.get("start") or (r.get("end") or r["start"]) < today:
            continue
        what = f"{r.get('what', 'stay')} in {r.get('place') or '?'} {r['start']}..{r.get('end') or ''}"
        t = by_code.get(r.get("code"))
        if not t:
            same_days = [x for x in in_cairn if x.get("what", "stay") == r.get("what", "stay") and x.get("start") == r["start"]
                         and (x.get("end") or "") == (r.get("end") or "")]
            out.append(f"Cairn has no {what} under its booking code" + (": one of the same days is there" if same_days else ""))
        elif (t.get("start"), t.get("end") or "") != (r["start"], r.get("end") or ""):
            out.append(f"Cairn has the {what} as {t.get('start')}..{t.get('end') or ''}")
    return out


# Senders and words of the stays, rental cars and tickets of the past (tripmail's own query is about flights)
HISTORY_QUERY = ("from:booking.com OR from:airbnb.com OR from:hostelworld.com OR from:trip.com OR from:hotels.com OR "
                 "from:expediamail.com OR from:expedia.com OR from:discovercars.com OR from:vipcars.com OR "
                 "rentalcars OR holidayautos OR stressfreecarrental OR bsp-auto OR goldcar OR arguscarhire OR bookinggroup OR "
                 "from:hertz.com OR from:thrifty.com OR qeeq OR economybookings OR \"car rental\" OR \"car hire\" OR huurauto OR "
                 "flixbus OR meinfernbus OR from:bahn.de OR from:deutschebahn.com OR nsinternational OR sncf OR trainline OR "
                 "eurostar OR renfe OR regiojet OR ouibus OR alsa OR getbybus OR busbud OR rnetickets OR from:rne.pt OR "
                 "redbus OR 12go OR altibus OR blablacar OR directferries OR ferry OR veerboot OR "
                 "from:couchsurfing.com OR from:bewelcome.org")


def history(args, cfg, sec):
    """Past hotels, Airbnbs, rental cars, trains, buses and ferries from the mail of the last --days days into Cairn
    (never the calendar): the hourly run only handles trips still ahead and forgets stays a month after they end.
    Oldest first, so a later cancellation undoes the booking; safe to run again (Cairn keeps one stay per booking
    code and one ground trip per departure minute and mode)."""
    airports, airlines, places = load_reference(cfg)
    con = CairnHTTP(cfg.get("cairn_url") or cfg.get("contrail_url", "http://127.0.0.1:3000"), airports, airlines)
    names, home_tz = cfg.get("passenger_names", []), cfg.get("home_timezone", "Europe/Amsterdam")
    messages = fetch_new(cfg, sec, {}, since_days=args.days, query=args.query or HISTORY_QUERY)
    log(f"{len(messages)} message(s) since {args.days} days ago")
    found, rides, cancelled = {}, {}, set()
    for uid, msg in messages:
        if msg is None:
            continue
        try:
            s = stays.parse_email(msg)
            if s:
                if s.kind == "booking":
                    found[s.code] = s
                else:
                    found.pop(s.code, None)
                    cancelled.add(s.code)
                continue
            parsed = parse_email(msg, airports, airlines, places, home_tz)
        except Exception as e:  # one odd email is not a reason to stop
            log(f"uid {uid}: {e!r}")
            continue
        legs = [l for l in parsed.legs if l.mode != "flight" and l.complete and all(l.tz(airports))]
        if parsed.kind == "cancel":
            codes = set(parsed.codes) | {c for l in parsed.legs for c in l.codes}
            for key in [k for k, l in rides.items() if set(l.codes) & codes]:
                del rides[key]
        elif parsed.kind in ("booking", "change") and legs and is_passenger(parsed.passengers, names):
            for leg in legs:
                rides[(leg.mode, leg.dep_local.replace(second=0, microsecond=0))] = leg
    by = lambda items, key: ", ".join(f"{k} {n}" for k, n in sorted(  # noqa: E731
        {k: sum(1 for i in items if key(i) == k) for k in {key(i) for i in items}}.items(), key=lambda kv: -kv[1]))
    log(f"stays and rental cars: {len(found)} ({by(found.values(), lambda s: f'{s.provider} {s.what}')}); "
        f"cancelled: {len(cancelled)}")
    log(f"trains, buses and ferries: {len(rides)} ({by(rides.values(), lambda l: l.mode)})")
    if args.dry_run:
        for s in sorted(found.values(), key=lambda s: str(s.start)):
            log(f"  would send {s.what} {s.provider} {s.place}, {s.country} {s.start}..{s.end}")
        for leg in sorted(rides.values(), key=lambda l: l.dep_local):
            log(f"  would send {leg.mode} {leg.dep_local:%Y-%m-%d %H:%M} {leg.dep} - {leg.arr}")
        return
    for s in found.values():
        if not (s.code and s.place and s.start):  # Cairn needs all three; such a mail is listed to look at by hand
            log(f"  skipped {s.what} {s.provider} {s.code or '(no code)'} {s.start or '(no date)'}: no place, code or date")
            continue
        con.add_stay({**{k: (getattr(s, k).isoformat() if hasattr(getattr(s, k), "isoformat") else getattr(s, k) or "")
                         for k in STAY_FIELDS}, **({"paid": s.paid} if s.paid else {})})
    for t in con.stays():
        if t.get("code") in cancelled and t["code"] not in found:
            con.delete(f"stays/{t['id']}")
    for leg in rides.values():
        con._call("POST", "/api/ground", {**con._ground(leg), "source": "email"})
    log(f"sent {len(found)} stays and rental cars and {len(rides)} trains, buses and ferries to Cairn")


def dump_events(args, cfg):
    """The Travel calendar's events (or --calendar's, of the same account) of the last --days days as JSON in
    ~/.flightmail/events.json (events-<calendar>.json for another calendar: title, start, end, location, notes, id), to
    read them where EventKit's permission is only this app's. Changes nothing."""
    title = args.calendar or cfg.get("calendar_title", "Travel")
    cal = EventKitCalendar(cfg.get("calendar_account", "Google"), title, {})
    end, out = datetime.now() + timedelta(days=400), []
    start = end - timedelta(days=args.days + 400)
    while start < end:  # EventKit answers at most about four years at a time
        stop = min(start + timedelta(days=1400), end)
        pred = cal.store.predicateForEventsWithStartDate_endDate_calendars_(cal._ns(start), cal._ns(stop), [cal.cal])
        for ev in cal.store.eventsMatchingPredicate_(pred) or []:
            when = lambda d: datetime.fromtimestamp(d.timeIntervalSince1970()).isoformat(timespec="minutes")
            out.append({"id": str(ev.calendarItemExternalIdentifier() or ev.eventIdentifier()), "title": str(ev.title() or ""),
                        "start": when(ev.startDate()), "end": when(ev.endDate()), "all_day": bool(ev.isAllDay()),
                        "location": str(ev.location() or ""), "notes": str(ev.notes() or "")})
        start = stop
    out = list({(e["id"], e["start"]): e for e in out}.values())
    file = home() / ("events.json" if not args.calendar else f"events-{args.calendar}.json")
    file.write_text(json.dumps(sorted(out, key=lambda e: e["start"]), ensure_ascii=False, indent=1))
    log(f"wrote {len(out)} {title} calendar events to {file}")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("command", nargs="?", choices=["run", "calendars", "history", "events", "stays"], default="run")
    p.add_argument("--days", type=int, default=6000, metavar="N",
                   help="history: how far back to read (default 6000); stays: default 120, at most 400")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--calendar", metavar="TITLE", help="events: this calendar of the account instead of the travel calendar")
    p.add_argument("--query", help="history: a Gmail search instead of all travel mail (from:couchsurfing.com OR ...)")
    p.add_argument("--rescan-days", type=int, metavar="N", help="read all matching mail of the last N days again")
    args = p.parse_args(argv)
    cfg, sec = {}, {}
    try:
        cfg, sec = load_config()
        if args.command == "calendars":
            import EventKit
            store = EventKit.EKEventStore.alloc().init()
            for c in store.calendarsForEntityType_(EventKit.EKEntityTypeEvent):
                print(f"account: {c.source().title()!r:30} calendar: {c.title()!r}")
        elif args.command == "events":
            dump_events(args, cfg)
        else:  # one run at a time: the hourly one and one started by hand both edit the state and the docs, and a
            import fcntl  # doc edited by another run in between gets text at the wrong places; the second one waits
            with open(home() / "run.lock", "w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                {"history": history, "stays": reread_stays}.get(args.command, run)(args, cfg, sec)
                if args.command == "run":
                    tripmail_jobs(cfg, args.dry_run).mark("run", "tripmail's hourly run")
    except Exception as e:
        log(f"FAILED: {e!r}")
        if args.command == "run":
            tripmail_jobs(cfg, args.dry_run).mark("run", "tripmail's hourly run", e)
        traceback.print_exc()
        if args.dry_run:  # a try by hand: said here, not in the alerts channel
            return 1
        try:
            send_discord("**tripmail** failed on mini\n```\n" + traceback.format_exc()[-1700:] + "\n```", sec)
        except Exception as e2:
            log(f"could not post to Discord: {e2!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
