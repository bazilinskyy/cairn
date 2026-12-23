"""Tests for claims.py (made-up flights and bookings). Run: python mail/test_claims.py"""
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).parent))
import claims  # noqa: E402
from parse import Airport  # noqa: E402

AIRPORTS = {"AMS": Airport("Schiphol", "Amsterdam", "Europe/Amsterdam", "Netherlands", 52.31, 4.76),
            "LIS": Airport("Lisbon", "Lisbon", "Europe/Lisbon", "Portugal", 38.77, -9.13),
            "LHR": Airport("Heathrow", "London", "Europe/London", "United Kingdom", 51.47, -0.45),
            "CAN": Airport("Baiyun", "Guangzhou", "Asia/Shanghai", "China", 23.39, 113.30),
            "BKK": Airport("Suvarnabhumi", "Bangkok", "Asia/Bangkok", "Thailand", 13.69, 100.75),
            "VTE": Airport("Wattay", "Vientiane", "Asia/Vientiane", "Laos", 17.99, 102.56),
            "SGN": Airport("Tan Son Nhat", "Ho Chi Minh City", "Asia/Ho_Chi_Minh", "Vietnam", 10.82, 106.65),
            "HAN": Airport("Noi Bai", "Hanoi", "Asia/Ho_Chi_Minh", "Vietnam", 21.22, 105.81),
            "YYZ": Airport("Pearson", "Toronto", "America/Toronto", "Canada", 43.68, -79.63),
            "JFK": Airport("Kennedy", "New York", "America/New_York", "United States", 40.64, -73.78)}
CARRIERS = {"CZ": "China", "KL": "Netherlands", "TG": "Thailand", "BA": "United Kingdom", "VJ": "Vietnam",
            "AC": "Canada", "TP": "Portugal"}
AIRLINES = {"CZ": ("CZ", "Made-up Southern"), "KL": ("KL", "Made-up Dutch")}
FOUND = {"found": "2027-03-02", "final": True}


def flight(number, dep, arr, dep_local, arr_local, code="QX1Z2Y", **kw):
    return {"id": f"{number}@{dep_local[:10]}", "flight": number, "dep": dep, "arr": arr, "dep_local": dep_local,
            "arr_local": arr_local, "codes": [code], **kw}


def gate(arr, dep=""):
    return {**FOUND, "arr": arr, "arr_kind": "gate", "dep": dep, "status": "Arrived"}


def check(flights, actual):
    return claims.claims(flights, actual, AIRPORTS, CARRIERS)


def test_distance():
    assert 1800 < claims.km(AIRPORTS["AMS"], AIRPORTS["LIS"]) < 1900
    assert 9000 < claims.km(AIRPORTS["AMS"], AIRPORTS["BKK"]) < 9300


def test_which_flights_are_looked_up_and_when():
    seen = {f["id"]: f for f in [flight("KL1", "AMS", "LIS", "2027-03-01T10:00", "2027-03-01T12:00"),
                                 flight("KL2", "LIS", "AMS", "2027-03-01T13:00", "2027-03-01T17:00"),
                                 flight("KL3", "AMS", "LIS", "2027-02-01T10:00", "2027-02-01T12:00")]}
    now = datetime(2027, 3, 1, 13, 30, tzinfo=ZoneInfo("Europe/Lisbon"))  # KL1 landed 1.5 h ago, KL2 not yet
    assert claims.due_lookups(seen, {}, AIRPORTS, now) == ["KL1@2027-03-01"]  # KL3: too long ago
    tried = {"KL1@2027-03-01": {"tries": 1, "last": (now - timedelta(hours=1)).isoformat()}}
    assert claims.due_lookups(seen, tried, AIRPORTS, now) == []  # asked an hour ago
    assert claims.due_lookups(seen, {"KL1@2027-03-01": {"final": True}}, AIRPORTS, now) == []


def test_what_a_look_keeps():
    now = datetime(2027, 3, 1, 15, 0, tzinfo=ZoneInfo("Europe/Amsterdam"))
    a = claims.record({"status": "Departed", "dep": "2027-03-01T10:40", "arr": "", "arr_kind": ""}, {}, now)
    assert not a["final"] and "found" not in a and a["tries"] == 1  # asked again later
    a = claims.record({"status": "Arrived", "dep": "", "arr": "2027-03-01T13:05", "arr_kind": "runway"}, a, now)
    assert a["final"] and a["found"] == "2027-03-01" and a["dep"] == "2027-03-01T10:40"  # what was known stays
    a = claims.record(None, {"tries": claims.TRIES - 1}, now)
    assert a["found"] == "2027-03-01"  # given up: checked with what there is


def test_eu_connection_counts_at_its_end_and_halves_under_four_hours():
    j = [flight("CZ1", "AMS", "CAN", "2027-03-01T21:40", "2027-03-02T16:00"),
         flight("CZ2", "CAN", "BKK", "2027-03-02T17:30", "2027-03-02T19:25")]
    late = check(j, {"CZ1@2027-03-01": gate("2027-03-02T18:00"), "CZ2@2027-03-02": gate("2027-03-02T22:45")})
    c = late["claim:CZ2@2027-03-02"]  # a Chinese airline, but the journey left the EU
    assert (c["law"], c["amount"]) == ("EU 261", "300 €") and len(c["flights"]) == 2, c
    assert "arrived in Bangkok 3 h 20 min late (22:45 instead of 19:25" in c["why"][0], c["why"]
    later = check(j, {"CZ1@2027-03-01": gate("2027-03-02T16:00"), "CZ2@2027-03-02": gate("2027-03-02T23:30")})
    assert later["claim:CZ2@2027-03-02"]["amount"] == "600 €"
    made_it = check(j, {"CZ1@2027-03-01": gate("2027-03-02T17:00"), "CZ2@2027-03-02": gate("2027-03-02T19:40")})
    assert made_it == {}  # the first flight late, the connection still made: nothing
    assert check(j, {"CZ1@2027-03-01": gate("2027-03-02T20:00")}) == {}  # its end not known yet


def test_no_rule_for_a_late_flight_in_asia():
    j = [flight("VJ9", "VTE", "SGN", "2027-03-01T18:45", "2027-03-01T20:45")]
    assert check(j, {"VJ9@2027-03-01": gate("2027-03-02T01:00", "2027-03-01T23:00")}) == {}  # from Laos


def test_into_the_eu_only_on_an_eu_airline():
    tg = [flight("TG1", "BKK", "AMS", "2027-03-01T00:30", "2027-03-01T07:30")]
    kl = [flight("KL5", "BKK", "AMS", "2027-03-01T00:30", "2027-03-01T07:30")]
    actual = {"TG1@2027-03-01": gate("2027-03-01T13:00"), "KL5@2027-03-01": gate("2027-03-01T13:00")}
    assert check(tg, actual) == {}
    assert check(kl, actual)["claim:KL5@2027-03-01"]["amount"] == "600 €"


def test_uk_and_intra_eu_sums():
    uk = check([flight("BA1", "LHR", "LIS", "2027-03-01T08:00", "2027-03-01T10:45")],
               {"BA1@2027-03-01": gate("2027-03-01T14:00")})["claim:BA1@2027-03-01"]
    assert (uk["law"], uk["amount"]) == ("UK 261", "350 £"), uk
    eu = check([flight("TP1", "AMS", "LIS", "2027-03-01T08:00", "2027-03-01T10:00")],
               {"TP1@2027-03-01": gate("2027-03-01T13:30")})["claim:TP1@2027-03-01"]
    assert eu["amount"] == "400 €"  # inside the EU over 1500 km
    near = check([flight("KL7", "AMS", "LHR", "2027-03-01T08:00", "2027-03-01T08:20")],
                 {"KL7@2027-03-01": gate("2027-03-01T11:30")})["claim:KL7@2027-03-01"]
    assert (near["law"], near["amount"]) == ("EU 261", "250 €")  # leaves the EU: EU 261, not UK 261


def test_landing_close_to_three_hours_is_worth_asking():
    c = check([flight("TP1", "AMS", "LIS", "2027-03-01T08:00", "2027-03-01T10:00")],
              {"TP1@2027-03-01": {**FOUND, "arr": "2027-03-01T12:50", "arr_kind": "runway", "status": "Arrived"}})
    assert c["claim:TP1@2027-03-01"]["close"]
    assert check([flight("TP1", "AMS", "LIS", "2027-03-01T08:00", "2027-03-01T10:00")],
                 {"TP1@2027-03-01": gate("2027-03-01T12:50")}) == {}  # at the gate: under three hours


def test_a_late_schedule_change_is_a_cancellation():
    moved = flight("TP1", "AMS", "LIS", "2027-03-01T11:00", "2027-03-01T13:00",
                   was="2027-03-01T08:00", was_arr="2027-03-01T10:00", was_at="2027-02-24")
    c = check([moved], {"TP1@2027-03-01": gate("2027-03-01T13:00")})["claim:TP1@2027-03-01"]  # on time, as moved
    assert c["amount"] == "400 €" and "rescheduled 5 days before" in c["why"][0], c
    early = {**moved, "was_at": "2027-02-01"}
    assert check([early], {"TP1@2027-03-01": gate("2027-03-01T13:00")}) == {}  # told 4 weeks ahead
    week = {**moved, "was_at": "2027-02-20"}  # 9 days ahead: arriving 3 h later is still within 4 h
    assert check([week], {"TP1@2027-03-01": gate("2027-03-01T13:00")}) == {}


def test_vietnam_departures():
    home = flight("VJ3", "SGN", "HAN", "2027-03-01T08:00", "2027-03-01T10:10")
    c = check([home], {"VJ3@2027-03-01": gate("2027-03-01T14:50", "2027-03-01T12:40")})["claim:vn:VJ3@2027-03-01"]
    assert (c["amount"], c["deadline"]) == ("440,000 VND", "2027-05-30"), c
    assert "left Ho Chi Minh City 4 h 40 min late" in c["why"][0]
    abroad = flight("VJ4", "SGN", "BKK", "2027-03-01T08:00", "2027-03-01T09:30")
    assert check([abroad], {"VJ4@2027-03-01": gate("2027-03-01T14:00", "2027-03-01T12:30")})["claim:vn:VJ4@2027-03-01"]["amount"] == "28 USD"
    told = {**home, "dep_local": "2027-03-01T13:00", "arr_local": "2027-03-01T15:10", "was": "2027-03-01T08:00",
            "was_arr": "2027-03-01T10:10", "was_at": "2027-02-26"}  # moved 3 days ahead: the new time is the schedule
    assert check([told], {"VJ3@2027-03-01": gate("2027-03-01T15:10", "2027-03-01T13:00")}) == {}
    assert check([{**told, "was_at": "2027-02-28"}], {"VJ3@2027-03-01": gate("2027-03-01T15:10", "2027-03-01T13:00")})  # the day before


def test_canada():
    c = check([flight("AC1", "YYZ", "JFK", "2027-03-01T08:00", "2027-03-01T09:30")],
              {"AC1@2027-03-01": gate("2027-03-01T16:00")})["claim:AC1@2027-03-01"]
    assert (c["law"], c["amount"]) == ("Canada's APPR", "700 CAD"), c


def test_the_todo():
    j = [flight("CZ1", "AMS", "CAN", "2027-03-01T21:40", "2027-03-02T16:00"),
         flight("CZ2", "CAN", "BKK", "2027-03-02T17:30", "2027-03-02T19:25")]
    c = check(j, {"CZ1@2027-03-01": gate("2027-03-02T16:00"), "CZ2@2027-03-02": gate("2027-03-02T23:30")})["claim:CZ2@2027-03-02"]
    t = claims.todo(c, AIRPORTS, AIRLINES, date(2027, 3, 3))
    assert t["title"] == "claim EU 261 compensation for CZ1, CZ2: 600 € each", t
    assert (t["when"], t["due"]) == ("2027-03-03", "2027-04-02")
    assert t["notes"].startswith("Amsterdam → Bangkok, 2027-03-01 (CZ1, CZ2, booking QX1Z2Y): arrived in Bangkok 4 h 05 min late"), t["notes"]
    assert "9," in t["notes"] and "each passenger" in t["notes"] and "Made-up Southern" in t["notes"]
    v = check([flight("VJ3", "SGN", "HAN", "2027-03-01T08:00", "2027-03-01T10:10")],
              {"VJ3@2027-03-01": gate("2027-03-01T14:50", "2027-03-01T12:40")})["claim:vn:VJ3@2027-03-01"]
    t = claims.todo({**v, "airline": "Made-up Air"}, AIRPORTS, AIRLINES, date(2027, 5, 20))
    assert t["due"] == "2027-05-30" and "Claim by 30.5.2027" in t["notes"] and "Made-up Air" in t["notes"], t


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
