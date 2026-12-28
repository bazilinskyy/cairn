"""Tests for stays.py (hotel, Airbnb and rental car emails; fixtures are anonymised). Run: python mail/test_stays.py."""
import email
import email.message
import sys
from datetime import date, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import stays  # noqa: E402

FIX = Path(__file__).parent / "fixtures"


def load(name):
    return stays.parse_email(email.message_from_bytes((FIX / name).read_bytes()))


def test_booking_partner_offer():  # the newer layout: "Confirmation:", "You paid", "See confirmation online"
    s = load("booking_partner_offer.eml")
    assert (s.kind, s.provider, s.code, s.place, s.country) == ("booking", "Booking.com", "1111222233334444555", "Bangkok", "Thailand"), s
    assert (s.start, s.end, s.price) == (date(2026, 12, 16), date(2026, 12, 18), "20€"), s
    assert s.link == "https://secure.booking.com/tpi_confirmation.en-us.html?aid=1;auth_key=TESTKEY", s


def test_car_price_from_the_payment_summary():
    assert stays._transaction(["Transactievaluta: EUR", "Transactiebedrag: 14.75"]) == "14.75€"
    assert stays._transaction(["Transaction currency: USD", "Transaction amount: 120.00"]) == "120 USD"
    assert stays._transaction(["Transactiebedrag: 14.75"]) == ""


def test_localrent_car():
    s = load("localrent_voucher.eml")
    assert (s.kind, s.what, s.provider, s.code, s.place, s.country) == ("booking", "car", "Localrent", "1234567", "Nha Trang", ""), s
    assert (s.start, s.end, s.price, s.link) == (date(2026, 12, 29), date(2027, 1, 1), "100 USD", "https://example.com/localrent-booking-page"), s
    assert (s.pickup, s.dropoff, s.pickup_at, s.dropoff_at) == ("2026-12-29 09:00", "2027-01-01 09:00", "Nha Trang, Rental office",
                                                                 "Nha Trang, Rental office"), s


def test_car_pickup_and_dropoff_times():  # the time and desk after the pick-up and drop-off labels, in each layout
    s = load("discovercars_nl.eml")
    assert (s.pickup, s.dropoff, s.pickup_at) == ("2026-11-12 10:00", "2026-11-15 10:00", "Centrum, Porto, Portugal"), s
    s = load("vipcars_nl.eml")
    assert (s.pickup, s.dropoff, s.pickup_at) == ("2026-12-03 11:00", "2026-12-09 11:00", "Bangkok stadscentrum"), s
    s = load("localrent_voucher.eml")  # the address from the voucher PDF's lines, in brackets after the desk
    pdf = ["Car rental voucher", "Pick up / Получение", "Nha Trang / Нячанг", "Rental office / Офис ( 12 Test Road, North Town, Province )",
           "29.12.2026", "09:00", "Drop off / Возврат", "Nha Trang", "Rental office ( 12 Test Road, North Town, Province )", "01.01.2027"]
    got = stays._car_times(["Pickup", "29.12.2026", "Nha Trang, Rental office"], s, datetime(2026, 11, 15), pdf)
    assert (got["pickup_at"], got["pickup_address"], got["dropoff_address"]) == (
        "Nha Trang, Rental office", "12 Test Road, North Town, Province", "12 Test Road, North Town, Province"), got
    assert stays._desk_address(["Te betalen bedrag: | THB 4.500,00", "Rua Nova 12, 8000-123 Faro", "Centrum, Porto"], datetime(2026, 1, 1)) == \
        "Rua Nova 12, 8000-123 Faro"
    assert stays._desk_address(["12 nov 2026, 10:00", "Centrum, Porto, Portugal"], datetime(2026, 1, 1)) == ""
    assert stays._desk_address(["Adres Planta -1, Terminal 2, Test Airport"], datetime(2026, 1, 1)) == "Planta -1, Terminal 2, Test Airport"
    assert [stays._clock(x) for x in ("4:30 PM", "12 nov 2026, 10:00", "03-12-2026 . 11:00", "64.20 EUR", "10.00 uur")] == \
        ["16:30", "10:00", "11:00", "", "10:00"]


def test_booking_hotel():
    s = load("hotel_booking.eml")
    assert (s.kind, s.what, s.provider, s.code) == ("booking", "stay", "Booking.com", "5000000001"), s
    assert (s.place, s.country) == ("Brussels", "Belgium"), s
    assert (s.start, s.end) == (date(2026, 12, 16), date(2026, 12, 17)), s
    assert (s.type, s.price) == ("Hotel", "99€"), s
    assert s.hotel == stays._name(s.hotel) != "", s
    assert s.link == "https://secure.booking.com/confirmation.en-gb.html?aid=1;auth_key=TESTKEY", s


def test_booking_cancel():
    s = load("booking_cancel.eml")
    assert (s.kind, s.provider, s.code, s.place) == ("cancel", "Booking.com", "5000000001", "Brussels"), s
    assert (s.start, s.end) == (date(2026, 12, 16), date(2026, 12, 17)), s


def test_airbnb():
    s = load("airbnb_booking.eml")
    assert (s.kind, s.what, s.provider, s.code) == ("booking", "stay", "Airbnb", "HMTEST0001"), s
    assert (s.place, s.country) == ("Annecy", "France"), s
    assert (s.start, s.end) == (date(2026, 6, 15), date(2026, 6, 18)), s
    assert (s.type, s.price) == ("Room", "64.50€"), s
    assert s.link == "https://www.airbnb.com/trips/v1/reservation-details/ro/RESERVATION2_CHECKIN/HMTEST0001", s


def test_hint_for_a_place_in_another_script():  # what the email says before its dates, and its phones' calling codes
    lines = ["You’re all set for 北角", "https://www.airbnb.com/?src=x", "QUIET ROOM NEAR THE FERRY PIER [https://x.test/1]",
             "Entire home/apt hosted by Sam", "Check-in Checkout", "Sat, Jan 9, 2027 Mon, Jan 11, 2027",
             "Message host [https://x.test/2]+852", "1234 5678 [tel:+852 1234 5678]"]
    h = stays._hint(lines)
    assert h.startswith("You’re all set for 北角 QUIET ROOM NEAR THE FERRY PIER Entire home/apt hosted by Sam"), h
    assert h.endswith("(phone numbers in the email start +852)") and "1234" not in h, h
    assert stays._hint(["You're all set for Faro", "Check-in"]) == "You're all set for Faro"


def test_airbnb_cancel():
    s = load("airbnb_cancel.eml")
    assert (s.kind, s.provider, s.code) == ("cancel", "Airbnb", "HMTEST0001"), s
    assert (s.start, s.end) == (date(2026, 6, 15), date(2026, 6, 18)), s


def test_discovercars():
    s = load("discovercars_nl.eml")
    assert (s.kind, s.what, s.provider, s.code) == ("booking", "car", "DiscoverCars", "D000000001"), s
    assert (s.place, s.country) == ("Porto", "Portugal"), s
    assert (s.start, s.end) == (date(2026, 11, 12), date(2026, 11, 15)), s
    assert (s.type, s.price) == ("Rental car", "64.20€"), s
    assert s.link == "https://www.discovercars.com/nl/reservation/show/D000000001/dGVzdA==", s


def test_agoda_hotel():  # the web page behind the app link; free until the first "Until" after "Free Cancellation"
    s = load("agoda_hotel.eml")
    assert (s.kind, s.what, s.provider, s.code, s.place, s.country) == ("booking", "stay", "Agoda", "1800000001", "Tucson", "United States"), s
    assert (s.start, s.end, s.type, s.price, s.paid, s.cancel_by) == (date(2027, 3, 10), date(2027, 3, 12), "Hotel", "120.50 USD", "later", "2027-03-07 23:59"), s
    assert (s.hotel, s.link) == ("Example Inn Tucson Downtown", "https://www.agoda.com/account/editbooking.html?bookingId=T0=="), s


def test_zenhotels_hostel():  # country first in the address; the deadline keeps its own offset for tripmail
    s = load("zenhotels_hostel.eml")
    assert (s.kind, s.provider, s.code, s.place, s.country, s.type) == ("booking", "ZenHotels", "800000001", "Tucson", "United States", "Hostel"), s
    assert (s.start, s.end, s.cancel_by, s.link) == (date(2027, 3, 10), date(2027, 3, 12), "2027-03-07 02:59 +03:00", ""), s
    assert (s.hotel, s.address) == ("Example Beach - Hostel", "12 Example Street, Tucson, United States"), s


def test_kayak_car():
    s = load("kayak_car.eml")  # the company's own code, not KAYAK's; one desk for both ends
    assert (s.kind, s.what, s.provider, s.code, s.place) == ("booking", "car", "Budget", "Q123ABC4567", "Tucson"), s
    assert (s.start, s.end, s.pickup, s.dropoff) == (date(2027, 3, 10), date(2027, 3, 12), "2027-03-10 09:30", "2027-03-12 18:15"), s
    assert s.pickup_at == s.dropoff_at == "Budget", s
    assert s.pickup_address == s.dropoff_address == "100 Example Road, Tucson, AZ 85700", s


def test_vipcars():
    s = load("vipcars_nl.eml")
    assert (s.kind, s.what, s.provider, s.code) == ("booking", "car", "VIPCars", "G00000001"), s
    assert s.place == "Bangkok", s
    assert (s.start, s.end) == (date(2026, 12, 3), date(2026, 12, 9)), s
    assert s.price == "4500 THB", s
    assert s.link.startswith("https://www.vipcars.com/voucher/?id=G00000001"), s


def test_not_stays():
    for name in ("booking_flights_jsonld.eml", "booking_checkin_reminder.eml", "klm_nl_booking.eml"):
        assert load(name) is None, name


def test_types():
    for name, want in [("Test Hostel", "Hostel"), ("Bed in 6-bed dorm", "Hostel"), ("Sea View Apartment", "Flat"),
                       ("Entire rental unit hosted by A", "Flat"), ("Room hosted by A", "Room"),
                       ("Guest house Test", "Room"), ("Villa Test", "House"), ("Home hosted by A", "House"),
                       ("Grand Plaza", "Hotel")]:
        assert stays.type_of(name) == want, name


def test_price():
    assert stays.price("€ 1,234.50") == "1234.50€"
    assert stays.price("MYR 1.234,00") == "1234 MYR"
    assert stays.price("9.00 EUR") == "9€"
    assert stays.price("Rs. 2,759.40") == "2759.40 INR"
    assert stays.price("Rp 240,241") == "240241 IDR"
    assert stays.price("Total Price HK$ 671.22") == "671.22 HKD"  # not US dollars
    assert stays.price("US$ 30") == "30 USD" and stays.price("$ 30") == "30 USD" and stays.price("S$45") == "45 SGD"
    assert stays.price("773.760 ₫") == "773760 VND" and stays.price("฿ 1,200") == "1200 THB"
    assert stays.price("nothing") == ""


def test_tracked_link():
    url = "https://x.r.eu-west-1.awstrack.me/L0/https:%2F%2Fwww.example.com%2Freservation%2Fshow%2FD1/1/abc=123"
    assert stays._untrack(url) == "https://www.example.com/reservation/show/D1"


def mail(sender, subject, body):
    m = email.message.EmailMessage()
    m["From"], m["Subject"], m["Date"] = sender, subject, "Mon, 03 Jun 2024 18:27:57 +0000"
    m.set_content(body)
    return stays.parse_email(m)


def test_couchsurfing_accepted():  # the dates in the language the host's app uses
    s = mail("noreply@marketing.couchsurfing.com", "HOST79 accepted your request",
             "Logo\niOS App\nHOST79 (\nhttps://example.com/u )\n\nKrakow, Lesser Poland, Poland\n •\n240\n references\n"
             " Accepted:\n\nwto, 18 cze, 2024 –\nśro, 19 cze, 2024\n Confirm or cancel your stay")
    assert (s.kind, s.what, s.provider, s.place, s.country) == ("booking", "stay", "Couchsurfing", "Krakow", "Poland"), s
    assert (s.start, s.end, s.code) == (date(2024, 6, 18), date(2024, 6, 19), "cs-host79-20240618"), s


def test_couchsurfing_after_the_stay():  # the same stay (same code) after it, in the older layout
    s = mail("noreply@couchsurfing.com", "How was your stay with Host Name?",
             "| Host Name [](http://example.com) Amman, Amman Governorate, Jordan • 18 References • 41 Friends |\n"
             "| Feedback Required: Thu, 30 Aug, 2018 – Sat, 1 Sep, 2018 Would you stay with Host Name again? |")
    assert (s.place, s.country, s.start, s.end, s.code) == ("Amman", "Jordan", date(2018, 8, 30), date(2018, 9, 1), "cs-hostname-20180830"), s


def test_couchsurfing_hosting_is_not_a_stay():  # someone asking to stay with you
    assert mail("noreply@notifications.couchsurfing.com", 'Guest requested to stay with you: "Hey" - Couchsurfing',
                "Guest Plymouth, England • 2 references 1 night Requested: Mon, 15 Sep, 2025 – Tue, 16 Sep, 2025") is None


def test_bewelcome_accepted():
    body = ("Dear me,\n\nHost\\_Porto has replied to your hosting request.\n\nHi!\n\n##### Request details\n\n"
            " You can stay with Host\\_Porto.\n\n Arrival:\n Monday, December 2, 2024\n Departure:\n Tuesday, December 3, 2024\n")
    s = mail("message@bewelcome.org", "Re: Visiting Porto for a day on the way to Azores  (accepted)", body)
    assert (s.provider, s.place, s.start, s.end, s.code) == ("BeWelcome", "Porto", date(2024, 12, 2), date(2024, 12, 3), "bw-host_porto-20241202"), s
    s = mail("message@bewelcome.org", "Re: Ukrainian living in Holland, coming to Palermo for 2 nights (accepted)", body)
    assert s.place == "Palermo", s
    s = mail("message@bewelcome.org", "Re: Last minute request. Plane rerouted ;( (Accepted)", body)
    assert s.place == "BeWelcome host Host_Porto", s  # Cairn places it by the rest of your data
    assert mail("message@bewelcome.org", "Re: Coming to Palermo (Tentatively accepted)", body) is None


def test_hostelworld():
    body = ("Hi Test, your booking is confirmed\nReference Number: 10000-100000001\nManage Booking\nBooking Information\n"
            "Test Hostel\nTeststraat 1, Ghent, Belgium\ntest@example.com\nCheck In: Tue 9th Feb 2027\nCheck Out: Thu 11th Feb 2027\n"
            "Arrival Time: 18:00\nTue 9th Feb 2027\n6 Bed Mixed Dorm\n1 Bed\n€20.00\nTotal Cost: €40.00\nTotal Paid: €6.00\n")
    s = mail("bookings@hostelworld.com", "Confirmed booking from hostelworld.com - Test Hostel, Ghent", body)
    assert (s.kind, s.what, s.provider, s.code) == ("booking", "stay", "Hostelworld", "10000-100000001"), s
    assert (s.place, s.country, s.start, s.end, s.type, s.price) == ("Ghent", "Belgium", date(2027, 2, 9), date(2027, 2, 11), "Hostel", "40€"), s
    s = mail("bookings@hostelworld.com", "Hostelworld.com - Reservatie geannuleerd - Test Hostel, Ghent",
             "Hallo Test,\nje boeking is gratis geannuleerd.\nReserveringsaantal: 10000-100000001\nboekingsinformatie\nTest Hostel\n"
             "Teststraat 1, Ghent, België\nCHECKIN: Din 9 feb 2027\nCHECKOUT: Don 11 feb 2027\nStatus: Geannuleerd\n")
    assert (s.kind, s.code, s.start) == ("cancel", "10000-100000001", date(2027, 2, 9)), s
    assert mail("bookings@hostelworld.com", "Hi Test, how was your stay at Test Hostel?", body) is None


def test_hostelworld_old_layout():  # before about 2016: a <head> never closed, one row a night, no check-out
    m = email.message.EmailMessage()
    m["From"], m["Subject"], m["Date"] = "bookings@hostelworld.com", "Confirmed booking from hostelworld.com - Test Hostel, Cork", \
        "Thu, 01 May 2014 13:58:43 +0000"
    m.set_content("<html><head><style>p { margin: 0 }</style><body><table><tr><td>Your booking is confirmed. Your reference "
                  "number is 20000-200000002</td></tr><tr><td>Test Hostel</td></tr><tr><td>1 Test Road</td></tr><tr><td>Cork"
                  "</td></tr><tr><td>Ireland</td></tr><tr><td>p. +000 0000</td></tr><tr><td>Date</td><td>Room Details</td></tr>"
                  "<tr><td>Sat 3rd May 2014</td><td>6 Bed Mixed Dorm</td><td>&euro;13.00</td></tr><tr><td>Sun 4th May 2014</td>"
                  "<td>6 Bed Mixed Dorm</td><td>&euro;13.00</td></tr><tr><td>Total: &euro;26.00</td></tr></table></body></html>",
                  subtype="html")
    s = stays.parse_email(m)
    assert (s.code, s.place, s.country, s.start, s.end, s.price) == ("20000-200000002", "Cork", "Ireland", date(2014, 5, 3),
                                                                       date(2014, 5, 5), "26€"), s


def test_tripcom_hotel():  # a folded subject; its flight mails are left to parse.py
    m = email.message_from_bytes((
        "From: EN_HTL_NoReply@trip.com\nSubject: [Booking confirmation] Your booking at Test Inn has\n been confirmed-NoReply\n"
        "Date: Mon, 03 Jun 2024 18:27:57 +0000\nContent-Type: text/plain; charset=utf-8\n\nBooking No. 1 600 000 000 000 001\nHi TEST! The booking for your stay in Ghent "
        "is confirmed.\nCheck-in and check-out times\nFor the room type you selected, check-in is from 13:00.\nTest Inn\n"
        "Check-in\nApr 3, 2024 After 13:00 Hotel's local time\nCheck-out\nApr 4, 2024 10:00–12:00 Hotel's local time\n"
        "Address\nTeststraat 1, Ghent, 9000, Belgium\nTotal\nPrepay Online\n€20.00\nStandard Room with City View\n").encode())
    s = stays.parse_email(m)
    assert (s.provider, s.code, s.place, s.country) == ("Trip.com", "1600000000000001", "Ghent", "Belgium"), s
    assert (s.start, s.end, s.type, s.price) == (date(2024, 4, 3), date(2024, 4, 4), "Hotel", "20€"), s
    assert s.hotel == "Test Inn", s
    assert mail("trip.com@trip.com", "Flight Booking Confirmed (PIN: 0000, Booking No.: 10000000001)", "Booking No. 10000000001") is None


def test_hotelscom():
    s = mail("confirmation@mail.hotels.com", "Hotels.com reservation confirmation 9100000000001 - Test Villa - Test Town",
             "Test Villa\n1 Test Road, Test Town, 00000, VI\nCheck-in\nFriday, March 4, 2022 (3 PM-10:00 PM local time)\n"
             "Check-out\nSunday, March 6, 2022 (Before 11 AM local time)\nTotal price\n$180.00\n")
    assert (s.provider, s.code, s.place, s.start, s.end, s.type, s.price) == (
        "Hotels.com", "9100000000001", "Test Town", date(2022, 3, 4), date(2022, 3, 6), "House", "180 USD"), s
    assert s.hotel == "Test Villa", s
    s = mail("info@reply.mail.hotels.com", "Your reservation has been canceled - confirmation no: 9100000000001, Test Villa",
             "Test Villa\n1 Test Road, Test Town, 00000, VI\nCheck-in\nFriday, March 4, 2022\n")
    assert (s.kind, s.code, s.place) == ("cancel", "9100000000001", "Test Town"), s


def test_expedia_cars():
    s = mail("Expedia@expediamail.com", "Expedia car rental confirmation - Tue, Jun 4 - (Itinerary # 72000000000001)",
             "Thank you Test, your car reservation is confirmed\nPick-up\nTue, Jun 4 at 2:00pm\nTest Cars\n"
             "1 Test Road, Test Area, Ponce, PRI\nDrop-off\nSat, Jun 8 at 2:00pm\nTotal\n$120.50\n")
    assert (s.what, s.provider, s.code, s.place) == ("car", "Expedia", "72000000000001", "Ponce"), s
    assert (s.start, s.end, s.price) == (date(2024, 6, 4), date(2024, 6, 8), "120.50 USD"), s
    s = mail("expedia@eg.expedia.com", "Bevestiging Expedia-autoverhuur: do. 6 jun. (reisplannr. 73000000000001)",
             "Je autoboeking is bevestigd.\nTest Cars autoverhuur in Dubai\nOphalen en inleveren\n"
             "do. 6 jun., 09.00 uur - vr. 7 jun., 09.00 uur\nTest Airport, Dubai, ARE, DXB\nTotaal\n€ 30,00\n")
    assert (s.code, s.place, s.start, s.end, s.price) == ("73000000000001", "Dubai", date(2024, 6, 6), date(2024, 6, 7), "30€"), s
    s = mail("Expedia@expediamail.com", "Confirmed: Expedia Car Rental Cancellation - Hertz, Tue, Jun 4 - Fri, Jun 7 "
             "(Itinerary #72000000000002)", "Hi Test, your car reservation was cancelled")
    assert (s.kind, s.what, s.code) == ("cancel", "car", "72000000000002"), s
    assert mail("Expedia@nl.expediamail.com", "Autoreservering van Expedia geannuleerd", "Je autoreservering is geannuleerd.") is None



def test_booking_address_not_a_room_description():
    s = mail("noreply@booking.com", "Thanks! Your booking is confirmed at Test Bungalow",
             "Confirmation number: 5000000010\nYour booking in Testtown is confirmed.\nTest Bungalow\n"
             "The bungalow has 2 rooms, a terrace with garden views, a private bathroom featuring a shower. The unit offers 1 bed.\n"
             "Test Road 5, Testtown, 59000, Vietnam\nCheck-in\nWednesday 30 December 2026\nCheck-out\nThursday 31 December 2026\n"
             "Booking number\n5000000010\nTotal price\nVND 200,000\n")
    assert (s.place, s.country, s.hotel, s.address) == ("Testtown", "Vietnam", "Test Bungalow", "Test Road 5, Testtown, 59000, Vietnam"), s


def test_booking_address_without_a_number_or_only_the_town():
    body = ("Confirmation number: 5000000011\nYour booking in Testtown is confirmed.\nTest Lodge\n{}\nCheck-in\nWednesday 30 December 2026\n"
            "Check-out\nThursday 31 December 2026\nBooking number\n5000000011\nTotal price\nVND 200,000\n")
    subject = "Thanks! Your booking is confirmed at Test Lodge"
    s = mail("noreply@booking.com", subject, body.format("Test Hamlet, Test District, Testtown, , Vietnam"))
    assert (s.address, s.country) == ("Test Hamlet, Test District, Testtown, Vietnam", "Vietnam"), s
    s = mail("noreply@booking.com", subject, body.format("Testtown, Testtown, , Vietnam"))
    assert (s.address, s.country) == ("", "Vietnam"), s


def test_hotel_names():
    assert stays._name("🛄 Thanks! Your booking is confirmed at Test Hostel") == ""  # the whole subject is no name
    assert stays._name("🛄 Test Hostel") == "Test Hostel" and stays._name("") == ""


def test_booking_apartment():  # "Your apartment in ... is confirmed", not "Your booking in ..."
    s = mail("noreply@booking.com", "Thanks! Your booking is confirmed at Test Studio Apartment",
             "Confirmation number: 5000000009\nYour apartment in Testtown is confirmed.\nTest Studio Apartment\n"
             "Test Street, 2, Testtown, 29000, Spain\nCheck-in\nMonday 1 March 2027\nCheck-out\nFriday 5 March 2027\n"
             "Booking number\n5000000009\nTotal price\n€ 200.00\n")
    assert (s.what, s.code, s.place, s.country, s.start, s.end) == ("stay", "5000000009", "Testtown", "Spain",
                                                                    date(2027, 3, 1), date(2027, 3, 5)), s
    assert s.hotel == "Test Studio Apartment", s


def test_edreams_cars():  # CarTrawler for eDreams: the code after "ref.:", not a piece of "boekingsbevestiging"
    s = mail("CarHire@carrental.edreams.com", "Uw boekingsbevestiging voor autohuur – ref.: ES000000001",
             "Boekingsnummer: ES000000001\nVerhuurgegevens\nOphaallocatie: Testtown - Airport\n"
             "Ophaaldatum: 2027-03-01 17:30:00\nInleverlocatie: Testtown - Airport\nInleverdatum: 2027-03-05 17:30:00\n")
    assert (s.what, s.provider, s.code, s.place, s.start, s.end) == ("car", "eDreams Cars", "ES000000001", "Testtown - Airport",
                                                                     date(2027, 3, 1), date(2027, 3, 5)), s
    s = mail("CarHire@carrental.edreams.com", "Uw annuleringsverzoek is gelukt – ES000000001", "Geannuleerd.")
    assert (s.kind, s.what, s.code) == ("cancel", "car", "ES000000001"), s
    s = mail("CarHire@carrental.edreams.com", "Reservation ES000000003 / 99aa77bb - eDreams Cars", "Uw restitutie is verwerkt.")
    assert (s.kind, s.what, s.code) == ("cancel", "car", "ES000000003"), s  # the refund: it was cancelled


def test_cartrawler_older_layout():  # the day, month and desk on lines of their own, without a year
    s = mail("noreply@holidayautos.com", "Your car rental booking confirmation – Ref: ES000000002",
             "Booking Reference Number: ES000000002\nConfirmation no. 12AB34\n12\nMay\nTest Airport, Arrivals, Of. 6, Testtown, 35000\n"
             "08:00\nDesk telephone no.\n17\nMay\nTest Airport, Arrivals, Of. 6, Testtown, 35000\n08:00\nMini car\n")
    assert (s.code, s.place, s.start, s.end) == ("ES000000002", "Test Airport", date(2025, 5, 12), date(2025, 5, 17)), s  # after the mail of 2024

def test_whether_a_booking_is_paid():  # Stay.paid: the wordings Booking.com, Airbnb and Hostelworld use
    paid = stays._paid_booking
    assert load("hotel_booking.eml").paid == "later"  # "Total scheduled payments € 99.00", "Total paid € 0"
    assert load("airbnb_booking.eml").paid == "later"  # "Balance due € 64.50": Airbnb charges the rest itself
    assert load("booking_partner_offer.eml").paid in stays.PAID + ("",)
    assert paid(["Payment information", "Total paid", "€ 120.00"]) == "paid"
    assert paid(["No further payment is required before the stay."]) == "paid"
    assert paid(["Total paid", "MYR 0", "Pay now"]) == "due"
    assert paid(["Total scheduled payments", "€ 80", "Total paid", "€ 20"]) == "later"  # a part now, the rest later
    assert paid(["You'll pay the hotel in the hotel's local currency (LAK) at the exchange rate on the day of payment."]) == "property"
    assert paid(["We reserved your stay with Mastercard •••• 0000, but the final payment is handled by the property."]) == "property"
    assert paid(["Prepayment", "You will be charged a prepayment of the total price at any time."]) == "later"
    assert paid(["Pay now", "Some charges will be collected by the property:"]) == "due"
    assert paid(["Local charges apply to in-country phone numbers."]) == ""  # the older layout says nothing
    assert stays._something("€ 0") is False and stays._something("Rp 150,000") is True
    # a number in the label is not the amount, and an amount split over two lines is
    assert paid(["Total paid (1 room)", "€ 0"]) == "due" and paid(["Total paid on 5 January 2027", "€ 0"]) == "due"
    assert paid(["Total paid", "€", "120.00"]) == "paid" and paid(["Total paid", "(incl. taxes)", "€ 120"]) == "paid"
    # what only may be so is not said, and what you need not do is not what you do
    assert paid(["Total paid", "€ 0", "If you have already paid, no further payment is required."]) == "due"
    assert paid(["You'll pay the property € 90 when you arrive.", "No further payment is required to keep this booking."]) == "property"
    assert paid(["Total paid", "€ 120.00", "City tax of € 4 is not included: pay at the property."]) == "paid"
    assert paid(["You don't need to pay at the property.", "No further payment is required."]) == "paid"
    # nothing paid: charged later only when something is set to charge it
    assert paid(["Total scheduled payments", "€ 0", "Total paid", "€ 0", "Pay now"]) == "due"
    assert paid(["Total paid", "€ 0", "You will be charged a prepayment of the total price at any time."]) == "later"
    amount = stays._amount
    assert amount(["Balance Payable on arrival", "€ 30"], r"Balance (?:Due|Payable)") == "30€"
    assert amount(["Balance Due (EUR)", "€ 30"], r"Balance (?:Due|Payable)") == "30€"
    assert not stays._something(amount(["Balance Due on 1 March 2027", "€ 0.00"], r"Balance (?:Due|Payable)"))


def test_until_when_cancelling_is_free():  # Stay.cancel_by, in the property's time
    by, sent = stays._cancel_by, datetime(2026, 12, 1)
    assert by(["You can cancel for FREE until 5 March 2027 23:59 [EET].", "Getting into the property:"], sent) == "2027-03-05 23:59"
    assert by(["You can cancel for FREE until December 24, 2026 11:59 PM [+07]."], sent) == "2026-12-24 23:59"
    assert by(["Cancellation cost", "until 12 March 2027 23:59:", "€ 0", "from 12 March 2027 23:59:", "€ 150.00"], sent) == "2027-03-12 23:59"
    assert by(["Cancellation cost", "until December 24, 2026 1:00 PM:", "VND 0", "from December 24, 2026 1:00 PM:", "VND 300,000"], sent) == "2026-12-24 13:00"
    assert by(["Until 23:59 on December 5, 2026", "FREE", "From 23:59 on December 5, 2026", "€ 30.00"], sent) == "2026-12-05 23:59"
    assert by(["Free cancellation before 3:00 PM on Jul 12. Cancel before check-in for a partial refund."], sent) == "2027-07-12 15:00"
    assert by(["Free cancellation before 12:00 AM on Jul 12."], sent) == "2027-07-12 00:00"
    # a cost that is not nothing, or a booking that gives nothing back
    assert by(["Cancellation cost", "until 12 March 2027 23:59:", "€ 20", "from 12 March 2027 23:59:", "€ 150.00"], sent) == ""
    assert by(["Cancellation cost", "from 10 August 2027 12:00:", "Rp 150,000", "This booking is non-refundable. Changing the dates is not possible."], sent) == "no"
    assert by(["This reservation is non-refundable."], sent) == "no"
    assert by(["Any unused products and services included in the rate are non-refundable.", "Until further notice the pool is closed."], sent) == ""
    assert load("hotel_booking.eml").cancel_by in ("", "no") or load("hotel_booking.eml").cancel_by[:2] == "20"


def test_airbnb_says_paid_only_when_it_names_the_money():  # a mail without payment lines leaves what an earlier one said
    def mail(*lines):
        return stays._airbnb("Reservation confirmed", ["You're all set for Testtown", "Check-in", "Fri, Mar 12, 2027", "Check-out",
                             "Sun, Mar 14, 2027", "Confirmation code: HMTEST0001", *lines], "", datetime(2027, 1, 5))
    assert mail("Amount paid (EUR)", "€ 100.00").paid == "paid"
    assert mail("Amount paid (EUR)", "€ 40.00", "Balance due (EUR)", "€ 60.00").paid == "later"
    assert mail().paid == "" and mail("Amount paid (EUR)", "€ 0.00").paid == ""
    assert mail("Total (EUR)", "€ 62.50", "Payment", "A card", "December 3, 2026").paid == "paid"  # all of it when you book


if __name__ == "__main__":
    tests = [f for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    for t in tests:
        t()
    print(f"OK {len(tests)} tests")
