"""Tests for tripmail.py without network or EventKit. Run: python mail/test_tripmail.py (no pytest needed)."""
import imaplib
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import tripmail  # noqa: E402
import test_parse  # noqa: E402


class Recorder:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        if name in ("has_flight", "lookup"):
            return lambda *a: self.calls.append((name, a)) and None if name == "lookup" else False
        return lambda *a: self.calls.append((name, a)) or "id1"


def with_home(fn):
    def wrapper():
        old = os.environ.get("TRIPMAIL_HOME")
        with tempfile.TemporaryDirectory() as d:
            os.environ["TRIPMAIL_HOME"] = d
            try:
                fn(Path(d))
            finally:
                if old is None:
                    os.environ.pop("TRIPMAIL_HOME")
                else:
                    os.environ["TRIPMAIL_HOME"] = old
    wrapper.__name__ = fn.__name__
    return wrapper


CFG = ({"passenger_names": ["Jan Testers"], "gmail_user": "jan.testers@example.com", "lookback_days": 365}, {})


def patch(**values):
    values = {"load_config": lambda: CFG, "now": lambda: tripmail.datetime(2026, 10, 21, 12, 0),
              "open_extras": lambda cfg, cal: None, "open_docs": lambda cfg, dry: None,
              **values}  # never drive the real Things, calendars or Google Docs
    saved = {k: getattr(tripmail, k) for k in values}
    for k, v in values.items():
        setattr(tripmail, k, v)
    return lambda: [setattr(tripmail, k, v) for k, v in saved.items()]


@with_home
def test_failure_alerts_and_keeps_state(home):
    (home / "state.json").write_text(json.dumps({"last_uid": 5, "legs": []}))
    sent = []

    def fail(*a):
        raise imaplib.IMAP4.error("AUTHENTICATIONFAILED")

    undo = patch(fetch_new=lambda *a, **k: fail(), send_discord=lambda text, sec: sent.append(text))
    try:
        assert tripmail.main([]) == 0
    finally:
        undo()
    assert len(sent) == 1 and "AUTHENTICATIONFAILED" in sent[0]
    assert json.loads((home / "state.json").read_text()) == {"last_uid": 5, "legs": []}


@with_home
def test_dry_run_writes_nothing(home):
    (home / "state.json").write_text(json.dumps({"last_uid": 5, "legs": []}))
    cal, con, sent = Recorder(), Recorder(), []
    msg = test_parse.fixture("edreams_nl_overnight")
    undo = patch(fetch_new=lambda cfg, sec, state, since_days=None: [(6, msg)],
                 load_reference=lambda cfg: (test_parse.airports(), test_parse.airlines(), {}),
                 open_stores=lambda cfg, airports, airlines: (cal, con),
                 send_discord=lambda text, sec: sent.append(text))
    try:
        assert tripmail.main(["--dry-run"]) == 0
    finally:
        undo()
    writes = [c for c in cal.calls + con.calls if c[0] != "lookup"  # lookups only read, add_codes only logs in a dry run
              and not (c[0] in ("add_codes", "harmonise") and c[1][-1] is True)]  # these too
    assert writes == [], writes
    assert json.loads((home / "state.json").read_text()) == {"last_uid": 5, "legs": []}
    assert sent == [], sent


@with_home
def test_run_applies_and_saves_state(home):
    cal, con, sent = Recorder(), Recorder(), []
    msg = test_parse.fixture("edreams_nl_overnight")
    undo = patch(fetch_new=lambda cfg, sec, state, since_days=None: [(7, msg)],
                 load_reference=lambda cfg: (test_parse.airports(), test_parse.airlines(), {}),
                 open_stores=lambda cfg, airports, airlines: (cal, con),
                 send_discord=lambda text, sec: sent.append(text))
    try:
        assert tripmail.main([]) == 0
    finally:
        undo()
    state = json.loads((home / "state.json").read_text())
    assert state["last_uid"] == 7 and [e["flight"] for e in state["legs"]] == ["KL1702"]
    assert [c[0] for c in cal.calls] == ["create", "add_codes", "harmonise"] and [c[0] for c in con.calls if c[0] != "lookup"] == ["add", "set_booking"]
    assert sent == [], sent


class StubCairn(tripmail.CairnHTTP):
    def __init__(self, replies):
        super().__init__("http://x", test_parse.airports(), test_parse.airlines())
        self.replies, self.sent = replies, []

    def _call(self, method, path, body=None):
        self.sent.append((method, path, body))
        return self.replies[(method, path)]


def test_cairn_duplicate_by_route_or_number():
    con = StubCairn({("GET", "/api/flights"): [
        {"id": 4, "date": "2026-11-04 18:55:00", "from": "TER", "to": "LIS", "flight_number": "140"},
        {"id": 5, "date": "2026-11-16 16:10:00", "from": "AMS", "to": "MAD", "flight_number": "KL1234"}]})
    d = tripmail.datetime
    assert con.has_flight("S4140", "TER", "LIS", d(2026, 11, 4).date())      # same day and route, other number
    assert con.has_flight("KL1234", "AMS", "LIS", d(2026, 11, 16).date())   # same day and number, other route
    assert not con.has_flight("KL1234", "AMS", "LIS", d(2026, 11, 17).date())


def test_been_before_near_where_the_flights_land():
    d = tripmail.datetime
    con = StubCairn({("GET", "/api/airports"): {"LIS": {"lat": 38.77, "lon": -9.13}, "EIN": {"lat": 51.45, "lon": 5.39}},
                     ("GET", "/api/flights"): [{"date": "2026-11-16 08:00:00", "from": "EIN", "to": "LIS"},
                                               {"date": "2026-11-20 18:00:00", "from": "LIS", "to": "EIN"},
                                               {"date": "2025-01-01 08:00:00", "from": "EIN", "to": "XXX"}],
                     ("GET", "/api/towns?q=Sintra"): [{"name": "Sintra", "lat": 41.0, "lon": -80.0}, {"name": "Sintra", "lat": 38.8, "lon": -9.38}],
                     ("GET", "/api/towns?q=Eindhoven"): [{"name": "Eindhoven", "lat": 51.44, "lon": 5.48}],
                     ("GET", "/api/towns?q=Lisbon"): [{"name": "Lisbon", "lat": 38.72, "lon": -9.14}],
                     ("GET", "/api/cities?to=2026-11-15"): [
                         {"id": 1, "name": "Lisbon", "lat": 38.72, "lon": -9.14, "days": 9, "visits": 3, "first": "2019-05-01", "last": "2024-02-02"},
                         {"id": 2, "name": "Porto", "lat": 41.15, "lon": -8.61, "days": 4, "visits": 1, "first": "2020-01-01", "last": "2020-01-04"}],
                     ("GET", "/api/climbs"): [{"name": "Serra Pass", "lat": 38.79, "lon": -9.39, "times": 2, "first": "2021-03-03"},
                                              {"name": "Not yet", "lat": 38.79, "lon": -9.39, "times": 0, "ele": 1200},
                                              {"name": "Far away", "lat": 45.0, "lon": 6.0, "times": 0, "ele": 2600}],
                     ("GET", "/api/wishlist"): {"saved": [{"name": "Test Palace", "lat": 38.79, "lon": -9.39}]},
                     ("GET", "/api/city/1?to=2026-11-15"): {"activities": [{"sport": "Hike"}, {"sport": "Hike"}, {"sport": "Run"},
                                                                          {"sport": "VirtualRide"}]}})
    text = con.been_before(["Sintra (old town)", "Eindhoven", "Lisbon"], d(2026, 11, 16).date(), d(2026, 11, 20).date(), ["EIN"])
    assert text == ("- Around Sintra (within 50 km): Lisbon (9 days on 3 visits, 2019–2024: 2 hikes, 1 run). "
                    "Climbs ridden: Serra Pass (2021). Famous climbs I have not ridden: Not yet (1,200 m). "
                    "Places I saved to go to: Test Palace."), text  # the Sintra near Lisbon; not home; Lisbon too near to ask twice

def test_cairn_ground_ids_and_payload():
    con = StubCairn({("POST", "/api/ground"): {"id": 12}, ("PUT", "/api/ground/12"): {}, ("DELETE", "/api/ground/12"): {},
                        ("DELETE", "/api/flights/7"): {}})
    bus = tripmail.Leg("", "Lisboa (Oriente)", "Porto (Campanhã)", tripmail.datetime(2026, 11, 21, 9, 30),
                         tripmail.datetime(2026, 11, 21, 13, 0), ("3000000001",), "", None, "bus", "Europe/Lisbon", "Europe/Lisbon")
    assert con.add(bus, "EV1") == "ground/12"
    assert con.sent[0] == ("POST", "/api/ground", {"date": "2026-11-21 09:30:00", "arrival": "2026-11-21 13:00:00", "mode": "bus",
                           "service": "", "from": "Lisboa (Oriente)", "to": "Porto (Campanhã)", "duration": "03:30",
                           "source": "flightmail", "event_id": "EV1"})
    con.update("ground/12", bus)
    con.delete("ground/12")
    con.delete(7)
    assert [c[:2] for c in con.sent[1:]] == [("PUT", "/api/ground/12"), ("DELETE", "/api/ground/12"), ("DELETE", "/api/flights/7")]


class StayCairn:
    def __init__(self, held=()):
        self.posted, self.deleted, self.held, self.asked = [], [], list(held), 0

    def stays(self):
        self.asked += 1
        return self.held

    def add_stay(self, stay):
        self.posted.append(stay)
        return {"id": len(self.posted)}

    def delete(self, cid):
        self.deleted.append(cid)


def test_stays_sent_once_and_cancellations_deleted():
    state = {"stays": {
        "B1": {"what": "stay", "provider": "Booking.com", "code": "B1", "place": "Faro", "country": "Portugal",
               "start": "2026-10-22", "end": "2026-10-23", "type": "Hostel", "price": "14.83€", "link": "https://x"},
        "C1": {"what": "car", "provider": "DiscoverCars", "code": "C1", "place": "Skopje", "country": "North Macedonia",
               "start": "2026-09-26", "end": "2026-09-30", "type": "Rental car", "price": "89.85€"}}}
    con = StayCairn()
    tripmail.sync_stays(state, con, dry=True)
    assert con.posted == [] and "contrail" not in state["stays"]["B1"]
    tripmail.sync_stays(state, con)
    assert [s["code"] for s in con.posted] == ["B1", "C1"] and "link" not in con.posted[0]
    assert con.posted[0]["place"] == "Faro" and con.posted[1]["what"] == "car"
    tripmail.sync_stays(state, con)
    assert len(con.posted) == 2  # nothing changed: nothing sent again
    state["stays"]["B1"]["end"] = "2026-10-24"
    state["stays"]["C1"]["cancelled"] = True
    tripmail.sync_stays(state, con)
    assert [s["code"] for s in con.posted] == ["B1", "C1", "B1"] and con.deleted == ["stays/2"]
    assert state["stays"]["C1"]["contrail"] == [None, "cancelled"]
    tripmail.sync_stays(state, con)
    assert con.deleted == ["stays/2"] and con.asked == 0  # deleted once; Cairn not asked for its stays


def test_a_cancelled_booking_sent_some_other_way_is_found_by_its_code():
    stay = lambda c, start: {"what": "stay", "provider": "Booking.com", "code": c, "place": "Pakse", "country": "Laos",
                             "start": start, "end": "2026-12-23", "type": "Hostel", "price": "", "cancelled": True}
    state = {"stays": {"L1": stay("L1", "2026-12-21"), "L2": stay("L2", "2026-12-20")}}
    con = StayCairn(held=[{"id": 81, "code": "L1"}, {"id": 82, "code": "L9"}])
    tripmail.sync_stays(state, con, dry=True)
    assert con.deleted == [] and "contrail" not in state["stays"]["L1"]
    tripmail.sync_stays(state, con)  # L1 is in Cairn (history() sent it): deleted; L2 never got there
    assert con.deleted == ["stays/81"] and con.asked == 2
    assert state["stays"]["L1"]["contrail"] == state["stays"]["L2"]["contrail"] == [None, "cancelled"]
    tripmail.sync_stays(state, con)
    assert con.deleted == ["stays/81"] and con.asked == 2


def test_an_address_found_later_is_sent_and_the_other_stays_are_not():
    state = {"stays": {c: {"what": "stay", "provider": "Booking.com", "code": c, "place": "Faro", "country": "Portugal",
                           "start": "2026-10-22", "end": "2026-10-23", "type": "Hotel", "price": ""} for c in ("X1", "X2")}}
    con = StayCairn()
    tripmail.sync_stays(state, con)
    assert "address" not in con.posted[0]
    state["stays"]["X2"]["address"] = "Rua Teste 1, Faro, Portugal"
    tripmail.sync_stays(state, con)
    assert [(s["code"], s.get("address")) for s in con.posted[2:]] == [("X2", "Rua Teste 1, Faro, Portugal")]


def test_booking_codes_go_to_cairn_once_and_never_over_its_own():
    leg = lambda f, day, cid, *codes: {"flight": f, "dep": "AMS", "arr": "LIS", "dep_local": day + "T10:00:00", "arr_local": day + "T12:00:00",
                                       "codes": list(codes), "event_id": None, "contrail_id": cid}
    state = {"legs": [leg("KL1", "2026-11-02", 1, "TESTA1"), leg("KL2", "2026-11-03", 2, "TESTB2"), leg("KL3", "2026-10-01", 3, "TESTC3"),
                      leg("BUS", "2026-11-04", "ground/4", "123456")]}
    con = StubCairn({("GET", "/api/flights"): [{"id": 1}, {"id": 2, "booking": "MINE22"}, {"id": 3}],
                     ("PUT", "/api/flights/1"): {}, ("PUT", "/api/ground/4"): {}})
    puts = lambda: [(p, b["booking"]) for m, p, b in con.sent if m == "PUT"]
    tripmail.sync_codes(state, con, "2026-11-01")  # not the past flight, not over the boarding pass's code
    assert puts() == [("/api/flights/1", "TESTA1"), ("/api/ground/4", "123456")], puts()
    tripmail.sync_codes(state, con, "2026-11-01")
    assert len(puts()) == 2
    con.replies[("GET", "/api/flights")][0]["booking"] = "TESTA1"
    state["legs"][0]["codes"].append("AGENCY9")  # the agency's, from a later email
    tripmail.sync_codes(state, con, "2026-11-01")
    assert puts()[2:] == [("/api/flights/1", "TESTA1, AGENCY9")], puts()


def test_a_stay_cairn_keeps_out_is_not_sent_again():
    class Keeping(StayCairn):
        def add_stay(self, stay):
            self.posted.append(stay)
            return {"ignored": "deleted before", "code": stay["code"]} if stay["code"] == "X1" else {"id": len(self.posted)}
    state = {"stays": {c: {"what": "stay", "provider": "Booking.com", "code": c, "place": "Faro", "country": "Portugal",
                           "start": "2026-10-22", "end": "2026-10-23", "type": "Hotel", "price": ""} for c in ("X1", "X2")}}
    con = Keeping()
    tripmail.sync_stays(state, con)  # the one Cairn keeps out does not stop the others
    assert [s["code"] for s in con.posted] == ["X1", "X2"] and state["stays"]["X1"]["contrail"][0] is None
    tripmail.sync_stays(state, con)
    assert len(con.posted) == 2


def test_cairn_lookup():
    con = StubCairn({("POST", "/api/flights/lookup"): {"from": "MAD", "to": "AMS", "airline": "KLM",
                        "departure_time": "2026-11-16 16:10+01:00", "arrival_time": "2026-11-16 18:45+01:00"}})
    leg = con.lookup("KL1234", tripmail.datetime(2026, 11, 16).date())
    assert (leg.flight, leg.dep, leg.arr, leg.dep_local, leg.arr_local) == (
        "KL1234", "MAD", "AMS", tripmail.datetime(2026, 11, 16, 16, 10), tripmail.datetime(2026, 11, 16, 18, 45))
    assert con.sent == [("POST", "/api/flights/lookup", {"flight_number": "KL1234", "date": "2026-11-16"})]


@with_home
def test_lookups_cached_even_in_dry_run(home):
    cal, con = Recorder(), Recorder()
    msg = test_parse.fixture("edreams_nl_overnight")
    undo = patch(fetch_new=lambda cfg, sec, state, since_days=None: [(6, msg)],
                 load_reference=lambda cfg: (test_parse.airports(), test_parse.airlines(), {}),
                 open_stores=lambda cfg, airports, airlines: (cal, con), send_discord=lambda text, sec: None)
    try:
        tripmail.main(["--dry-run"])
        tripmail.main(["--dry-run"])
    finally:
        undo()
    assert [c for c in con.calls if c[0] == "lookup"] == [("lookup", ("KL1702", tripmail.datetime(2026, 11, 16).date()))]
    assert not (home / "state.json").exists()


def test_alerts_merged_per_flight():
    a = ["Change for S4127 on 2026-10-29 not applied, its event was not made by tripmail: G | One | 2026-09-16",
         "Change for S4127 on 2026-10-29 not applied, its event was not made by tripmail: G | Two | 2026-09-23",
         "Could not read flight: X | Y | 2026-10-01", "Could not read flight: X | Y | 2026-10-01"]
    assert tripmail.merge_alerts(a) == [a[1], a[2]]


def test_event_title_and_notes():
    leg = tripmail.Leg("KL1702", "MAD", "AMS", None, None, ("ABC123", "11112222333"), "eDreams 11112222333")
    assert tripmail.event_title(leg, test_parse.airports()) == "✈️ KL1702: Madrid - Amsterdam"
    assert tripmail.event_notes(leg, ["Rebooked from KL1700 on 2026-11-15"]) == (
        "Confirmation Code: ABC123\nBooking: eDreams 11112222333\ntripmail ABC123 KL1702\nRebooked from KL1700 on 2026-11-15")


def test_ground_titles_and_notes():
    train = tripmail.Leg("EC9236", "Breda", "Bruxelles Midi", None, None, ("TRAIN12",), "", None, "train",
                           "Europe/Amsterdam", "Europe/Brussels")
    bus = tripmail.Leg("", "Lisboa (Oriente)", "Porto (Campanhã)", None, None, ("3000000001",), "", None, "bus",
                         "Europe/Lisbon", "Europe/Lisbon", True)
    ferry = tripmail.Leg("", "Horta", "Madalena", None, None, (), "", None, "ferry", "Atlantic/Azores", "Atlantic/Azores")
    assert tripmail.event_title(train, {}) == "🚆 EC9236: Breda - Bruxelles Midi"
    assert tripmail.event_title(bus, {}) == "🚌 Lisboa (Oriente) - Porto (Campanhã)"
    assert tripmail.event_title(ferry, {}) == "⛴️ Horta - Madalena"
    assert tripmail.event_notes(bus, []) == ("Confirmation Code: 3000000001\ntripmail 3000000001 bus:Lisboa (Oriente)>Porto (Campanhã)\n"
                                               "Arrival time not in the email: the end time is a guess.")


def test_all_booking_codes_in_the_notes():
    agent = tripmail.Leg("FD3358", "BKK", "UTH", None, None, ("VFS123", "WJEBABCD"))  # Travelfrom: two codes, no number
    assert tripmail.event_notes(agent, []) == "Confirmation Code: VFS123\nBooking code: WJEBABCD\ntripmail VFS123 FD3358"
    shop = tripmail.Leg("CZ308", "AMS", "CAN", None, None, ("Go260000000000000001",), "China Southern Go260000000000000001")
    assert tripmail.event_notes(shop, []) == "Booking: China Southern Go260000000000000001\ntripmail Go260000000000000001 CZ308"
    w = tripmail.with_codes
    assert w("Confirmation Code: VFS123\ntripmail VFS123 FD3358", ["VFS123", "WJEBABCD"]) == (
        "Confirmation Code: VFS123\nBooking code: WJEBABCD\ntripmail VFS123 FD3358")  # below the codes it has
    assert w("tripmail - VJ722", ["QWE123", "VW-12345678"]) == "Booking code: QWE123, VW-12345678\ntripmail - VJ722"
    assert w("EJU7883", ["KD1X2YZ"]) == "Booking code: KD1X2YZ\nEJU7883"
    assert w("", ["KD1X2YZ"]) == "Booking code: KD1X2YZ"
    assert w("Reservation Number: Go26\nGuests: X", ["Go26"]) == "Reservation Number: Go26\nGuests: X"  # all there


def test_code_targets():
    state = {"legs": [{"flight": "VJ722", "dep_local": "2027-01-05T07:05:00", "codes": ["VW-12345678"], "event_id": "ev1"}],
             "seen": {"VJ722@2027-01-05": {"flight": "VJ722", "dep_local": "2027-01-05T07:05:00", "codes": ["QWE123", "VW-12345678"]},
                      "U27883@2027-02-03": {"flight": "U27883", "dep_local": "2027-02-03T07:00:00", "codes": ["KD1X2YZ"]},
                      "CZ8019@2026-12-16": {"flight": "CZ8019", "dep_local": "2026-12-16T17:00:00", "codes": []}},
             "ground": {"bus:A>B@2026-12-20T10:00:00": {"flight": "bus:A>B", "dep_local": "2026-12-20T10:00:00", "codes": ["123456789"]}}}
    state["seen"]["S4151@2026-10-28"] = {"flight": "S4151", "dep_local": "2026-10-28T09:00:00", "codes": ["ABC123"]}  # past
    assert tripmail.code_targets(state, "2026-11-20") == [
        (None, "bus:A>B", "2026-12-20", ["123456789"]),
        ("ev1", "VJ722", "2027-01-05", ["QWE123", "VW-12345678"]),
        (None, "U27883", "2027-02-03", ["KD1X2YZ"])]


@with_home
def test_rescan_reads_again_without_moving_back(home):
    (home / "state.json").write_text(json.dumps({"last_uid": 500, "legs": []}))
    seen = []
    undo = patch(fetch_new=lambda cfg, sec, state, since_days=None: seen.append((state.get("last_uid"), since_days)) or [],
                 send_discord=lambda text, sec: None)
    try:
        tripmail.main(["--rescan-days", "60"])
    finally:
        undo()
    assert seen == [(500, 60)]
    assert json.loads((home / "state.json").read_text())["last_uid"] == 500


@with_home
def test_an_alert_is_posted_once(home):  # the same mail read again (a rescan) posts nothing new
    (home / "state.json").write_text(json.dumps({"last_uid": 5, "legs": []}))
    sent, saved = [], tripmail.sync.apply
    tripmail.sync.apply = lambda *a, **k: ["Could not read flight: X | Y | 2026-10-01"]
    undo = patch(fetch_new=lambda cfg, sec, state, since_days=None: [(6, test_parse.fixture("edreams_nl_overnight"))],
                 load_reference=lambda cfg: (test_parse.airports(), test_parse.airlines(), {}),
                 open_stores=lambda cfg, airports, airlines: (Recorder(), Recorder()), send_discord=lambda text, sec: sent.append(text))
    try:
        tripmail.main([])
        tripmail.main(["--rescan-days", "3"])
    finally:
        undo()
        tripmail.sync.apply = saved
    assert len(sent) == 1 and "Could not read flight: X | Y" in sent[0], sent
    assert json.loads((home / "state.json").read_text())["alerted"] == {"Could not read flight: X | Y | 2026-10-01": "2026-10-21"}

class Store:
    """Stand-in for Things, the work calendar or the banners: records calls, hands out refs."""
    def __init__(self, skip=False):
        self.items, self.calls, self.n, self.skip = {}, [], 0, skip

    def create(self, spec):
        self.calls.append("create")
        if self.skip:
            return None
        self.n += 1
        self.items[f"r{self.n}"] = spec
        return f"r{self.n}"

    def update(self, ref, spec):
        self.calls.append("update")
        self.items[ref] = spec

    def remove(self, ref):
        self.calls.append("remove")
        del self.items[ref]

    busy = ()  # days (YYYY-MM-DD) with an all-day "Busy" event in the work calendar
    mine = ()  # your own open to-dos: (id, title, notes)

    def open_todos(self):
        return list(self.mine)

    def busy_all_day(self, start, end):
        return any(start.date().isoformat() <= d <= end.date().isoformat() for d in self.busy)


def seen_row(flight, dep, arr, t0, t1):
    return {"flight": flight, "dep": dep, "arr": arr, "dep_local": t0, "arr_local": t1, "codes": ["ABC123"], "checkin_url": ""}


def test_extras_keep_todos_blocks_and_banners_in_step():
    ap = test_parse.airports()
    state = {"seen": {"KL1234@2026-11-16": seen_row("KL1234", "AMS", "LIS", "2026-11-16T16:10:00", "2026-11-16T17:55:00"),
                      "KL1235@2026-11-20": seen_row("KL1235", "LIS", "AMS", "2026-11-20T10:00:00", "2026-11-20T13:45:00")}}
    todos, blocks, banners = Store(), Store(), Store()
    now = tripmail.datetime(2026, 10, 22, 8, 0)
    tripmail.run_extras(state, todos, blocks, banners, ap, now, ["AMS"])
    assert sorted(t["when"] for t in todos.items.values()) == ["2026-11-15", "2026-11-19"]  # one booking, two journeys: a to-do before each
    assert [b for b in blocks.items.values()][0] == ["2026-11-16T14:10:00+01:00", "2026-11-16T18:55:00+00:00"]
    assert list(banners.items.values()) == [{"id": "KL1234@2026-11-16", "name": "Lisbon", "start": "2026-11-16", "end": "2026-11-20"}]
    tripmail.run_extras(state, todos, blocks, banners, ap, now, ["AMS"])  # nothing changed: no calls
    assert todos.calls == ["create", "create"] and blocks.calls == ["create", "create"] and banners.calls == ["create"]
    del state["seen"]["KL1235@2026-11-20"]  # return flight cancelled
    tripmail.run_extras(state, todos, blocks, banners, ap, now, ["AMS"])
    assert len(todos.items) == 1 and len(blocks.items) == 1 and banners.items == {}


def test_two_bookings_for_one_night_give_a_todo():
    row = lambda code, start, end, **more: {"what": "stay", "provider": "Booking.com", "code": code, "place": "Testville", "start": start, "end": end, **more}
    state = {"stays": {"1": row("1", "2026-11-10", "2026-11-13", hotel="Elm House", cancel_by="2026-11-08 23:59", price="90€"),
                       "2": row("2", "2026-11-12", "2026-11-14", hotel="Oak Lodge", cancel_by="no"),
                       "3": row("3", "2026-11-14", "2026-11-15"),            # the day one ends another may begin
                       "4": row("4", "2026-11-12", "2026-11-13", cancelled=True),
                       "6": row("6", "2026-11-10", "2026-11-12", hotel="ELM House "),  # a second room of the first: no double
                       "5": {**row("5", "2026-11-10", "2026-11-14"), "what": "car"}}}
    now = tripmail.datetime(2026, 10, 22, 8, 0)
    todo = tripmail.double_todos(state, now)
    assert list(todo) == ["double:1+2"], todo
    spec = todo["double:1+2"]
    assert (spec["title"], spec["when"], spec["due"]) == ("cancel one of two bookings for 2026-11-12 in Testville", "2026-11-06", "2026-11-08")
    assert "Elm House (Booking.com, 2026-11-10 to 2026-11-13, 90€; free to cancel until 2026-11-08 23:59)" in spec["notes"]
    assert "Oak Lodge (Booking.com, 2026-11-12 to 2026-11-14; not free to cancel)" in spec["notes"]
    # with no day it is free until: today, and due the day before the shared night; past its night, nothing
    del state["stays"]["1"]["cancel_by"]
    assert [(s["when"], s["due"]) for s in tripmail.double_todos(state, now).values()] == [("2026-11-09", "2026-11-11")]
    assert tripmail.double_todos(state, tripmail.datetime(2026, 11, 13, 9, 0)) == {}
    todos, blocks, banners = Store(), Store(), Store()  # kept in step with the rest: made once, gone when one is cancelled
    tripmail.run_extras(state, todos, blocks, banners, test_parse.airports(), now, ["AMS"])
    tripmail.run_extras(state, todos, blocks, banners, test_parse.airports(), now, ["AMS"])
    assert todos.calls == ["create"]
    state["stays"]["2"]["cancelled"] = True
    tripmail.run_extras(state, todos, blocks, banners, test_parse.airports(), now, ["AMS"])
    assert todos.calls == ["create", "remove"] and todos.items == {}


def test_a_todo_to_cancel_each_new_booking():
    row = lambda code, kind, start, **more: {"what": "stay", "provider": "Booking.com", "code": code, "place": "Testville",
                                             "type": kind, "start": start, "end": "2026-11-20", "noted": "2026-10-22T08:00", **more}
    state = {"stays": {
        "1": row("1", "Flat", "2026-11-10", cancel_by="2026-11-08 23:59", link="https://example.com/1"),  # due that day
        "2": row("2", "Flat", "2026-11-12", cancel_by="2026-11-09 18:00", noted="2026-10-22T09:00"),     # the day before
        "3": row("3", "Hotel", "2026-11-12", cancel_by="no"),                     # not free to cancel: none
        "4": {**row("4", "Hotel", "2026-11-12", cancel_by="2026-11-01 23:59"), "noted": ""},  # from before: none
        "5": {**row("5", "Rental car", "2026-11-14"), "what": "car", "provider": "Testcars", "pickup": "2026-11-14 10:00"},
        "6": row("6", "Room", "2026-11-15"),                                     # no deadline known
        "7": row("7", "Room", "2026-11-15", cancel_by="2026-10-20 23:59", noted="2026-10-22T10:00"),  # already past
    }}
    now = tripmail.datetime(2026, 10, 22, 8, 0)
    todo = tripmail.cancel_todos(state, now)
    got = {k: (s["title"], s["when"], s["due"]) for k, s in todo.items()}
    assert got == {"cancel:1": ("cancel flat in Testville", "2026-11-07", "2026-11-08"),
                   "cancel:2": ("cancel flat 2 in Testville", "2026-11-07", "2026-11-08"),
                   "cancel:5": ("cancel car in Testville", "2026-11-12", "2026-11-13"),
                   "cancel:6": ("cancel room in Testville", "2026-11-13", "2026-11-14")}, got
    assert todo["cancel:1"]["notes"].splitlines()[0] == "https://example.com/1"
    assert "Free to cancel until 2026-11-08 23:59." in todo["cancel:1"]["notes"]
    assert "was not in the email" in todo["cancel:6"]["notes"]
    todos, blocks, banners = Store(), Store(), Store()
    todos.mine = [("x1", "cancel flat in Testville", "https://example.com/1")]  # made by you: left alone
    assert tripmail.yours_already(todo["cancel:6"], [("x2", "cancel hotel in Testville", "https://www.booking.com/x")])
    assert not tripmail.yours_already(todo["cancel:6"], [("x2", "cancel hotel in Elsewhere", "https://www.booking.com/x")])
    assert not tripmail.yours_already(todo["cancel:6"], [("x2", "cancel hotel in Testville", "https://agoda.com/x")])
    tripmail.run_extras(state, todos, blocks, banners, test_parse.airports(), now, ["AMS"])
    mine = lambda: sorted(t["title"] for t in todos.items.values() if not t["title"].startswith("cancel one of"))
    assert mine() == ["cancel car in Testville", "cancel flat 2 in Testville", "cancel room in Testville"], mine()
    made = len(todos.calls)
    tripmail.run_extras(state, todos, blocks, banners, test_parse.airports(), now, ["AMS"])
    assert len(todos.calls) == made  # nothing changed: no calls
    state["stays"]["1"]["cancelled"] = state["stays"]["2"]["cancelled"] = True  # yours is never cancelled here; mine is
    tripmail.run_extras(state, todos, blocks, banners, test_parse.airports(), now, ["AMS"])
    assert "cancel flat 2 in Testville" not in mine() and "remove" in todos.calls[made:]


def test_a_deadline_with_its_own_offset_in_the_town_time():
    s = tripmail.stays.Stay("booking", "stay", "ZenHotels", "8", place="Tucson", cancel_by="2027-03-07 02:59 +03:00")
    assert tripmail.local_cancel_by(s, {"tucson": "America/Phoenix"}).cancel_by == "2027-03-06 16:59"
    assert tripmail.local_cancel_by(s, {}).cancel_by == "2027-03-07 02:59"  # the town unknown: as given
    assert tripmail.local_cancel_by(tripmail.stays.replace(s, cancel_by="2027-03-07 23:59"), {}).cancel_by == "2027-03-07 23:59"


def test_google_flight_events_get_tripmail_titles():
    ap = test_parse.airports()
    assert tripmail.tripmail_title("Flight KL 1234 from AMS to LIS", ap) == "✈️ KL1234: Amsterdam - Lisbon"
    assert tripmail.tripmail_title("Flight WN 0116 from AMS to LIS", ap) == "✈️ WN0116: Amsterdam - Lisbon"
    assert tripmail.tripmail_title("Flight KL 1234 from AMS to XXX", ap) is None  # an airport not known
    assert tripmail.tripmail_title("✈️ KL1234: Amsterdam - Lisbon", ap) is None
    assert tripmail.tripmail_title("Flight to Lisbon with mum", ap) is None  # written by hand
    assert tripmail.tripmail_title("✈️ KL1234: Amsterdam AMS - Lisbon", ap) == "✈️ KL1234: Amsterdam - Lisbon"  # code not needed
    assert tripmail.tripmail_title("✈️ FD1234: Bangkok - Udon Thani", TWO) is None  # one it cannot tell stays


def test_note_stay_stamps_a_new_booking_once():
    state, now = {}, tripmail.datetime(2026, 10, 22, 8, 0)
    s = tripmail.stays.Stay("booking", "stay", provider="Booking.com", code="9", place="Testville",
                            start=tripmail.date(2026, 11, 10), end=tripmail.date(2026, 11, 12))
    tripmail.note_stay(state, s, now)
    tripmail.note_stay(state, s, tripmail.datetime(2026, 10, 25, 8, 0))  # read again later
    assert state["stays"]["9"]["noted"] == "2026-10-22T08:00"


def test_coming_bookings_set_beside_cairn():
    state = {"stays": {"1": {"what": "stay", "code": "1", "place": "Testville", "start": "2026-11-10", "end": "2026-11-13"},
                       "2": {"what": "stay", "code": "2", "place": "Elmtown", "start": "2026-11-13", "end": "2026-11-14"},
                       "3": {"what": "stay", "code": "3", "place": "Oakham", "start": "2026-11-14", "end": "2026-11-15"},
                       "4": {"what": "stay", "code": "4", "place": "Gone", "start": "2026-11-15", "end": "2026-11-16", "cancelled": True},
                       "5": {"what": "stay", "code": "5", "place": "Before", "start": "2026-10-01", "end": "2026-10-02"}}}
    cairn = [{"code": "1", "start": "2026-11-10", "end": "2026-11-12"}, {"code": "3", "start": "2026-11-14", "end": "2026-11-15"},
             {"code": "drive-1", "what": "stay", "start": "2026-11-13", "end": "2026-11-14"}]
    assert tripmail.stays_beside_cairn(state, cairn, "2026-10-22") == [
        "Cairn has the stay in Testville 2026-11-10..2026-11-13 as 2026-11-10..2026-11-12",
        "Cairn has no stay in Elmtown 2026-11-13..2026-11-14 under its booking code: one of the same days is there"]


def test_extras_skipped_banner_and_past_items():
    ap = test_parse.airports()
    state = {"seen": {"KL1234@2026-11-16": seen_row("KL1234", "AMS", "LIS", "2026-11-16T16:10:00", "2026-11-16T17:55:00"),
                      "KL1235@2026-11-20": seen_row("KL1235", "LIS", "AMS", "2026-11-20T10:00:00", "2026-11-20T13:45:00")}}
    todos, blocks, banners = Store(), Store(), Store(skip=True)  # an all-day event of the owner already covers the trip
    tripmail.run_extras(state, todos, blocks, banners, ap, tripmail.datetime(2026, 10, 22), ["AMS"])
    tripmail.run_extras(state, todos, blocks, banners, ap, tripmail.datetime(2026, 10, 22), ["AMS"])
    assert banners.calls == ["create"]  # asked once, not every run
    tripmail.run_extras(state, todos, blocks, banners, ap, tripmail.datetime(2026, 11, 17, 12, 0), ["AMS"])
    assert todos.calls.count("remove") == 0 and blocks.calls.count("remove") == 0  # past ones are left alone
    assert list(state["todos"]) == ["KL1235@2026-11-20"]  # the outbound is past; the return keeps its own to-do


def test_one_todo_per_journey_of_a_booking():
    ap = test_parse.airports()
    out, conn, back, other = (seen_row("KL1234", "AMS", "LIS", "2026-11-16T10:10:00", "2026-11-16T11:55:00"),
                              seen_row("KL1235", "LIS", "AMS", "2026-11-16T14:00:00", "2026-11-16T17:45:00"),
                              seen_row("KL1237", "LIS", "AMS", "2026-11-20T10:00:00", "2026-11-20T13:45:00"),
                              seen_row("KL1236", "AMS", "LIS", "2026-12-01T10:00:00", "2026-12-01T12:45:00"))
    other["codes"] = ["XYZ789"]
    state = {"todos": {"KL1235@2026-11-16": {"ref": "old", "spec": {"when": "2026-11-15"}}},  # a connection's own
             "seen": {"KL1234@2026-11-16": out, "KL1235@2026-11-16": conn, "KL1237@2026-11-20": back,
                      "KL1236@2026-12-01": other}}
    todos = Store()
    todos.items["old"] = {}
    tripmail.run_extras(state, todos, Store(), Store(), ap, tripmail.datetime(2026, 10, 22, 8, 0), ["AMS"])
    assert sorted(state["todos"]) == ["KL1234@2026-11-16", "KL1236@2026-12-01", "KL1237@2026-11-20"]
    assert "old" not in todos.items  # the connection shares the outbound's check-in


def test_things_script_arguments():
    spec = {"title": "check in KL1234", "when": "2026-11-15", "notes": "https://x\nBooking code: ABC123"}
    assert tripmail.ThingsTodos("✈️ Travel").args(spec) == [spec["title"], spec["notes"], "2026", "11", "15", "✈️ Travel",
                                                            "2026", "11", "15"]  # due the day it is scheduled



def test_a_trip_todo_per_new_doc_once():
    class Things:
        def __init__(self):
            self.made = []

        def trip(self, spec, key):
            self.made.append((spec, key))
            return f"t{len(self.made)}"
    state = {"docs": {"done": {
        "leg:FR1@2026-12-03": {"doc": "d9", "spec": {"what": "leg", "start": "2026-12-03", "end": "2026-12-07"}},
        "ride:x": {"doc": "d9", "spec": {"what": "leg", "mode": "bus", "start": "2026-12-03", "end": "2026-12-07"}},
        "stay:1": {"doc": "d1", "spec": {"what": "stay", "start": "2026-11-20", "end": "2026-11-22"}}}}}
    things, now = Things(), tripmail.datetime(2026, 11, 12, 9)
    tripmail.trip_todos(state, {"d9": "Malaga 2026 2"}, things, now)
    tripmail.trip_todos(state, {"d9": "Malaga 2026 2"}, things, now)  # made once
    (spec, key), = things.made
    assert key == "d9" and spec["title"] == "trip to Malaga" and spec["notes"] == "https://docs.google.com/document/d/d9/edit"
    assert (spec["when"], spec["deadline"]) == ("2026-11-14", "2026-11-29")
    assert [done for _, done in spec["checklist"]] == [True, False, False, False]  # a bus is no flight
    assert state["docs"]["todos"]["d9"]["ref"] == "t1"

def test_title_matches_any_airline_prefix():
    for title in ("EJU1234: Amsterdam - Tenerife South", "✈️ U21234: Amsterdam - Tenerife", "Flight: U2 1234 from AMS to TFS", "U21234: Amsterdam - Tenerife"):
        assert tripmail.title_has_flight(title, "U21234"), title
    assert not tripmail.title_has_flight("EJU12340: somewhere", "U21234")
    assert not tripmail.title_has_flight("Tenerife", "U21234")



def test_a_dry_run_asks_cairn_for_a_cancelled_stays_id():
    class Con:
        def stays(self):
            return [{"code": "HM9", "id": 7}]
    state = {"stays": {"HM9": {"what": "stay", "provider": "Airbnb", "code": "HM9", "place": "Faro", "start": "2026-11-01",
                               "end": "2026-11-03", "cancelled": True}}}
    tripmail.sync_stays(state, tripmail.Logged(Con(), "cairn", True), True)
    assert "contrail" not in state["stays"]["HM9"]  # a dry run remembers nothing


def test_note_stay():
    from stays import Stay
    from datetime import date
    state, now = {}, tripmail.datetime(2026, 10, 21, 12, 0)
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM1", "Faro", "Portugal", date(2026, 11, 1), date(2026, 11, 3)), now)
    assert state["stays"]["HM1"]["start"] == "2026-11-01" and "cancelled" not in state["stays"]["HM1"]
    tripmail.note_stay(state, Stay("cancel", "stay", "Airbnb", "HM1"), now)
    assert state["stays"]["HM1"]["cancelled"] is True
    tripmail.note_stay(state, Stay("cancel", "stay", "Airbnb", "HM2"), now)  # never booked here: kept, to look up in Cairn
    assert state["stays"]["HM2"]["cancelled"] is True and state["stays"]["HM2"]["end"] == "2026-10-21"
    tripmail.note_stay(state, Stay("cancel", "stay", "Airbnb", ""), now)  # no code: nothing to look up
    assert "" not in state["stays"]
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM3", "Faro", "", date(2026, 9, 1), date(2026, 9, 2)), now)
    assert "HM3" not in state["stays"]  # over for more than a month
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM1", "Faro", "", date(2026, 11, 1), date(2026, 11, 3),
                                   price="99€"), now)  # read again, the country no longer found
    assert state["stays"]["HM1"]["country"] == "Portugal" and state["stays"]["HM1"]["price"] == "99€"
    assert "cancelled" not in state["stays"]["HM1"]  # booked again



def test_name_stays():  # a stay the email names only in another script gets its English town from Claude, once
    from stays import Stay
    from datetime import date
    state, now, asked = {}, tripmail.datetime(2026, 10, 21, 12, 0), []
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM5", "北角", "", date(2026, 11, 1), date(2026, 11, 3),
                                   hint="Quiet room near the ferry pier (phone numbers in the email start +852)"), now)
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM6", "Faro", "Portugal", date(2026, 11, 3), date(2026, 11, 5)), now)
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM7", "某地", "", date(2026, 11, 5), date(2026, 11, 6)), now)

    def ask(prompt, tools=()):
        asked.append(prompt)
        return ('Sure: {"town": "Hong Kong", "area": "North Point", "country": "Hong Kong"}' if "北角" in prompt else "{}")
    tripmail.name_stays(state, ask, True)
    assert not asked and state["stays"]["HM5"]["place"] == "北角"  # a dry run asks nothing
    tripmail.name_stays(state, ask)
    assert len(asked) == 2 and "+852" in asked[0] and "ferry pier" in asked[0]  # not Faro: it has a name in English
    s = state["stays"]["HM5"]
    assert (s["place"], s["country"], s["named"]["area"]) == ("Hong Kong", "Hong Kong", "North Point"), s
    assert state["stays"]["HM7"]["place"] == "某地" and state["stays"]["HM7"]["named"] == {"from": "某地"}  # not sure
    tripmail.name_stays(state, ask)
    assert len(asked) == 2  # once
    tripmail.note_stay(state, Stay("booking", "stay", "Airbnb", "HM5", "北角", "", date(2026, 11, 1), date(2026, 11, 3),
                                   price="70€"), now)  # the email read again
    assert (state["stays"]["HM5"]["place"], state["stays"]["HM5"]["price"]) == ("Hong Kong", "70€"), state["stays"]["HM5"]


def test_car_events():  # a rental car's pick-up and drop-off in the calendar, in the town's zone
    places, now = {"faro": "Europe/Lisbon"}, tripmail.datetime(2026, 11, 1, 12, 0)
    car = {"what": "car", "provider": "Carly", "code": "C1", "place": "Faro", "start": "2026-11-12", "end": "2026-11-16",
           "pickup": "2026-11-12 09:30", "dropoff": "2026-11-16", "pickup_at": "Faro, Rua Nova 1", "dropoff_at": "Airport desk",
           "link": "https://example.com/car"}
    counter = {"what": "car", "provider": "Counter", "code": "C2", "place": "Nowhere", "start": "2026-11-20", "end": "2026-11-20"}
    state = {"stays": {"C1": car, "C2": counter, "S1": {"what": "stay", "code": "S1", "start": "2026-11-12", "end": "2026-11-16"}}}
    got = tripmail.car_events(state, places, now)
    assert got == {
        "car-up:C1": {"title": "🚗 Pick up the car: Carly", "day": "2026-11-12", "time": "09:30", "tz": "Europe/Lisbon",
                      "location": "Faro, Rua Nova 1", "notes": "Booking code: C1\nhttps://example.com/car\ntripmail"},
        "car-back:C1": {"title": "🚗 Return the car: Carly", "day": "2026-11-16", "time": "", "tz": "Europe/Lisbon",
                        "location": "Airport desk, Faro", "notes": "Booking code: C1\nhttps://example.com/car\ntripmail"},
        "car-up:C2": {"title": "🚗 Pick up the car: Counter", "day": "2026-11-20", "time": "", "tz": "",
                      "location": "Nowhere", "notes": "Booking code: C2\ntripmail"}}, got  # no return for a counter contract

    car["pickup_address"] = "1 Rua Nova, Faro"  # from the email or its PDF: the event goes there, the desk in the notes
    got = tripmail.car_events(state, places, now)["car-up:C1"]
    assert (got["location"], got["notes"].split("\n")[0]) == ("1 Rua Nova, Faro", "Desk: Faro, Rua Nova 1"), got
    del car["pickup_address"]

    class Store:
        def __init__(self):
            self.items, self.calls, self.n = {}, [], 0

        def create(self, spec):
            self.n += 1
            self.items[f"e{self.n}"] = spec
            self.calls.append("create")
            return f"e{self.n}"

        def update(self, ref, spec):
            self.items[ref] = spec
            self.calls.append("update")

        def remove(self, ref):
            del self.items[ref]
            self.calls.append("remove")
    store = Store()
    tripmail.run_car_events(state, store, places, now)
    tripmail.run_car_events(state, store, places, now)
    assert store.calls == ["create"] * 3, store.calls  # once
    car["pickup"] = "2026-11-12 10:00"  # moved
    tripmail.run_car_events(state, store, places, now)
    assert store.calls[-1] == "update" and store.items[state["car_events"]["car-up:C1"]["ref"]]["time"] == "10:00"
    car["cancelled"] = True
    tripmail.run_car_events(state, store, places, now)
    assert sorted(state["car_events"]) == ["car-up:C2"] and len(store.items) == 1
    tripmail.run_car_events(state, store, places, tripmail.datetime(2026, 11, 21, 12, 0))  # past: forgotten, not deleted
    assert state["car_events"] == {} and len(store.items) == 1


def test_airport_desks():  # a desk at an airport gets the airport as its address; one elsewhere none (no guess)
    ap = test_parse.airports()
    code = next(c for c in ap if ap[c].name)
    state = {"stays": {"A": {"what": "car", "code": "A", "place": "Town", "pickup_at": f"Town Airport ({code})", "dropoff_at": "Main Street desk"},
                       "B": {"what": "car", "code": "B", "place": code},
                       "C": {"what": "car", "code": "C", "place": code, "pickup_address": "9 Kept Road, Town"}}}
    tripmail.airport_desks(state, ap)
    there = f"{ap[code].name}, {ap[code].city}"
    assert state["stays"]["A"]["pickup_address"] == there and "dropoff_address" not in state["stays"]["A"], state
    assert state["stays"]["B"]["pickup_address"] == state["stays"]["B"]["dropoff_address"] == there
    assert state["stays"]["C"]["pickup_address"] == "9 Kept Road, Town"  # the email's stays


def test_blocks_only_in_work_hours_and_for_ground_legs():
    ap = test_parse.airports()
    state = {"seen": {"KL1234@2026-11-14": seen_row("KL1234", "AMS", "LIS", "2026-11-14T16:10:00", "2026-11-14T17:55:00")},  # Saturday
             "ground": {"bus@2026-11-17T10:00:00": {"flight": "bus:A>B", "dep": "A", "arr": "B", "dep_local": "2026-11-17T10:00:00",
                                                    "arr_local": "2026-11-17T13:00:00", "codes": [], "mode": "bus",
                                                    "tz": ["Europe/Lisbon", "Europe/Lisbon"]}}}
    todos, blocks, banners = Store(), Store(), Store()
    tripmail.run_extras(state, todos, blocks, banners, ap, tripmail.datetime(2026, 10, 22, 8, 0), ["AMS"])
    assert list(blocks.items.values()) == [["2026-11-17T08:00:00+00:00", "2026-11-17T14:00:00+00:00"]]
    assert len(todos.items) == 1  # the Saturday flight still gets its check-in to-do


def test_no_block_on_a_day_with_an_all_day_busy_event():
    ap = test_parse.airports()
    state = {"seen": {"KL1234@2026-11-16": seen_row("KL1234", "AMS", "LIS", "2026-11-16T16:10:00", "2026-11-16T17:55:00"),
                      "KL1235@2026-11-20": seen_row("KL1235", "LIS", "AMS", "2026-11-20T10:00:00", "2026-11-20T13:45:00")}}
    todos, blocks, banners = Store(), Store(), Store()
    now = tripmail.datetime(2026, 10, 22, 8, 0)
    tripmail.run_extras(state, todos, blocks, banners, ap, now, ["AMS"])
    assert len(blocks.items) == 2
    blocks.busy = ("2026-11-20",)  # the owner blocked the return day with an all-day "Busy" later
    tripmail.run_extras(state, todos, blocks, banners, ap, now, ["AMS"])
    assert list(blocks.items.values()) == [["2026-11-16T14:10:00+01:00", "2026-11-16T18:55:00+00:00"]]  # its block is removed


TWO = {"DMK": test_parse.parse.Airport("Don Mueang International Airport", "Bangkok", "Asia/Bangkok", "Thailand"),
       "BKK": test_parse.parse.Airport("Suvarnabhumi Airport", "Bangkok", "Asia/Bangkok", "Thailand"),
       "UTH": test_parse.parse.Airport("Udon Thani Airport", "Udon Thani", "Asia/Bangkok", "Thailand"),
       "SAN": test_parse.parse.Airport("San Diego International Airport", "San Diego", "America/Los_Angeles", "United States"),
       "SDM": test_parse.parse.Airport("Brown Field Municipal Airport", "San Diego", "America/Los_Angeles", "United States"),
       "NZY": test_parse.parse.Airport("North Island Naval Air Station", "San Diego", "America/Los_Angeles", "United States")}


def test_a_city_with_two_airports_names_the_airport():
    leg = tripmail.Leg("FD1234", "DMK", "UTH", None, None)
    assert tripmail.event_title(leg, TWO) == "✈️ FD1234: Bangkok - Udon Thani"  # Suvarnabhumi: not international by name
    tripmail.FLOWN.add("BKK")  # ... but you have flown from it
    try:
        assert tripmail.event_title(leg, TWO) == "✈️ FD1234: Bangkok DMK - Udon Thani"
        assert tripmail.airport_place("SAN", TWO) == "San Diego"  # a municipal field and an air base are no others
        state = {"legs": [{"flight": "FD1234", "dep": "DMK", "arr": "UTH", "dep_local": "2027-01-02T13:20:00", "event_id": "E1"},
                          {"flight": "FD1235", "dep": "UTH", "arr": "DMK", "dep_local": "2026-12-01T13:20:00", "event_id": "E2"},
                          {"flight": "C88", "dep": "Vientiane", "arr": "Vang Vieng", "dep_local": "2027-01-02T09:00:00", "event_id": "E3"}]}
        assert tripmail.retitle_targets(state, TWO, "2026-12-17") == [
            ("E1", "✈️ FD1234: Bangkok - Udon Thani", "✈️ FD1234: Bangkok DMK - Udon Thani")]  # not the past, not trains
    finally:
        tripmail.FLOWN.discard("BKK")


def test_jobs_keep_when_a_failure_began_and_say_how_to_fix_a_login():
    import tempfile
    from jobs import Jobs, fix_for, CLAUDE_FIX
    path = tripmail.Path(tempfile.mkdtemp()) / "jobs-tripmail.json"
    jobs = Jobs(path)
    err = RuntimeError("claude failed (1): Failed to authenticate: OAuth session expired and could not be refreshed")
    assert fix_for(err) == CLAUDE_FIX and fix_for(RuntimeError("timed out")) == ""
    jobs.mark("suggestions", "Suggestions", err, fix_for(err))
    since = tripmail.json.loads(path.read_text())["suggestions"]["since"]
    tripmail.time.sleep(0.01)
    jobs.mark("suggestions", "Suggestions", err, fix_for(err))
    j = tripmail.json.loads(path.read_text())["suggestions"]
    assert j["since"] == since and j["ok"] is False and "setup-token" in j["fix"]
    jobs.mark("suggestions", "Suggestions")
    assert tripmail.json.loads(path.read_text())["suggestions"]["ok"] is True
    Jobs(path, dry=True).mark("suggestions", "Suggestions", err)  # a dry run writes nothing
    assert tripmail.json.loads(path.read_text())["suggestions"]["ok"] is True


def test_landings_looked_up_and_claims_made():
    from datetime import date, datetime as dt
    from zoneinfo import ZoneInfo
    import test_claims
    ap = test_claims.AIRPORTS
    seen = {"TP1@2027-03-01": {"flight": "TP1", "dep": "AMS", "arr": "LIS", "dep_local": "2027-03-01T11:00",
                               "arr_local": "2027-03-01T13:00", "codes": ["QX1Z2Y"]},
            "TP2@2027-03-09": {"flight": "TP2", "dep": "LIS", "arr": "AMS", "dep_local": "2027-03-09T11:00",
                               "arr_local": "2027-03-09T15:00", "codes": ["QX1Z2Y"]}}
    state = {"seen": seen, "actual": {"OLD@2027-01-01": {}},
             "legs": [{"flight": "TP1", "dep_local": "2027-03-01T11:00", "arr_local": "2027-03-01T13:00",
                       "was": "2027-03-01T08:00", "was_arr": "2027-03-01T10:00", "was_at": "2027-02-27"}]}

    class Con:
        asked = []

        def actual(self, flight, day):
            self.asked.append((flight, day))
            return {"status": "Arrived", "dep": "2027-03-01T11:05", "arr": "2027-03-01T13:10", "arr_kind": "gate", "airline": "Made-up Air"}
    cache = {"month": "2027-03", "count": 0}
    now = dt(2027, 3, 1, 15, 0, tzinfo=ZoneInfo("Europe/Lisbon"))
    tripmail.look_up_landings(state, Con(), cache, 100, ap, now)
    assert Con.asked == [("TP1", date(2027, 3, 1))] and cache["count"] == 1  # TP2 not flown yet
    assert list(state["actual"]) == ["TP1@2027-03-01"] and state["actual"]["TP1@2027-03-01"]["found"] == "2027-03-01"
    tripmail.look_up_landings(state, Con(), cache, 100, ap, now)
    assert len(Con.asked) == 1  # known: not asked again
    todos = tripmail.claim_todos(state, ap, test_claims.CARRIERS, {})
    t = todos["claim:TP1@2027-03-01"]  # moved 3 h two days before: a cancellation under EU 261
    assert t["title"] == "claim EU 261 compensation for TP1: 400 € each" and "Made-up Air" in t["notes"], t


def test_bought_ticket_todos():
    from datetime import date as d
    today = d(2026, 12, 24)
    assert tripmail.bought("buy ticket for bus Quy Nhon to Hoi An", "https://12go.asia/x?date=2027-02-03&people=2", today) \
        == ("bus", "Quy Nhon", "Hoi An", d(2027, 2, 3))
    assert tripmail.bought("Book train Vientiane to Luang Prabang for 20.12", "", d(2026, 12, 1)) \
        == ("train", "Vientiane", "Luang Prabang", d(2026, 12, 20))
    assert tripmail.bought("book flight Hanoi - Hong Kong", "", today) == ("flight", "Hanoi", "Hong Kong", None)
    assert tripmail.bought("cancel bus Nha Trang - Quy Nhon", "", today) is None
    assert tripmail.bought("check in VJ1832", "", today) is None


def test_bought_tickets_ticked_off_and_rides_merged():
    from datetime import datetime as dt
    import test_claims
    state = {"ground": {
        "bus:A>B@2027-02-03T11:00:00": {"flight": "bus:A>B", "mode": "bus", "dep": "12 Le Loi", "arr": "Central Market",
                                        "dep_local": "2027-02-03T11:00:00", "arr_local": "2027-02-03T12:00:00", "codes": ["QQ1234"]},
        "bus:A>B Hoi An@2027-02-03T11:00:00": {"flight": "bus:A>B Hoi An", "mode": "bus", "dep": "12 Le Loi",
                                               "arr": "Central Market Hoi An", "dep_local": "2027-02-03T11:00:00",
                                               "arr_local": "2027-02-03T17:00:00", "codes": ["QQ1234", "777"]}},
        "legs": [{"flight": "bus:A>B Hoi An", "dep_local": "2027-02-03T11:00:00"}],
        "seen": {"KL9@2027-01-09": {"flight": "KL9", "dep": "AMS", "arr": "LIS", "dep_local": "2027-01-09T09:00",
                                    "arr_local": "2027-01-09T11:00", "codes": ["ZZ9ZZ9"]}}}
    tripmail.merge_rides(state)
    assert list(state["ground"]) == ["bus:A>B Hoi An@2027-02-03T11:00:00"]  # the one with the event stays

    class Con:
        def ground_ends(self):
            return {("bus", "2027-02-03T11:00"): [13.754, 109.21, 15.88, 108.332]}
    now = dt(2026, 12, 24, 9, 0)
    tripmail.ride_ends(state, Con(), now)
    assert state["ground"]["bus:A>B Hoi An@2027-02-03T11:00:00"]["ends"] == [13.754, 109.21, 15.88, 108.332]

    class Things:
        done = []

        def open_todos(self):
            return [("t1", "buy ticket for bus Quy Nhon to Hoi An", "https://example.com/?date=2027-02-03"),
                    ("t2", "buy ticket for bus Hoi An to Hue", "https://example.com/?date=2027-01-05"),
                    ("t3", "book flight Amsterdam to Lisbon", ""),
                    ("t4", "cancel bus Nha Trang - Quy Nhon", "")]

        def complete(self, ref, note):
            self.done.append((ref, note))
    towns = {"Quy Nhon": (13.776, 109.224), "Hoi An": (15.879, 108.335)}
    tripmail.tick_bought(state, Things(), test_claims.AIRPORTS, towns.get, now)
    assert Things.done == [("t1", "Booked: 12 Le Loi → Central Market Hoi An, 3.2.2027 11:00, booking QQ1234 (tripmail)"),
                           ("t3", "Booked: KL9, 9.1.2027 09:00, booking ZZ9ZZ9 (tripmail)")], Things.done



def test_times_flown_into_the_calendar_and_cairn():
    from datetime import datetime as dt, timezone as tz
    A = test_parse.parse.Airport
    ap = {"SGN": A("Tan Son Nhat", "Ho Chi Minh City", "Asia/Ho_Chi_Minh", "Vietnam", 10.82, 106.65),
          "PQC": A("Phu Quoc", "Phuquoc", "Asia/Ho_Chi_Minh", "Vietnam", 10.17, 103.99),
          "AMS": A("Schiphol", "Amsterdam", "Europe/Amsterdam", "Netherlands", 52.31, 4.76),
          "LIS": A("Lisbon", "Lisbon", "Europe/Lisbon", "Portugal", 38.77, -9.13)}
    seen = {"VJ1@2027-03-01": {"flight": "VJ1", "dep": "SGN", "arr": "PQC", "dep_local": "2027-03-01T12:00:00",
                               "arr_local": "2027-03-01T13:00:00", "codes": ["QQ1ZZZ"]},
            "KL2@2027-03-02": {"flight": "KL2", "dep": "AMS", "arr": "LIS", "dep_local": "2027-03-02T09:00:00",
                               "arr_local": "2027-03-02T11:00:00", "codes": ["QQ2ZZZ"]},
            "KL3@2027-03-03": {"flight": "KL3", "dep": "AMS", "arr": "LIS", "dep_local": "2027-03-03T09:00:00",
                               "arr_local": "2027-03-03T11:00:00", "codes": ["QQ3ZZZ"]}}
    state = {"seen": seen,
             "legs": [{**r, "event_id": f"E{i}", "contrail_id": i} for i, r in enumerate(seen.values(), 1)],
             "actual": {"VJ1@2027-03-01": {"tries": 1, "status": "Unknown", "dep": "", "arr": "", "final": False},
                        "KL2@2027-03-02": {"tries": 1, "status": "Arrived", "dep": "2027-03-02T09:20",
                                           "arr": "2027-03-02T11:05", "arr_kind": "gate", "final": True, "found": "2027-03-02"},
                        "KL3@2027-03-03": {"tries": 1, "status": "EnRoute", "dep": "2027-03-03T09:10", "arr": "", "final": False}}}
    tracks = {"VJ1@2027-03-01": {"landed": True, "off": "2027-03-01T05:03+00:00", "on": "2027-03-01T05:43+00:00"},
              "KL3@2027-03-03": {"landed": False, "off": "2027-03-03T08:10+00:00", "on": ""}}
    tripmail.add_tracks(state, tracks, ap, dt(2027, 3, 1, 6, 30, tzinfo=tz.utc))
    a = state["actual"]["VJ1@2027-03-01"]
    assert (a["dep"], a["arr"], a["source"], a["final"], a["status"]) == ("2027-03-01T12:03", "2027-03-01T12:43", "ADS-B", True, "Arrived"), a
    assert not state["actual"]["KL3@2027-03-03"].get("arr")  # not landed yet: AeroDataBox is asked again

    class Cal:
        done = []

        def update(self, event_id, leg, note):
            self.done.append((event_id, f"{leg.dep_local:%H:%M}", f"{leg.arr_local:%H:%M}", note))

    class Con:
        done = []

        def flown(self, cid, leg, minutes):
            self.done.append((cid, f"{leg.dep_local:%Y-%m-%d %H:%M}", minutes))

    tripmail.apply_flown(state, Cal(), Con(), ap)
    assert Cal.done == [("E1", "12:03", "12:43", "Flown: 12:03 - 12:43 (on the runway, ADS-B)"),
                        ("E2", "09:20", "11:05", "Flown: 09:20 - 11:05 (at the gate, AeroDataBox)")], Cal.done
    assert Con.done == [(1, "2027-03-01 12:03", 40), (2, "2027-03-02 09:20", 165)], Con.done
    assert state["legs"][0]["dep_local"] == "2027-03-01T12:00:00"  # the timetable's stays: tripmail knows the flight by it
    tripmail.apply_flown(state, Cal(), Con(), ap)
    assert len(Cal.done) == 2 and len(Con.done) == 2  # once
    state["actual"]["KL2@2027-03-02"]["arr"] = "2027-03-02T11:15"  # a later, better answer: again
    tripmail.apply_flown(state, Cal(), Con(), ap)
    assert Con.done[-1] == (2, "2027-03-02 09:20", 175), Con.done  # Lisbon is an hour behind

if __name__ == "__main__":
    tests = [f for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f) and hasattr(f, "__code__")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
