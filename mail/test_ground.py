"""Tests for ground.py (trains, buses, ferries). Run: python mail/test_ground.py (no pytest needed)."""
import shutil
import sys
from datetime import datetime as D
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ground  # noqa: E402
import parse  # noqa: E402
import test_parse  # noqa: E402

# GeoNames cities1000 rows: id, name, asciiname, alternatenames, lat, lon, class, code, country, cc2,
# admin1-4, population, elevation, dem, timezone, modified
CITIES = [("Breda", "", 180000, "Europe/Amsterdam"), ("Brussels", "Bruxelles,Brussel", 1019022, "Europe/Brussels"),
          ("Chambéry", "", 59000, "Europe/Paris"), ("Grenoble", "", 158000, "Europe/Paris"),
          ("Madurai", "", 909908, "Asia/Kolkata"), ("Chennai", "Madras", 4681087, "Asia/Kolkata"),
          ("Lisbon", "Lisboa", 517802, "Europe/Lisbon"), ("Porto", "", 249633, "Europe/Lisbon"),
          ("Beja", "", 21000, "Europe/Lisbon"), ("Évora", "Evora", 56000, "Europe/Lisbon"),
          ("Kuala Lumpur", "", 1453975, "Asia/Kuala_Lumpur"), ("Vientiane", "", 196731, "Asia/Vientiane"),
          ("Luang Prabang", "", 47378, "Asia/Vientiane"), ("Porto", "", 800, "America/Sao_Paulo")]


def cities(tmp=HERE / ".test_cities.txt"):
    tmp.write_text("\n".join("\t".join([str(i), n, n, alt, "0", "0", "P", "PPL", "XX", "", "", "", "", "", str(pop), "", "0", tz, "2026-01-01"])
                             for i, (n, alt, pop, tz) in enumerate(CITIES)), encoding="utf-8")
    try:
        return ground.load_cities(tmp)
    finally:
        tmp.unlink()


def parsed(name):
    return parse.parse_email(test_parse.fixture(name), test_parse.airports(), test_parse.airlines(), cities())


def legs(p):
    return [(l.mode, l.flight, l.dep, l.arr, l.dep_local, l.arr_local) for l in p.legs]


def test_station_tz():
    c = cities()
    assert ground.station_tz("Bruxelles Midi", c, "Europe/Amsterdam") == "Europe/Brussels"
    assert ground.station_tz("Lisboa (Sete Rios)", c, "Europe/Amsterdam") == "Europe/Lisbon"
    assert ground.station_tz("Porto (Campanhã)", c, "Europe/Amsterdam") == "Europe/Lisbon"  # the bigger Porto wins
    assert ground.station_tz("Evora", c, "x") == "Europe/Lisbon"
    assert ground.station_tz("Nowhere Halt", c, "Europe/Amsterdam") == "Europe/Amsterdam"


def test_ns_international_train():
    p = parsed("ns_train")
    assert p.kind == "booking"
    assert legs(p) == [("train", "EC9236", "Breda", "Bruxelles Midi", D(2026, 12, 14, 13, 42), D(2026, 12, 14, 15, 17)),
                       ("train", "EC9255", "Bruxelles Midi", "Breda", D(2026, 12, 15, 16, 44), D(2026, 12, 15, 18, 19))]
    l = p.legs[0]
    assert (l.dep_tz, l.arr_tz, l.codes, l.arr_guess) == ("Europe/Amsterdam", "Europe/Brussels", ("TRAIN12",), False)


def test_ns_international_older_layout():
    # 'Outward' / route / 'Departure: <date> at HH:MM': not the payment date nor 'Travel time: 01:30' / 'Changes:'
    p = parsed("ns_train_old")
    assert legs(p) == [("train", "", "Breda", "Bruxelles Central/Brussel Centraal", D(2026, 12, 21, 16, 42), D(2026, 12, 21, 18, 12)),
                       ("train", "", "Bruxelles Central/Brussel Centraal", "Breda", D(2026, 12, 24, 12, 50), D(2026, 12, 24, 14, 18))]
    assert p.legs[1].arr_tz == "Europe/Amsterdam"


def test_sncf_journey_without_arrival():
    p = parsed("sncf_ground")
    assert legs(p) == [("train", "", "Chambéry", "Grenoble", D(2026, 12, 11, 9, 14), D(2026, 12, 11, 10, 14))]
    assert p.legs[0].arr_guess and p.legs[0].codes == ("TRN123", "TRN456") and p.legs[0].dep_tz == "Europe/Paris"


def test_redbus_twelve_hour_times():
    p = parsed("redbus_ground")
    assert legs(p) == [("bus", "", "Madurai", "Chennai", D(2027, 1, 14, 21, 45), D(2027, 1, 14, 23, 35))]
    assert p.legs[0].codes[0] == "FRE0000000" and p.legs[0].dep_tz == "Asia/Kolkata"


def test_flix_markup():
    p = parsed("flix_bus")
    assert legs(p) == [("bus", "", "Lisboa (Oriente)", "Porto (Campanhã)", D(2026, 11, 21, 9, 30), D(2026, 11, 21, 13, 0))]
    assert p.legs[0].codes == ("3000000001",) and p.legs[0].dep_tz == "Europe/Lisbon"


def test_flix_cancel_by_code():
    p = parsed("flix_cancel")
    assert p.kind == "cancel" and p.legs == [] and "3000000001" in p.codes


def test_twelvego_markup_keeps_clock_time():
    p = parsed("twelvego_bus")
    assert legs(p) == [("bus", "", "Kuala Lumpur (KL Sentral)", "Kuala Lumpur (Klia1)", D(2026, 12, 5, 18, 0), D(2026, 12, 5, 19, 0))]
    assert p.legs[0].dep_tz == "Asia/Kuala_Lumpur"


def test_repeated_markup_counts_once():
    msg = test_parse.fixture("twelvego_bus")
    html = msg.get_payload(decode=True).decode()
    block = html[html.index("<script"):html.index("</script>") + 9]
    twice = html.replace(block, block + block)
    found = ground.legs("x@b.12go.asia", "", twice, parse.html_to_text(twice).split("\n"), D(2026, 10, 20), cities(),
                        "Europe/Amsterdam", "bus")
    assert len(found) == 1


def test_twelvego_markup_with_its_departure_as_arrival():
    """12Go's first markup block gives the departure time as the arrival: the second block's arrival wins."""
    msg = test_parse.fixture("twelvego_bus")
    html = msg.get_payload(decode=True).decode()
    block = html[html.index("<script"):html.index("</script>") + 9]
    wrong = block.replace('"arrivalTime": "2026-12-05T19:00:00+07:00"', '"arrivalTime": "2026-12-05T18:00:00+07:00"')
    assert wrong != block
    both = html.replace(block, wrong + block)
    found = ground.legs("x@b.12go.asia", "", both, parse.html_to_text(both).split("\n"), D(2026, 10, 20), cities(),
                        "Europe/Amsterdam", "bus")
    assert [(l.arr_local, l.arr_guess) for l in found] == [(D(2026, 12, 5, 19, 0), False)]


def test_twelvego_receipt():
    """The receipt: route and departure; the stops are no towns, so the time zone of where you stay."""
    p = parsed("twelvego_receipt")
    assert legs(p) == [("bus", "", "12 Test Street", "Riverside Hospital", D(2027, 1, 5, 19, 30), D(2027, 1, 5, 20, 30))]
    assert p.legs[0].arr_guess and p.legs[0].codes[0] == "AAXX0000" and p.kind == "booking"
    assert p.legs[0].dep_tz == "Europe/Amsterdam"  # without stays: home
    asked = []
    zone = lambda day, side: asked.append((day, side)) or "Asia/Ho_Chi_Minh"
    p = parse.parse_email(test_parse.fixture("twelvego_receipt"), test_parse.airports(), test_parse.airlines(), cities(),
                          "Europe/Amsterdam", zone)
    assert (p.legs[0].dep_tz, p.legs[0].arr_tz) == ("Asia/Ho_Chi_Minh", "Asia/Ho_Chi_Minh")
    assert asked == [(D(2027, 1, 5).date(), "dep"), (D(2027, 1, 5).date(), "arr")]


def test_a_town_in_the_name_beats_the_stay():
    p = parse.parse_email(test_parse.fixture("lcr_train"), test_parse.airports(), test_parse.airlines(), cities(),
                          "Europe/Amsterdam", lambda day, side: "Asia/Tokyo")
    assert (p.legs[0].dep_tz, p.legs[0].arr_tz) == ("Asia/Vientiane", "Asia/Vientiane")


def test_laos_china_railway():
    p = parsed("lcr_train")
    assert legs(p) == [("train", "D88", "Vientiane Station", "Luang Prabang Station", D(2027, 1, 3, 14, 5), D(2027, 1, 3, 15, 5))]
    assert p.legs[0].arr_guess and p.legs[0].codes[0] == "GW00000000" and p.kind == "booking"
    assert p.legs[0].dep_tz == "Asia/Vientiane"


def test_laos_china_railway_arrival_from_the_timetable():
    assert ground.lcr_arrival("C82", "Vientiane Station", "Luang Prabang Station", D(2027, 1, 3, 12, 54)) == D(2027, 1, 3, 15, 14)
    assert ground.lcr_arrival("C91", "Luang Prabang Station", "Vang Vieng Station", D(2027, 1, 3, 12, 28)) == D(2027, 1, 3, 13, 34)
    assert ground.lcr_arrival("V159", "Oudomxay", "Kasi Station", D(2027, 1, 3, 15, 13)) == D(2027, 1, 3, 17, 29)
    assert ground.lcr_arrival("C82", "Vientiane Station", "Luang Prabang Station", D(2027, 1, 3, 13, 0)) is None  # another timetable
    assert ground.lcr_arrival("C82", "Luang Prabang Station", "Vientiane Station", D(2027, 1, 3, 15, 20)) is None  # the other way
    assert ground.lcr_arrival("C82", "Vientiane Station", "Luang Prabang Station", D(2026, 11, 3, 12, 54)) is None  # before it

def test_rede_expressos():
    p = parsed("rne_bus")
    assert legs(p) == [("bus", "", "Lisboa (Sete Rios)", "Beja", D(2026, 11, 28, 8, 0), D(2026, 11, 28, 12, 45))]
    assert p.legs[0].codes[0] == "1R00TESTX"


def test_ground_instants_use_station_zones():
    l = parsed("ns_train").legs[0]
    dep, arr = l.instants({})
    assert dep.utcoffset().total_seconds() == 3600 and str(arr.tzinfo) == "Europe/Brussels"


def test_flights_unchanged():
    assert parsed("klm_nl_booking").legs[0].mode == "flight"
    assert parsed("hotel_booking").legs == []


def test_atlanticoline_ferry_from_its_pdf():
    # the email body only says "see the attachment"; the journeys, ports and booking number are in the PDF ticket,
    # whose "Passengers" column header must not be taken for names
    if not shutil.which("osascript"):
        return  # PDFs are read with macOS PDFKit
    p = parsed("atlanticoline_ferry")
    assert p.kind == "booking" and p.passengers == []
    assert legs(p) == [("ferry", "", "Santa Cruz das Flores", "Vila Nova do Corvo", D(2026, 11, 14, 10, 0), D(2026, 11, 14, 10, 40)),
                       ("ferry", "", "Vila Nova do Corvo", "Santa Cruz das Flores", D(2026, 11, 14, 16, 0), D(2026, 11, 14, 16, 40))]
    assert {(l.dep_tz, l.arr_tz, l.codes) for l in p.legs} == {("Atlantic/Azores", "Atlantic/Azores", ("123456",))}


TWELVEGO_PDF = ["ITINERARY: Test Hotel - 12 Test Street, Test Travel", "From: Test Hotel", "To: 12 Test Street",
                "Date: 05 Jan 2027 07:30 (7:30 AM)", "Estimated Arrival 05 Jan 2027 11:00 (11:00 AM)", "TripNo: AAXX0001",
                "PASSENGERS Adult 2", "Jan Testers (01 Jan 1990, Passport X0000000)",
                "Mia Testers (02 Feb 1992, Passport X0000001)", "INFORMATION",
                "ITINERARY: Airport - Centre, Test Bus", "Date: 01 Sep 2026 (Pick-up time 18:10)",
                "Estimated Arrival 01 Sep 2026 18:55 (6:55 PM)"]


def test_twelvego_pdf_gives_the_arrival_and_every_passenger():
    from parse import Leg
    t0 = D(2027, 1, 5, 7, 30)
    guess = Leg("", "Test Hotel", "12 Test Street", t0, D(2027, 1, 5, 8, 30), ("AAXX0001",), "", t0.date(), "bus",
                "Asia/Ho_Chi_Minh", "Asia/Ho_Chi_Minh", True)
    pick_up = Leg("", "Airport", "Centre", D(2026, 9, 1, 18, 10), D(2026, 9, 1, 19, 10), (), "", None, "bus", "UTC", "UTC", True)
    known = Leg("", "A", "B", D(2027, 1, 5, 7, 30), D(2027, 1, 5, 9), (), "", None, "bus", "UTC", "UTC", False)
    a, b, c = ground.pdf_arrivals([guess, pick_up, known], TWELVEGO_PDF)
    assert a.arr_local == D(2027, 1, 5, 11) and not a.arr_guess
    assert b.arr_local == D(2026, 9, 1, 18, 55) and not b.arr_guess
    assert c == known  # an arrival from the email itself is kept
    assert ground.pdf_passengers(TWELVEGO_PDF) == ["Jan Testers", "Mia Testers"]


if __name__ == "__main__":
    tests = [f for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f) and hasattr(f, "__code__")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
