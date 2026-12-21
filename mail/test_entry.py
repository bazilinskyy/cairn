"""Tests for entry.py and tripmail.entry_todos. Run: python mail/test_entry.py (no pytest needed)."""
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import entry  # noqa: E402
import tripmail  # noqa: E402

AP = {c: SimpleNamespace(country=n, city=t) for c, n, t in [
    ("AMS", "Netherlands", "Amsterdam"), ("CAN", "China", "Guangzhou"), ("BKK", "Thailand", "Bangkok"),
    ("DMK", "Thailand", "Bangkok"), ("UTH", "Thailand", "Udon Thani"), ("VTE", "Laos", "Vientiane"),
    ("SGN", "Vietnam", "Ho Chi Minh City"), ("PQC", "Vietnam", "Phu Quoc"), ("HAN", "Vietnam", "Hanoi"),
    ("HKG", "Hong Kong", "Hong Kong"), ("LHR", "United Kingdom", "London"), ("JFK", "United States", "New York")]}


def row(flight, dep, arr, t0, t1):
    return {"flight": flight, "dep": dep, "arr": arr, "dep_local": t0, "arr_local": t1, "codes": ["ABC123"]}


TRIP = {  # a made-up trip: a connection in China, Thailand, overland to Laos, Vietnam, home through Hong Kong
    "XX1@2030-12-15": row("XX1", "AMS", "CAN", "2030-12-15T21:40:00", "2030-12-16T16:00:00"),
    "XX2@2030-12-16": row("XX2", "CAN", "BKK", "2030-12-16T17:00:00", "2030-12-16T18:55:00"),
    "XX3@2030-12-18": row("XX3", "DMK", "UTH", "2030-12-18T13:20:00", "2030-12-18T14:30:00"),
    "XX4@2030-12-23": row("XX4", "VTE", "SGN", "2030-12-23T18:45:00", "2030-12-23T20:45:00"),
    "XX5@2030-12-23": row("XX5", "SGN", "PQC", "2030-12-23T22:00:00", "2030-12-23T23:00:00"),
    "XX6@2031-01-09": row("XX6", "HAN", "HKG", "2031-01-09T09:35:00", "2031-01-09T12:35:00"),
    "XX7@2031-01-12": row("XX7", "HKG", "AMS", "2031-01-12T14:40:00", "2031-01-12T18:35:00"),
}


def test_a_form_for_each_country_entered():
    got = tripmail.entry_todos(TRIP, AP, datetime(2030, 12, 1), ["AMS"])
    # China is a connection (and wants no form), Thailand and Vietnam do, a domestic flight is no new entry
    assert sorted(got) == ["entry:XX2@2030-12-16", "entry:XX4@2030-12-23"]
    th, vn = got["entry:XX2@2030-12-16"], got["entry:XX4@2030-12-23"]
    assert th["title"] == "fill in Thailand Digital Arrival Card (TDAC)"
    assert (th["when"], th["due"]) == ("2030-12-13", "2030-12-16")  # opens 3 days ahead, due the day you land
    assert vn["notes"].startswith("https://prearrival.immigration.gov.vn\nArriving 23.12. 20:45 in Ho Chi Minh City (XX4).")
    assert "One for each traveller" in vn["notes"] and "20.12. 20:45" in vn["notes"]


def test_late_and_past_entries():
    got = tripmail.entry_todos(TRIP, AP, datetime(2030, 12, 22, 9, 0), ["AMS"])
    assert list(got) == ["entry:XX4@2030-12-23"]  # Thailand is past; Vietnam's window is open: scheduled today
    assert (got["entry:XX4@2030-12-23"]["when"], got["entry:XX4@2030-12-23"]["due"]) == ("2030-12-22", "2030-12-23")


def test_a_connection_to_a_third_country_needs_no_form():
    legs = [{"flight": "A", "dep_local": "2030-05-01T08:00:00", "arr_local": "2030-05-01T10:00:00",
             "dep_country": "Netherlands", "arr_country": "Thailand"},
            {"flight": "B", "dep_local": "2030-05-01T13:00:00", "arr_local": "2030-05-01T15:00:00",
             "dep_country": "Thailand", "arr_country": "Vietnam"}]
    assert [c for c, _ in entry.entries(legs)] == ["Vietnam"]
    legs[1]["dep_local"] = "2030-05-02T13:00:00"  # a night in Bangkok first: Thailand's form too
    assert [c for c, _ in entry.entries(legs)] == ["Thailand", "Vietnam"]


def test_travel_authorisations_and_home():
    trip = {"Y1@2030-06-01": row("Y1", "AMS", "LHR", "2030-06-01T08:00:00", "2030-06-01T08:30:00"),
            "Y2@2030-06-05": row("Y2", "LHR", "JFK", "2030-06-05T10:00:00", "2030-06-05T13:00:00"),
            "Y3@2030-06-10": row("Y3", "JFK", "AMS", "2030-06-10T18:00:00", "2030-06-11T08:00:00")}
    got = tripmail.entry_todos(trip, AP, datetime(2030, 5, 1), ["AMS"])
    assert sorted(t["title"] for t in got.values()) == ["fill in ESTA for the United States", "fill in UK ETA"]
    uk = got["entry:Y1@2030-06-01"]
    assert (uk["when"], uk["due"]) == ("2030-05-11", "2030-06-01") and "tick this off if yours still is" in uk["notes"]
    assert tripmail.entry_todos(trip, AP, datetime(2030, 5, 1), ["LHR"]).keys() == {"entry:Y2@2030-06-05"}  # not home


def test_things_gets_the_due_day():
    spec = {"title": "fill in X", "when": "2030-12-20", "due": "2030-12-23", "notes": "https://x"}
    assert tripmail.ThingsTodos("✈️ Travel").args(spec)[-3:] == ["2030", "12", "23"]


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
