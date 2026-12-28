"""Tests for parse.py. Run: python mail/test_parse.py (no pytest needed)."""
import email
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import parse  # noqa: E402

AIRPORTS_DAT = "\n".join([
    '580,"Amsterdam Airport Schiphol","Amsterdam","Netherlands","AMS","EHAM",52.3086,4.76389,-11,1,"E","Europe/Amsterdam","airport","OurAirports"',
    '1229,"Adolfo Suárez Madrid–Barajas Airport","Madrid","Spain","MAD","LEMD",40.4719,-3.56264,1998,1,"E","Europe/Madrid","airport","OurAirports"',
    '1638,"Humberto Delgado Airport (Lisbon Portela Airport)","Lisbon","Portugal","LIS","LPPT",38.7813,-9.13592,374,0,"E","Europe/Lisbon","airport","OurAirports"',
    '1636,"João Paulo II Airport","Ponta Delgada","Portugal","PDL","LPPD",37.7412,-25.6979,259,-1,"E","Atlantic/Azores","airport","OurAirports"',
    '1626,"Faro Airport","Faro","Portugal","FAO","LPFR",37.0144,-7.96591,24,0,"E","Europe/Lisbon","airport","OurAirports"',
    '585,"Eindhoven Airport","Eindhoven","Netherlands","EIN","EHEH",51.4501,5.37453,74,1,"E","Europe/Amsterdam","airport","OurAirports"',
    '3797,"John F Kennedy International Airport","New York","United States","JFK","KJFK",40.6398,-73.7789,13,-5,"A","America/New_York","airport","OurAirports"',
    '1678,"Francisco de Sá Carneiro Airport","Porto","Portugal","OPO","LPPR",41.2481,-8.68139,228,0,"E","Europe/Lisbon","airport","OurAirports"',
    '1627,"Santa Maria Airport","Santa Maria Island","Portugal","SMA","LPAZ",36.9714,-25.1706,308,-1,"E","Atlantic/Azores","airport","OurAirports"',
    '1633,"Lajes Airport","Lajes (terceira Island)","Portugal","TER","LPLA",38.7618,-27.0908,180,-1,"E","Atlantic/Azores","airport","OurAirports"',
    '1239,"Alicante International Airport","Alicante","Spain","ALC","LEAL",38.2822,-0.558156,142,1,"E","Europe/Madrid","airport","OurAirports"',
    '1489,"Budapest Liszt Ferenc International Airport","Budapest","Hungary","BUD","LHBP",47.4369,19.2556,495,1,"E","Europe/Budapest","airport","OurAirports"',
    '1526,"Bologna Guglielmo Marconi Airport","Bologna","Italy","BLQ","LIPE",44.5354,11.2887,123,1,"E","Europe/Rome","airport","OurAirports"',
    '1382,"Charles de Gaulle International Airport","Paris","France","CDG","LFPG",49.0128,2.55,392,1,"E","Europe/Paris","airport","OurAirports"',
    '4317,"Kalaleh Airport","Kalaleh","Iran","KLM","OINE",37.3833,55.452,0,3.5,"E","Asia/Tehran","airport","OurAirports"',
    '9999,"No Code Field","Nowhere","Nowhere",\\N,"XXXX",0,0,0,0,"U",\\N,"airport","OurAirports"',
    '10209,"Beijing Daxing International Airport","Beijing","China","PKX","ZBAD",39.509945,116.41092,98,8,"U",\\N,"airport","OurAirports"',
])


def airports(tmp=HERE / ".test_airports.dat"):
    tmp.write_text(AIRPORTS_DAT, encoding="utf-8")
    try:
        return parse.load_airports(tmp)
    finally:
        tmp.unlink()


AIRLINES_DAT = "\n".join([
    '3090,"KLM Royal Dutch Airlines","","KL","KLM","KLM","Netherlands","Y"',
    '4296,"Ryanair","","FR","RYR","RYANAIR","Ireland","Y"',
    '2297,"easyJet","","U2","EZY","EASY","United Kingdom","Y"',
    '5461,"Wizz Air","","W6","WZZ","WIZZ AIR","Hungary","Y"',
    '4254,"SATA International","","S4","RZO","AIR AZORES","Portugal","Y"',
    '4255,"SATA Air Acores","","SP","SAT","SATA","Portugal","Y"',
    '137,"Air France","","AF","AFR","AIRFRANS","France","Y"',
    '4319,"TAP Portugal","","TP","TAP","AIR PORTUGAL","Portugal","Y"',
    '1767,"China Southern Airlines","","CZ","CSN","CHINA SOUTHERN","China","Y"',
    '9998,"Defunct Air","","KL","KLX","","Nowhere","N"',
])


def airlines(tmp=HERE / ".test_airlines.dat"):
    tmp.write_text(AIRLINES_DAT, encoding="utf-8")
    try:
        return parse.load_airlines(tmp)
    finally:
        tmp.unlink()


def parsed(name):
    return parse.parse_email(fixture(name), airports(), airlines())


def legs(p):
    return [(l.flight, l.dep, l.arr, l.dep_local, l.arr_local) for l in p.legs]


def fixture(name):
    return email.message_from_bytes((HERE / "fixtures" / f"{name}.eml").read_bytes())


def html_of(msg):
    return next(p.get_payload(decode=True).decode(p.get_content_charset() or "utf-8")
                for p in msg.walk() if p.get_content_type() == "text/html")


def test_load_airports():
    ap = airports()
    assert ap["AMS"].tz == "Europe/Amsterdam"
    assert ap["PDL"].tz == "Atlantic/Azores"
    assert ap["LIS"].city == "Lisbon"
    assert "XXXX" not in ap and "PKX" not in ap and len(ap) == 15  # no time zone in the file


def test_airport_without_zone_gets_its_citys():
    tmp = HERE / ".test_airports.dat"
    tmp.write_text(AIRPORTS_DAT, encoding="utf-8")
    try:
        ap = parse.load_airports(tmp, lambda lat, lon: "Asia/Shanghai" if 39 < lat < 40 and 116 < lon < 117 else "")
    finally:
        tmp.unlink()
    assert ap["PKX"].tz == "Asia/Shanghai" and ap["AMS"].tz == "Europe/Amsterdam"


def test_html_to_text_tables():
    text = parse.html_to_text("<table><tr><td>16:10</td><td>MAD</td></tr></table><p>A<br>B</p>")
    assert "16:10 | MAD" in text.splitlines()
    assert "A" in text.splitlines() and "B" in text.splitlines()


def test_jsonld_flight():
    html = """<script type="application/ld+json">{"@context": "http://schema.org", "@type": "FlightReservation",
      "reservationNumber": "ABC123", "reservationFor": {"@type": "Flight", "flightNumber": "1234",
      "airline": {"@type": "Airline", "iataCode": "KL"},
      "departureAirport": {"@type": "Airport", "iataCode": "MAD"}, "departureTime": "2026-11-16T16:10:00+01:00",
      "arrivalAirport": {"@type": "Airport", "iataCode": "AMS"}, "arrivalTime": "2026-11-16T19:15:00+01:00"}}</script>"""
    legs = parse.jsonld_legs(html, airports())
    assert len(legs) == 1
    leg = legs[0]
    assert (leg.flight, leg.dep, leg.arr) == ("KL1234", "MAD", "AMS")
    assert leg.codes == ("ABC123",)
    assert leg.dep_local == datetime(2026, 11, 16, 16, 10)
    assert leg.arr_local == datetime(2026, 11, 16, 19, 15)
    assert leg.complete


def test_jsonld_offset_converted_to_airport_time():
    html = """<script type="application/ld+json">[{"@type": "FlightReservation", "reservationNumber": "ABC123",
      "reservationFor": {"flightNumber": "TP1234", "airline": {"iataCode": "TP"},
      "departureAirport": {"iataCode": "LIS"}, "departureTime": "2026-11-16T09:00:00Z",
      "arrivalAirport": {"iataCode": "AMS"}, "arrivalTime": "2026-11-16T11:45:00Z"}}]</script>"""
    leg = parse.jsonld_legs(html, airports())[0]
    assert leg.flight == "TP1234"  # airline prefix not doubled
    assert leg.dep_local == datetime(2026, 11, 16, 9, 0)    # Lisbon is UTC+0 in November
    assert leg.arr_local == datetime(2026, 11, 16, 12, 45)  # Amsterdam is UTC+1


def test_jsonld_fixture_with_empty_reservation_number():
    leg = parse.jsonld_legs(html_of(fixture("booking_flights_jsonld")), airports() | {"BUD": parse.Airport("Budapest", "Budapest", "Europe/Budapest")})[0]
    assert (leg.flight, leg.dep, leg.arr, leg.codes) == ("W62202", "EIN", "BUD", ())
    assert leg.dep_local == datetime(2026, 11, 26, 21, 15)


def test_microdata_fixture():
    ap = airports() | {"ALC": parse.Airport("Alicante", "Alicante", "Europe/Madrid")}
    leg = parse.jsonld_legs(html_of(fixture("ryanair_nl")), ap)[0]
    assert (leg.flight, leg.dep, leg.codes) == ("FR8302", "EIN", ("DEF456",))
    assert leg.arr == ""  # empty in the markup: text rules fill it in
    assert leg.dep_local == datetime(2026, 11, 20, 7, 15)
    assert not leg.complete


def test_load_airlines():
    al = airlines()
    assert al["KL"] == ("KL", "KLM Royal Dutch Airlines") and al["KLM"] == ("KL", "KLM Royal Dutch Airlines")
    assert al["EZY"][0] == "U2"


D = datetime


def test_klm_nl_booking():
    p = parsed("klm_nl_booking")
    assert p.kind == "booking"
    assert legs(p) == [("KL1234", "AMS", "LIS", D(2026, 11, 16, 16, 10), D(2026, 11, 16, 17, 55))]
    assert p.legs[0].codes == ("ABC123",)
    assert p.passengers == ["Jan Testers"]


def test_ryanair_microdata_filled_from_text():
    p = parsed("ryanair_nl")
    assert p.kind == "booking"
    assert legs(p) == [("FR8302", "EIN", "ALC", D(2026, 11, 20, 7, 15), D(2026, 11, 20, 9, 50))]
    assert p.legs[0].codes == ("DEF456",)
    assert parse.is_passenger(p.passengers, ["Jan Testers"])


def test_round_trip():
    p = parsed("easyjet_round_trip")
    assert p.kind == "booking"
    assert legs(p) == [("U27891", "AMS", "OPO", D(2027, 3, 5, 11, 40), D(2027, 3, 5, 13, 10)),
                       ("U27892", "OPO", "AMS", D(2027, 3, 12, 15, 5), D(2027, 3, 12, 18, 35))]
    assert all(l.codes == ("KQX7Z2T",) for l in p.legs)
    assert parse.is_passenger(p.passengers, ["Jan Testers"])


def test_gotogate_change():
    p = parsed("gotogate_change")
    assert p.kind == "change"
    assert legs(p) == [("S4127", "LIS", "PDL", D(2026, 10, 29, 10, 0), D(2026, 10, 29, 11, 45)),
                       ("SP412", "PDL", "SMA", D(2026, 10, 29, 13, 30), D(2026, 10, 29, 14, 5)),
                       ("SP517", "SMA", "TER", D(2026, 11, 4, 13, 50), D(2026, 11, 4, 14, 55)),
                       ("S4140", "TER", "LIS", D(2026, 11, 4, 18, 55), D(2026, 11, 4, 22, 15))]
    assert p.legs[0].codes[0] == "ABC123"
    assert parse.is_passenger(p.passengers, ["Jan Testers"])



def test_date_heading_above_each_flight():
    """China Southern puts each flight's date in a heading above its table; it must not date the flight before."""
    p = parsed("csair_date_headings")
    assert p.kind == "booking"
    assert [(l.flight, l.dep_local, l.arr_local) for l in p.legs] == [
        ("CZ111", D(2026, 12, 15, 21, 40), D(2026, 12, 16, 16, 0)), ("CZ222", D(2026, 12, 16, 17, 0), D(2026, 12, 16, 18, 55)),
        ("CZ333", D(2027, 1, 12, 8, 10), D(2027, 1, 12, 11, 25)), ("CZ444", D(2027, 1, 12, 14, 40), D(2027, 1, 12, 18, 35))]
    assert parse.is_passenger(p.passengers, ["Jan Testers"])

def test_overnight():
    p = parsed("edreams_nl_overnight")
    assert p.kind == "booking"
    assert legs(p) == [("KL1702", "MAD", "AMS", D(2026, 11, 16, 22, 30), D(2026, 11, 17, 1, 5))]
    leg = p.legs[0]
    assert leg.codes == ("ABC123", "11112222333") and leg.agency == "eDreams 11112222333"
    dep, arr = leg.instants(airports())
    assert arr - dep == timedelta(hours=2, minutes=35)  # the stated duration


def test_rebooking_has_old_legs():
    p = parsed("klm_rebooked")
    assert p.kind == "change"
    assert legs(p) == [("AF1229", "BLQ", "CDG", D(2026, 12, 7, 6, 50), D(2026, 12, 7, 8, 40)),
                       ("AF1840", "CDG", "AMS", D(2026, 12, 7, 11, 30), D(2026, 12, 7, 13, 0))]
    assert [(l.flight, l.dep, l.arr, l.dep_local) for l in p.old_legs] == [("KL1642", "BLQ", "AMS", D(2026, 12, 6, 17, 0))]
    assert p.legs[0].codes == ("GHI654",) and p.old_legs[0].codes == ("GHI654",)


def test_booking_jsonld_code_from_text():
    p = parsed("booking_flights_jsonld")
    assert p.kind == "booking"
    assert legs(p) == [("W62202", "EIN", "BUD", D(2026, 11, 26, 21, 15), D(2026, 11, 26, 23, 20))]
    assert p.legs[0].codes == ("QWE321", "40-0000000001") and p.legs[0].agency == "Booking.com 40-0000000001"


def test_ignored():
    for name in ("booking_checkin_reminder", "google_price_alert"):
        assert parsed(name).kind == "other", name


def test_synthetic_cancel():
    p = parsed("synthetic_cancel_nl")
    assert p.kind == "cancel"
    assert [(l.flight, l.dep, l.arr, l.codes) for l in p.legs] == [("KL1234", "AMS", "LIS", ("ABC123",))]


def test_other_passenger():
    p = parsed("synthetic_other_passenger")
    assert p.passengers == ["Anna Testers"]
    assert not parse.is_passenger(p.passengers, ["Jan Testers"])
    assert parse.is_passenger([], ["Jan Testers"])
    assert parse.is_passenger(["TESTERS/JAN MR"], ["Jan Testers"])
    assert parse.is_passenger(["Dhr. JAN TÉSTERS"], ["Jan Testers"])


def test_looks_like_flight():
    assert parsed("klm_nl_booking").looks_like_flight
    blank = email.message_from_string("Subject: hello\nFrom: a@example.com\nContent-Type: text/html\n\n<p>Lunch at 12:30?</p>")
    p = parse.parse_email(blank, airports(), airlines())
    assert p.kind == "other" and not p.looks_like_flight and p.legs == []


def test_hotel_and_train_give_no_flights():
    p = parsed("hotel_booking")
    assert p.legs == [] and not p.looks_like_flight
    assert all(l.mode == "train" for l in parsed("ns_train").legs)  # trains, not flights


def test_action_needed_is_other():
    assert parsed("gotogate_action_needed").kind == "other"


def test_reply_and_forward_are_other():
    msg = fixture("klm_nl_booking")
    del msg["Subject"]
    for subject in ("Re: Boeking bevestigd", "[Gotogate] Re: Child Ticket: ABC123", "FW: Boeking bevestigd"):
        del msg["Subject"]
        msg["Subject"] = subject
        assert parse.parse_email(msg, airports(), airlines()).kind == "other", subject


def test_gotogate_order_update():
    p = parsed("gotogate_order_update")
    assert p.kind == "change"
    assert legs(p) == [("S4127", "LIS", "PDL", D(2026, 10, 29, 10, 0), D(2026, 10, 29, 11, 45)),
                       ("SP412", "PDL", "SMA", D(2026, 10, 29, 13, 30), D(2026, 10, 29, 14, 5))]


def test_unresolved_city_keeps_flight_and_day():
    p = parsed("easyjet_city_names")
    assert [(l.flight, l.dep, l.when) for l in p.legs] == [("U27891", "", date(2027, 3, 5)), ("U27892", "", date(2027, 3, 12))]


def test_codes_are_not_flight_numbers():
    al = {"CV": ("CV", "Cargolux"), "V3": ("V3", "Carpatair"), "NL": ("NL", "Shaheen"), "EC": ("EC", "easyJet Europe")}
    assert parse._flights("Booking V33IPW, reference CV6LTG", al) == []
    assert parse._flights("IBAN NL87 ABNA 0000", al) == ["NL87"]  # shape alone is not enough: context decides
    assert parse._flights("Flight number : EC9236", al) == ["EC9236"]


def test_latest_date():
    assert parsed("gotogate_order_update").latest_date == date(2026, 10, 29)
    assert parsed("klm_nl_booking").latest_date == date(2026, 11, 16)


def test_jsonld_flight_number_punctuation():
    html = """<script type="application/ld+json">{"@type": "FlightReservation", "reservationNumber": "ABC123",
      "reservationFor": {"flightNumber": "IU-863", "airline": {"iataCode": "IU"},
      "departureAirport": {"iataCode": "MAD"}, "departureTime": "2026-11-16T16:10:00",
      "arrivalAirport": {"iataCode": "AMS"}, "arrivalTime": "2026-11-16T18:45:00"}}</script>"""
    leg = parse.jsonld_legs(html, airports())[0]
    assert leg.flight == "IU863" and leg.when == date(2026, 11, 16)


def test_instants_dst():
    ap = airports()
    after = parse.Leg("S41234", "LIS", "PDL", datetime(2026, 10, 29, 10, 0), datetime(2026, 10, 29, 11, 45), ("ABC123",))
    dep, arr = after.instants(ap)
    assert dep.astimezone(timezone.utc).replace(tzinfo=None) == datetime(2026, 10, 29, 10, 0)
    assert arr.astimezone(timezone.utc).replace(tzinfo=None) == datetime(2026, 10, 29, 12, 45)
    before = parse.Leg("S41234", "LIS", "PDL", datetime(2026, 10, 21, 10, 0), datetime(2026, 10, 21, 11, 45), ("ABC123",))
    dep, arr = before.instants(ap)
    assert dep.astimezone(timezone.utc).replace(tzinfo=None) == datetime(2026, 10, 21, 9, 0)
    assert arr.astimezone(timezone.utc).replace(tzinfo=None) == datetime(2026, 10, 21, 11, 45)


def test_booking_price():
    assert parse.booking_price(["Flight KL1234", "Total price", "EUR 240.50", "Price per adult EUR 120"]) == "240.50€"
    assert parse.booking_price(["Ticket price: 13.90€"]) == "13.90€"
    assert parse.booking_price(["Totaalbedrag € 1.234,56"]) == "1234.56€"
    assert parse.booking_price(["Booking code ABC123", "PIN 708383"]) == ""
    assert parse.booking_price(["Ticket Price Taxes and Fees", "270.00 EUR EUR 954.60", "Payment Amount", "EUR 1,224.60"]) == "1224.60€"
    assert parsed("booking_flights_jsonld").price == "29.92€"


def test_airports_by_name_near_the_flight():
    Airport = parse.Airport
    ap = {"SGN": Airport("Tan Son Nhat International Airport", "Ho Chi Minh City", "Asia/Saigon", "Vietnam"),
          "PQC": Airport("Phu Quoc International Airport", "Phuquoc", "Asia/Saigon", "Vietnam"),
          "DAD": Airport("Da Nang International Airport", "Danang", "Asia/Saigon", "Vietnam"),
          "AMS": Airport("Amsterdam Airport Schiphol", "Amsterdam", "Europe/Amsterdam", "Netherlands")}
    pdf = ["Travix Nederland B.V.", "1102 BR Amsterdam"] + ["..."] * 20 + [
        "25 december 2026", "Ho Chi Minhstad", "Internationale luchthaven Tan Son", "Nhat", "Phu Quoc",
        "Internationale Luchthaven Phú", "Quốc", "VietJet Air", "Vluchtnummer: VJ341"]
    assert parse.named_airports(pdf, "VJ341", ap) == ["SGN", "PQC"]  # not the address far from the flight
    assert parse.named_airports(["Vertrek uit Đà Nẵng", "VJ 722", "Aankomst in Phu Quoc"], "VJ722", ap) == ["DAD", "PQC"]
    assert parse.named_airports(["Vertrek uit Ho Chi Minhstad", "VJ341"], "VJ341", ap) == []
    change = ["Vertrek", "Referentie airline:QQ1ZZZ", "Ho Chi Minhstad > Phu Quoc", "VJ341", "Vertrek:", "11:40, 25 dec. 2026",
              "Internationale luchthaven Tan Son Nhat", "Aankomst:", "12:40, 25 dec. 2026", "Internationale Luchthaven Phú Quốc"]
    assert parse.named_airports(change, "VJ341", ap) == ["SGN", "PQC"]  # the labels, not the heading's order


def test_booking_numbers_of_shops_and_agencies():
    al = {"VJ": ("VJ", "VietJet"), "CZ": ("CZ", "China Southern")}
    assert parse._codes(["Your Booking (Go260000000000000001)", "has been paid successfully."], al) == ([], ["Go260000000000000001"])
    assert parse._codes(["Boekingsnummer:", "VW-12345678", "Online inchecknummer", "QWE123"], al) == (["QWE123"], ["VW-12345678"])
    assert parse.is_pnr("VFS123") and parse.is_pnr("WJEBABCD") and not parse.is_pnr("VW-12345678") and not parse.is_pnr("26100000000")
    assert parse.merge_codes(["VW-12345678"], ["QWE123", "VW-12345678"]) == ["QWE123", "VW-12345678"]  # the airline's first
    assert parse.merge_codes(["VFS123", "WJEBABCD"], ["WJEBABCD"]) == ["VFS123", "WJEBABCD"]


def test_markup_with_the_citys_code_and_the_airports_name():
    """Travelfrom: name "DMK", iataCode "BKK" (Bangkok's city code, also Suvarnabhumi's): Don Mueang."""
    two = {"DMK": parse.Airport("Don Mueang International Airport", "Bangkok", "Asia/Bangkok", "Thailand"),
           "BKK": parse.Airport("Suvarnabhumi Airport", "Bangkok", "Asia/Bangkok", "Thailand"),
           "UTH": parse.Airport("Udon Thani Airport", "Udon Thani", "Asia/Bangkok", "Thailand")}
    assert parse._airport({"name": "DMK", "iataCode": "BKK"}, two) == "DMK"
    assert parse._airport({"name": "UTH", "iataCode": "UTH"}, two) == "UTH"
    assert parse._airport({"name": "Suvarnabhumi", "iataCode": "BKK"}, two) == "BKK"
    assert parse._airport({"name": "UTH", "iataCode": "BKK"}, two) == "BKK"  # another city's airport: the code wins


def test_airline_layouts():
    cathay = ["Mon 03 May 2027 | AA1000 | EMBRAER 175", "SFO08:15", "1h 25m", "LAX09:40", "Terminal 1",
              "Mon 03 May 2027 | CX100 | BOEING 777-300ER", "LAX23:10", "15h 10m", "HKG06:20+2",
              "AA1000 > CX100|SFOtoHKG|Economy Light"]
    assert [(l.flight, l.dep, l.arr, l.dep_local, l.arr_local) for l in parse._layout_legs("x@cathaypacific.com", "", cathay)] == [
        ("AA1000", "SFO", "LAX", datetime(2027, 5, 3, 8, 15), datetime(2027, 5, 3, 9, 40)),
        ("CX100", "LAX", "HKG", datetime(2027, 5, 3, 23, 10), datetime(2027, 5, 5, 6, 20))]
    xiamen = ('<span>12/ May/ 2027</span>'
              '<p class="way__top"> <span>MF8000</span><span></span><span>738</span><span>Booking class:S</span></p>'
              '<table><tr><td>08:00</td><td>(CAN)Guangzhou Baiyun International T2</td></tr>'
              '<tr><td>09:30</td><td>(FOC)Fuzhou Changle International T2</td></tr></table>'
              '<p class="way__top"> <span>MF800</span><span></span><span>789</span></p>'
              '<table><tr><td>09:00</td><td>(FOC)Fuzhou Changle International T2</td></tr>'
              '<tr><td>16:00</td><td>(AMS)Schiphol</td></tr></table>')
    assert [(l.flight, l.dep, l.arr, l.dep_local, l.arr_local) for l in parse._layout_legs("noreply@xiamenair.com", xiamen, [])] == [
        ("MF8000", "CAN", "FOC", datetime(2027, 5, 12, 8, 0), datetime(2027, 5, 12, 9, 30)),
        ("MF800", "FOC", "AMS", datetime(2027, 5, 13, 9, 0), datetime(2027, 5, 13, 16, 0))]  # leaves the next day
    frontier = ["Outbound Trip: 05/14/2027", "Flight", "#1000", "Departs", "DEN", "09:10 AM", "Denver",
                "Arrives", "PHX", "10:25 AM", "Phoenix"]
    assert [(l.flight, l.dep, l.arr, l.dep_local, l.arr_local) for l in parse._layout_legs("flights@t.flyfrontier.com", "", frontier)] == [
        ("F91000", "DEN", "PHX", datetime(2027, 5, 14, 9, 10), datetime(2027, 5, 14, 10, 25))]
    southwest = ["Confirmation # QZX9KT", "Flight:", "Thursday, 05/20/2027", "Est. Travel Time: 2h 05m", "Basic",
                 "FLIGHT", "WN", "#1234", "DEPARTS", "OAK 08:15PM", "Oakland", "ARRIVES", "PHX 11:20PM", "Phoenix"]
    assert [(l.flight, l.dep, l.arr, l.dep_local, l.arr_local) for l in parse._layout_legs("southwestairlines@ifly.southwest.com", "", southwest)] == [
        ("WN1234", "OAK", "PHX", datetime(2027, 5, 20, 20, 15), datetime(2027, 5, 20, 23, 20))]
    assert parse._codes(southwest, {"WN": ("WN",)})[0] == ["QZX9KT"]
    assert parse._passengers(["Passenger information", "Mr Testers Jan (Adult)", "Green Member CX000****000"], []) == ["Mr Testers Jan"]


if __name__ == "__main__":
    tests = [f for n, f in sorted(globals().items()) if n.startswith("test_")]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
