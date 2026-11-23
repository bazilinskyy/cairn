"""Tests for plan.py (check-in to-dos, busy blocks, trip banners). Run: python mail/test_plan.py."""
import sys
from datetime import date, datetime as D
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from parse import Airport  # noqa: E402
import plan  # noqa: E402

AP = {"AMS": Airport("Schiphol", "Amsterdam", "Europe/Amsterdam", "Netherlands"),
      "EIN": Airport("Eindhoven Airport", "Eindhoven", "Europe/Amsterdam", "Netherlands"),
      "LIS": Airport("Humberto Delgado", "Lisbon", "Europe/Lisbon", "Portugal"),
      "PDL": Airport("João Paulo II", "Ponta Delgada", "Atlantic/Azores", "Portugal"),
      "TFS": Airport("Tenerife South", "Tenerife", "Atlantic/Canary", "Spain"),
      "MAD": Airport("Barajas", "Madrid", "Europe/Madrid", "Spain"),
      "CDG": Airport("Charles de Gaulle", "Paris", "Europe/Paris", "France")}
HOME = ["AMS", "EIN"]
NOW = D(2026, 10, 22, 8, 0)


def row(flight, dep, arr, t0, t1, codes=("ABC123",), url=""):
    return {"flight": flight, "dep": dep, "arr": arr, "dep_local": t0.isoformat(), "arr_local": t1.isoformat(),
            "codes": list(codes), "checkin_url": url}


def test_todo_day_before_with_link():
    r = row("KL1234", "AMS", "LIS", D(2026, 11, 16, 16, 10), D(2026, 11, 16, 17, 55), url="https://example.com/ci")
    t = plan.todo(r, AP, NOW)
    assert t == {"title": "check in KL1234", "when": "2026-11-15",
                 "notes": "https://example.com/ci\nBooking code: ABC123"}


def test_todo_uses_airline_link_and_never_the_past():
    r = row("FR8302", "EIN", "TFS", D(2026, 10, 22, 19, 40), D(2026, 10, 22, 23, 40))
    t = plan.todo(r, AP, NOW)
    assert t["when"] == "2026-10-22" and t["notes"].startswith("https://www.ryanair.com/")



def test_trip_todo_first_saturday_and_last_sunday():
    now = D(2026, 11, 12, 9, 0)  # a Thursday
    t = plan.trip_todo("Faro", "https://docs.google.com/document/d/x/edit", "2026-12-03", {"leg"}, now)
    assert (t["title"], t["notes"], t["when"], t["deadline"]) == (
        "trip to Faro", "https://docs.google.com/document/d/x/edit", "2026-11-14", "2026-11-29")
    assert t["checklist"] == [["book flights", True], ["book accommodation", False], ["rent car", False], ["make plan", False]]
    assert plan.trip_todo("Faro", "", "2026-11-23", set(), now)["deadline"] == "2026-11-22"  # a Monday: the day before
    assert plan.trip_todo("Faro", "", "2026-11-22", set(), now)["deadline"] == "2026-11-15"  # a Sunday: the one before
    assert plan.trip_todo("Faro", "", "2026-11-14", set(), D(2026, 11, 14, 9))["when"] == "2026-11-14"  # a Saturday, trip
    soon = plan.trip_todo("Faro", "", "2026-11-13", {"stay"}, now)  # starts before any Saturday: today, no deadline gone by
    assert (soon["when"], soon["deadline"], soon["checklist"][1]) == ("2026-11-12", None, ["book accommodation", True])

def test_a_check_in_per_journey_of_a_booking():
    rows = {"S4151": row("S4151", "AMS", "LIS", D(2026, 10, 28, 7), D(2026, 10, 28, 9)),
            "SP564": row("SP564", "LIS", "PDL", D(2026, 10, 28, 11), D(2026, 10, 28, 12)),   # connection
            "SP543": row("SP543", "PDL", "LIS", D(2026, 11, 3, 8), D(2026, 11, 3, 11)),     # return, days later
            "S4134": row("S4134", "LIS", "AMS", D(2026, 11, 3, 13), D(2026, 11, 3, 17)),
            "KL1": row("KL1", "AMS", "CDG", D(2026, 10, 30, 8), D(2026, 10, 30, 9), codes=("XYZ789",))}
    assert sorted(plan.first_of_bookings(rows)) == ["KL1", "S4151", "SP543"]


def test_block_two_hours_before_one_after():
    r = row("KL1234", "AMS", "LIS", D(2026, 11, 16, 16, 10), D(2026, 11, 16, 17, 55))
    start, end = plan.block(r, AP)
    assert (start.isoformat(), end.isoformat()) == ("2026-11-16T14:10:00+01:00", "2026-11-16T18:55:00+00:00")


def test_trip_single_place():
    rows = [row("U21234", "AMS", "TFS", D(2031, 5, 3, 7, 0), D(2031, 5, 3, 11, 50)),
            row("U21235", "TFS", "AMS", D(2031, 5, 11, 16, 30), D(2031, 5, 11, 22, 10))]
    assert plan.trips(rows, HOME, AP) == [{"id": "U21234@2031-05-03", "name": "Tenerife", "start": "2031-05-03", "end": "2031-05-11"}]


def test_trip_several_stops_same_country_and_connections():
    rows = [row("KL1500", "AMS", "LIS", D(2026, 11, 2, 9, 0), D(2026, 11, 2, 11, 0)),
            row("S4127", "LIS", "PDL", D(2026, 11, 5, 10, 0), D(2026, 11, 5, 11, 45)),
            row("S4128", "PDL", "LIS", D(2026, 11, 9, 13, 0), D(2026, 11, 9, 16, 30)),
            row("TP662", "LIS", "AMS", D(2026, 11, 9, 18, 0), D(2026, 11, 9, 21, 45))]  # same-day connection, no stay
    assert plan.trips(rows, HOME, AP) == [{"id": "KL1500@2026-11-02", "name": "Portugal", "start": "2026-11-02", "end": "2026-11-09"}]


def test_trip_several_countries_and_open_trips():
    rows = [row("KL1", "AMS", "MAD", D(2026, 12, 1, 9, 0), D(2026, 12, 1, 11, 30)),
            row("AF2", "MAD", "CDG", D(2026, 12, 4, 9, 0), D(2026, 12, 4, 11, 0)),
            row("AF3", "CDG", "AMS", D(2026, 12, 7, 9, 0), D(2026, 12, 7, 10, 15)),
            row("KL9", "AMS", "LIS", D(2027, 1, 5, 9, 0), D(2027, 1, 5, 11, 0))]  # no return yet: no banner
    assert [t["name"] for t in plan.trips(rows, HOME, AP)] == ["Spain · France"]


def test_reconcile():
    desired = {"a": {"x": 1}, "b": {"x": 2}}
    owned = {"b": {"ref": "B", "spec": {"x": 1}}, "c": {"ref": "C", "spec": {"x": 3}}}
    assert plan.reconcile(desired, owned) == {"create": ["a"], "update": ["b"], "remove": ["c"]}



def test_work_hours():
    from zoneinfo import ZoneInfo
    ams = ZoneInfo("Europe/Amsterdam")
    t = lambda *a, tz=ams: D(*a, tzinfo=tz)
    assert not plan.in_work_hours(t(2026, 10, 22, 17, 40), t(2026, 10, 22, 22, 40))  # Thursday evening
    assert plan.in_work_hours(t(2026, 11, 16, 14, 10), t(2026, 11, 16, 18, 55))      # Monday afternoon
    assert not plan.in_work_hours(t(2026, 11, 14, 10, 0), t(2026, 11, 14, 14, 0))    # Saturday
    assert not plan.in_work_hours(t(2026, 11, 20, 17, 0), t(2026, 11, 20, 19, 0))    # Friday from 17:00
    assert not plan.in_work_hours(t(2026, 11, 20, 6, 0), t(2026, 11, 20, 9, 0))      # ends at 09:00
    assert plan.in_work_hours(t(2026, 11, 15, 22, 0), t(2026, 11, 16, 10, 0))        # overnight into Monday
    lis = ZoneInfo("Europe/Lisbon")  # 08:30 in Lisbon is 09:30 at home
    assert plan.in_work_hours(t(2026, 11, 17, 7, 0, tz=lis), t(2026, 11, 17, 8, 30, tz=lis))


def test_block_of_a_ground_leg_uses_its_station_zones():
    row = {"dep": "Lisboa (Oriente)", "arr": "Madrid", "dep_local": "2026-11-17T09:00:00", "arr_local": "2026-11-17T18:00:00",
           "tz": ["Europe/Lisbon", "Europe/Madrid"]}
    s, e = plan.block(row, {})
    assert (s.isoformat(), e.isoformat()) == ("2026-11-17T07:00:00+00:00", "2026-11-17T19:00:00+01:00")

if __name__ == "__main__":
    tests = [f for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f) and hasattr(f, "__code__")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
