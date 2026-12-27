"""Tests for airportnight.py and TripDocs.airport_nights. Run: python mail/test_airportnight.py."""
import json
import sys
from datetime import date, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import airportnight as an  # noqa: E402
import tripdocs  # noqa: E402
from parse import Airport  # noqa: E402
from test_tripdocs import PLAN, TRANSPORT, FakeGoogle, rows, texts  # noqa: E402

AIRPORTS = {"AMS": Airport("Schiphol", "Amsterdam", "Europe/Amsterdam", "Netherlands"),
            "FAO": Airport("Faro", "Faro", "Europe/Lisbon", "Portugal"),
            "OPO": Airport("Francisco Sá Carneiro", "Porto", "Europe/Lisbon", "Portugal")}
NOW = datetime(2026, 11, 1, 12, 0)
SEEN = {"XX100@2026-11-14": {"flight": "XX100", "dep": "FAO", "arr": "AMS", "dep_local": "2026-11-14T06:30:00",
                             "arr_local": "2026-11-14T10:15:00"}}
ANSWER = 'Here: {"terminal": "Terminal 1", "tip": "Sleep  landside on level 0, by gate A1.\\nCafé open all night."}'


class Google(FakeGoogle):
    def docs_in(self, folder):
        return [{"id": i, "name": d["name"], "modifiedTime": "2026-10-01T10:00:00Z"} for i, d in self.docs.items()]

    def modified(self, doc_id):
        return "2026-11-01T12:00:00Z"


def doc(*plan):
    return Google({"d1": {"name": "Algarve 2026", "tables": [rows(PLAN, *plan), rows(TRANSPORT)]}})


def run(g, state, answer=ANSWER):
    asked, log = [], []
    docs = tripdocs.TripDocs(g, "folder", log.append)
    docs.airport_nights(state, AIRPORTS, NOW, lambda p, tools=(): asked.append(p) or answer)
    return asked, log


def test_mentions():
    for text in ["We sleep at the airport", "Take a night bus to airport.", "airport night", "Overnight in Faro airport",
                 "Sleeping in the airport, flight at 6"]:
        assert an.mentions(text), text
    for text in ["Airport hotel for the night", "Bus to the airport", "Night in a hostel. Airport bus at 5",
                 "Pick up the car at the airport", ""]:
        assert not an.mentions(text), text


def test_the_night_before_a_morning_flight_is_written_once():
    g = doc(["Lagos", "11–13.11.26", "Hostel", "", ""], ["Faro", "13–14.11.26", "", "", "Bus to Faro, sleep at the airport."])
    state = {"seen": dict(SEEN), "stays": {"B1": {"what": "stay", "start": "2026-11-11", "end": "2026-11-13"}}}
    asked, log = run(g, state)
    assert len(asked) == 1 and "night of 13.11.2026 at Faro (FAO)" in asked[0] and "XX100 to Amsterdam at 06:30" in asked[0], asked
    assert "sleep at the airport" in asked[0]
    got = texts(g.docs["d1"]["tables"][0])[2]
    assert got == ["Faro", "13–14.11.26", "Night at Faro airport (Terminal 1)", "",
                   "Bus to Faro, sleep at the airport.\nSleeping at the airport: Sleep landside on level 0, by gate A1. Café open all night."], got
    item = state["airport_nights"]["FAO@2026-11-13"]
    assert item["doc"] == "d1" and item["terminal"] == "Terminal 1", item
    assert run(g, state)[0] == []  # the doc and the bookings unchanged: not read again
    state["docs"]["airport_seen"] = {}
    assert run(g, state)[0] == []  # read again: the night is written already


def test_no_night_at_the_airport_with_a_bed_or_without_a_flight():
    plan = ["Faro", "13–14.11.26", "", "", "sleep at the airport"]
    booked = {"seen": dict(SEEN), "stays": {"B2": {"what": "stay", "start": "2026-11-13", "end": "2026-11-14"}}}
    assert run(doc(plan), booked)[0] == []
    late = {"seen": {"XX100@2026-11-14": {**SEEN["XX100@2026-11-14"], "dep_local": "2026-11-14T15:00:00"}}}
    assert run(doc(plan), late)[0] == []  # an afternoon flight: a night like any other
    assert run(doc(["Faro", "13–14.11.26", "Hotel Sol", "", "sleep at the airport"]), {"seen": dict(SEEN)})[0] == []  # a bed of yours


def test_a_late_landing_counts_too():
    state = {"seen": {"XX9@2026-11-13": {"flight": "XX9", "dep": "AMS", "arr": "OPO", "dep_local": "2026-11-13T21:00:00",
                                         "arr_local": "2026-11-13T23:40:00"}}}
    asked, _ = run(doc(["Porto", "13–15.11.26", "", "", "Nap at the airport, then the first train"]), state)
    assert len(asked) == 1 and "after their flight XX9 from Amsterdam lands at 23:40" in asked[0], asked


def test_a_bed_booked_later_takes_the_night_out():
    g = doc(["Faro", "13–14.11.26", "", "", "sleep at the airport"])
    state = {"seen": dict(SEEN)}
    run(g, state)
    state["stays"] = {"B3": {"what": "stay", "start": "2026-11-13", "end": "2026-11-14"}}
    _, log = run(g, state)
    assert state["airport_nights"]["FAO@2026-11-13"]["gone"] and "a bed is booked" in log[0], log
    assert texts(g.docs["d1"]["tables"][0])[1][2] == ""  # the Stay cell tripmail wrote, emptied


def test_a_failed_answer_is_asked_again():
    g = doc(["Faro", "13–14.11.26", "", "", "sleep at the airport"])
    state = {"seen": dict(SEEN)}
    _, log = run(g, state, answer="Sorry")
    assert "no airport tip" in log[0] and not state.get("airport_nights") and "d1" not in state["docs"]["airport_seen"]
    assert len(run(g, state)[0]) == 1


def test_cairn_stay():
    item = {"night": "2026-11-13", "airport": "FAO", "terminal": "Terminal 1", "tip": "Level 0."}
    s = an.cairn_stay(item, AIRPORTS)
    assert s == {"code": "airport-FAO-2026-11-13", "what": "stay", "provider": "", "place": "FAO", "country": "Portugal",
                 "start": "2026-11-13", "end": "2026-11-14", "type": "Night at the airport", "price": "",
                 "hotel": "Faro, Terminal 1", "tip": "Level 0."}, s
    assert json.loads(json.dumps(s)) == s
    assert an.nights_of((date(2026, 11, 13), date(2026, 11, 13))) == [date(2026, 11, 13)]


if __name__ == "__main__":
    tests = [f for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
