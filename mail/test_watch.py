"""Tests for watch.py, the ADS-B watcher (made-up flights and sightings). Run: python mail/test_watch.py"""
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import watch  # noqa: E402
from parse import Airport  # noqa: E402

SGN = Airport("Tan Son Nhat", "Ho Chi Minh City", "Asia/Ho_Chi_Minh", "Vietnam", 10.82, 106.65)
PQC = Airport("Phu Quoc", "Phuquoc", "Asia/Ho_Chi_Minh", "Vietnam", 10.17, 103.99)
AIRPORTS = {"SGN": SGN, "PQC": PQC}


def utc(hhmm, day="2027-03-01"):
    return datetime.fromisoformat(f"{day}T{hhmm}:00+00:00")


def p(hhmm, alt, lat, lon, gs=200):
    return [utc(hhmm).isoformat(timespec="seconds"), alt, gs, lat, lon]


def test_callsigns():
    icao = {"VJ": ["VJC", "RAC"], "KL": ["KLM"]}
    assert watch.callsigns("VJ341", icao) == ["VJC341", "RAC341"]
    assert watch.callsigns("KL0601", icao) == ["KLM601", "KLM0601"]  # with and without the zero
    assert watch.callsigns("XX12", icao) == [] and watch.callsigns("bus:A>B", icao) == []


def test_watching_from_an_hour_before_to_four_after():
    seen = {"VJ1@2027-03-01": {"flight": "VJ1", "dep": "SGN", "arr": "PQC", "dep_local": "2027-03-01T12:00:00",
                               "arr_local": "2027-03-01T13:00:00"},
            "VJ2@2027-03-02": {"flight": "VJ2", "dep": "SGN", "arr": "PQC", "dep_local": "2027-03-02T12:00:00",
                               "arr_local": "2027-03-02T13:00:00"}}
    # 12:00 in Vietnam is 05:00 UTC
    assert watch.watching(seen, AIRPORTS, utc("03:59")) == []
    assert watch.watching(seen, AIRPORTS, utc("04:00")) == ["VJ1@2027-03-01"]
    assert watch.watching(seen, AIRPORTS, utc("10:00")) == ["VJ1@2027-03-01"]
    assert watch.watching(seen, AIRPORTS, utc("10:01")) == []


def test_sightings_of_an_answer():
    now = utc("05:30").timestamp() * 1000
    got = watch.sightings({"now": now, "ac": [{"flight": "VJC1  ", "alt_baro": 3000, "gs": 180.4, "lat": 10.8, "lon": 106.6,
                                               "seen_pos": 30},
                                              {"flight": "VJC1", "alt_baro": "ground", "gs": 0, "lat": 10.8, "lon": 106.6},
                                              {"flight": "VJC1", "alt_baro": 1000}]})  # no position: left out
    assert got == [[utc("05:29").replace(second=30).isoformat(), 3000, 180, 10.8, 106.6],
                   [utc("05:30").isoformat(), "ground", 0, 10.8, 106.6]], got


def test_takeoff_and_landing():
    track = [p("05:02", 2000, 10.85, 106.55), p("05:10", 25000, 10.6, 105.5), p("05:34", 3000, 10.25, 104.1),
             p("05:36", 1000, 10.2, 104.02), p("05:40", "ground", 10.17, 103.99, 10)]
    off, on = watch.flown(track, SGN, PQC)
    assert off == utc("05:01"), off  # 2000 ft at 2000 ft a minute
    assert on == utc("05:37"), on    # the last low sighting plus a minute's descent, before the one on the ground
    # not seen on the ground: the last sighting of all, low near the airport, is the landing
    off, on = watch.flown(track[:4], SGN, PQC)
    assert on == utc("05:37"), on
    # last seen high or far away: no landing; first seen high: no takeoff
    assert watch.flown(track[1:3] + [p("05:38", 9000, 10.2, 104.0)], SGN, PQC) == (None, None)
    # an old ground sighting at the departure airport does not count as landed
    assert watch.flown([p("04:50", "ground", 10.82, 106.65, 0)] + track[:2], SGN, PQC)[1] is None


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
