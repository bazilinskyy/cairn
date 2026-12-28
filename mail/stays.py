"""Hotel, Airbnb and rental car bookings from emails (Booking.com, Airbnb, Hostelworld, Trip.com, Hotels.com, Expedia,
DiscoverCars, VIPCars and other car hire sites), and stays with hosts (Couchsurfing, BeWelcome), for the trip docs.
Text rules only: these emails carry no schema.org markup."""
import re
from dataclasses import dataclass, replace
from datetime import date, datetime
from html import unescape
from urllib.parse import unquote

from parse import MONTH, MONTHS, _dates, html_to_text, message_parts


@dataclass(frozen=True)
class Stay:
    kind: str          # "booking" or "cancel"
    what: str          # "stay" or "car"
    provider: str
    code: str
    place: str = ""
    country: str = ""
    start: date = None
    end: date = None
    type: str = ""     # what the Accommodation link says: Hotel, Hostel, Flat, Room, House; "Rental car"
    price: str = ""    # like the docs: "99€", "770 MYR"
    link: str = ""
    hotel: str = ""    # the hotel's, hostel's or flat's own name, when the email gives it
    address: str = ""  # its street address, when the email gives it
    paid: str = ""     # PAID: whether you still have to pay, when the email says
    cancel_by: str = ""  # until when cancelling is free, "2027-03-05 23:59" where the stay is; "no": never; "": not said
    pickup: str = ""   # a rental car's pick-up, "2026-12-29 09:00" where it is ("2026-12-29" when the email gives no time)
    dropoff: str = ""  # and its drop-off
    pickup_at: str = ""   # the desk as the email names it: "Nha Trang, Rental office", "Centrum, Porto, Portugal"
    dropoff_at: str = ""
    pickup_address: str = ""   # the desk's street address, from the email or its PDF ("48 Some Street, Town")
    dropoff_address: str = ""
    hint: str = ""     # for a place named only in another script ("北角"): the email's words around it (a listing's
                       # title, the host's country calling code), for tripmail to ask its English name (name_stays)


TYPES = [("Hostel", r"hostel|\bdorm|\bbed in\b|capsule"),
         ("Flat", r"apart(?:ment|amento|ament)|appartement|\bflat\b|studio|condo|rental unit|\bloft\b"),
         ("Room", r"\broom\b|guest ?house|homestay|b&b|bed and breakfast|pension"),
         ("House", r"\bhouse\b|villa|\bhome\b|cottage|chalet|cabin|bungalow"),
         ("Hotel", r"hotel|\binn\b|resort|motel|lodge")]
DOLLARS = {"US$": "USD", "HK$": "HKD", "NZ$": "NZD", "NT$": "TWD", "AU$": "AUD", "CA$": "CAD", "MX$": "MXN",
           "S$": "SGD", "A$": "AUD", "C$": "CAD", "R$": "BRL"}  # before "$" alone: "HK$ 671.22" is not US dollars
CURRENCY = {"€": "EUR", **DOLLARS, "$": "USD", "£": "GBP", "Rs.": "INR", "Rs": "INR", "₹": "INR", "Rp": "IDR",
            "₫": "VND", "฿": "THB", "₭": "LAK"}


# Whether a booking is paid (Stay.paid): "paid" (the site or the property has the money), "property" (you pay when you
# get there), "later" (charged by itself later: Booking.com's scheduled payments, a prepayment the property takes when
# it likes, Airbnb's second part), "due" (nothing paid and nothing set to charge it: pay it on the site); "" when the
# email does not say
PAID = ("paid", "property", "later", "due")


def _something(text):
    """True when the price in the text is more than nothing ("€ 0" is nothing)."""
    m = re.search(r"\d[\d.,]*", text or "")
    return bool(m and re.search(r"[1-9]", m.group()))


def _amount(lines, label, reach=2):
    """The price after a label at the start of a line ("" when none): what follows it on its line, else the next lines,
    one by one and then joined; so a label with words of its own ("Total paid (1 room)", "Balance Due on 1 March") and
    an amount split over two lines ("€", "120.00") are both read, and a number in the label is not taken for it."""
    for i, line in enumerate(lines):
        m = re.match(rf"(?i)(?:{label})(?!\w)(.*)$", line)
        if m:
            found = price(m.group(1))
            for n in range(1, reach + 1):
                found = found or price(" ".join(lines[i + 1:i + 1 + n]))
            return found
    return ""


def _says(text, rx):
    """Whether a sentence of the text says rx plainly: not one that starts with "if", nor one that says you need not."""
    return any(re.search(rx, x, re.I) and not re.search(r"(?i)^\W*if\b|\b(?:do(?:es)? ?n.t|no|not) need to\b|\bnot have to\b", x)
               for x in re.split(r"(?<=[.!?])\s+|\n", text))


def _paid_booking(lines):
    """Booking.com: "Total paid € 120"; "Total paid € 0" with "Total scheduled payments € 99"; "You'll pay the hotel in
    the hotel's local currency", "the final payment is handled by the property"; "You will be charged a prepayment";
    "No further payment is required"; a "Pay now" button; its older layout says nothing. Money paid decides first
    (a city tax "paid at the property" on top of it changes nothing); what only may be so ("If you have paid...") never."""
    text = "\n".join(lines)
    total, later = _amount(lines, r"Total paid"), _amount(lines, r"Total scheduled payments")
    if _something(total):
        return "later" if _something(later) else "paid"  # a part paid and the rest charged later, or all of it
    if _says(text, r"final payment is handled by the property|you.ll pay (?:the (?:hotel|property)|when you stay|at the property)"
                   r"|pay (?:at|when you arrive at) the property|payment (?:is|will be) (?:collected|taken) by the property"):
        return "property"
    charged = _something(later) or _says(text, r"you will be charged a prepayment")
    if total:  # "Total paid € 0"
        return "later" if charged else "due"
    if charged:
        return "later"
    if _says(text, r"no further payment is required"):
        return "paid"
    if any(re.match(r"(?i)pay now\b", l) for l in lines):  # its button, with nothing said paid
        return "due"
    return ""


def _moment(text, hint):
    """A day and, when given, a time in text ("5 March 2027 23:59", "December 5, 2026 11:59 PM", "3:00 PM on Jul 12"):
    "2027-03-05 23:59", the day alone without a time, "" without a day."""
    t = re.search(r"\b(\d{1,2}):(\d\d)(?:\s*([AaPp])\.?[Mm]\b)?", text)
    d = _date(text[:t.start()] + " " + text[t.end():] if t else text, hint)
    if not d:
        return ""
    if not t:
        return d.isoformat()
    hour = int(t.group(1)) % 12 + (12 if t.group(3).lower() == "p" else 0) if t.group(3) else int(t.group(1))
    return f"{d.isoformat()} {hour:02d}:{t.group(2)}"


def _cancel_by(lines, hint):
    """Until when cancelling costs nothing, in the property's time (Stay.cancel_by). Booking.com: "You can cancel for
    FREE until 5 March 2027 23:59 [EET]", or its table of costs ("until 5 March 2027 23:59:" then "€ 0"; "Until 23:59
    on March 5, 2027" then "FREE"); Airbnb: "Free cancellation before 3:00 PM on Jul 12". "This booking is
    non-refundable": "no". A row of the table whose cost is not nothing is not it."""
    for i, line in enumerate(lines):
        m = re.match(r"(?i)(you can cancel for free until|free cancellation (?:before|until)|until)\s+(.+)", line)
        when = m and _moment(m.group(2), hint)
        if not when:
            continue
        if m.group(1).lower() == "until":  # the table's row: free only when the cost under it is nothing
            cost = lines[i + 1] if i + 1 < len(lines) else ""
            if not (re.fullmatch(r"(?i)free", cost) or (price(cost) and not _something(price(cost)))):
                continue
        return when
    return "no" if re.search(r"(?i)\bthis (?:booking|reservation) is non-refundable", "\n".join(lines)) else ""


def type_of(*texts):
    """The first type any of the texts names (property name before room), else Hotel."""
    for text in texts:
        for name, rx in TYPES:
            if text and re.search(rx, text, re.I):
                return name
    return "Hotel"


def price(text):
    dollars = "|".join(r"\b" + re.escape(d) for d in DOLLARS)
    m = re.search(rf"({dollars}|€|\$|£|₹|₫|฿|₭|\bRs\.?|\bRp|\b[A-Z]{{3}}\b)\s*(\d[\d.,]*)|(\d[\d.,]*)\s*(€|₫|฿|₭|\$|£|\b[A-Z]{{3}}\b)", text or "")
    if not m:
        return ""
    cur, num = (m.group(1), m.group(2)) if m.group(1) else (m.group(4), m.group(3))
    cur = CURRENCY.get(cur, cur)
    if "," in num and "." in num:
        dec = max(num.rfind(","), num.rfind("."))
        num = re.sub(r"[.,]", "", num[:dec]) + "." + num[dec + 1:]
    elif "," in num:
        num = num.replace(",", ".") if re.search(r",\d{2}$", num) else num.replace(",", "")
    elif re.fullmatch(r"\d{1,3}(\.\d{3})+", num):
        num = num.replace(".", "")
    num = re.sub(r"\.00$", "", num)
    return f"{num}€" if cur == "EUR" else f"{num} {cur}"


def _date(text, hint):
    """A date in text: '16 December 2026', '26 sep 2026', '9th Jan 2024', '2026-09-28', '05-08-2026', or 'Jul 21' (year
    from hint)."""
    text = re.sub(r"\b(\d{1,2})(?:st|nd|rd|th)\b", r"\1", text)
    found = _dates(text, hint)
    if found:
        return found[0][1].date()
    m = re.search(r"\b(\d{1,2})([-.])(\d{1,2})\2(\d{4})\b", text)  # 05-08-2026, 29.12.2026
    if m:
        return date(int(m.group(4)), int(m.group(3)), int(m.group(1)))
    m = re.search(rf"(?i)\b(\d{{1,2}})-({MONTH})-(\d{{4}})\b", text)
    if m:
        return date(int(m.group(3)), MONTHS[m.group(2).lower()], int(m.group(1)))
    m = re.search(rf"(?i)\b({MONTH})\.?\s+(\d{{1,2}})\b(?:,?\s+(\d{{4}}))?", text)
    if m:
        d = date(int(m.group(3) or hint.year), MONTHS[m.group(1).lower()], int(m.group(2)))
        return d if m.group(3) or d >= hint.date() else d.replace(year=d.year + 1)
    return None


def _after(lines, label, hint=None, reach=3):
    """The text after a label at the start of a line, or the next line; with hint, the first date within reach lines."""
    for i, line in enumerate(lines):
        m = re.match(rf"(?i)(?:{label})[\s:|]*(.*)$", line)
        if not m:
            continue
        rest = [m.group(1)] + lines[i + 1:i + 1 + reach]
        if hint is None:
            return next((x for x in rest if x), "")
        for x in rest:
            d = _date(x, hint)
            if d:
                return d
    return None if hint else ""


def _links(html):
    return [(_untrack(unescape(u)), re.sub(r"<[^>]+>|\s+", " ", unescape(t)).strip())
            for u, t in re.findall(r'(?is)<a\s[^>]*?href="([^"]+)"[^>]*>((?:(?!<a\s).)*?)</a>', html)]


def _untrack(url):
    """The real address behind an Amazon SES click-tracking link (…awstrack.me/L0/<quoted url>/…)."""
    m = re.search(r"awstrack\.me/L0/([^/]+)", url)
    return unquote(m.group(1)) if m else url


def _link(html, text_rx, url_rx):
    links = _links(html)
    return next((u for u, t in links if re.search(text_rx, t, re.I)), "") or \
        next((u for u, t in links if re.search(url_rx, u)), "")


def _name(text):
    """A hotel's name from a subject, without what the provider puts around it ("🛄 Thanks! ..."), or "" when it is not one."""
    name = re.sub(r"^[^\w(]+|\s+$", "", text or "")
    return name if 1 < len(name) <= 80 and not re.search(r"(?i)\b(?:your booking|confirmed|reservation)\b", name) else ""


def _street(address, place):
    """An address without the parts it leaves empty ("Street 1, Town, , Country"); "" when it says only the town."""
    parts = [p.strip() for p in address.split(",") if p.strip()]
    return ", ".join(parts) if set(parts[:-1]) - {place} else ""


def _booking(subject, lines, html, received):
    text = "\n".join(lines)
    confirmed = re.search(r"Your (?:booking|[a-z]+) in (.+?) is confirmed", text)  # "Your apartment in Lagos is confirmed"
    cancelled = re.search(r"reservation at (.+?) has been cancell?ed", text) or re.match(r"Booking cancell?ed for", subject)
    if not (confirmed or cancelled):
        return None
    code = _after(lines, r"Booking number") or _after(lines, r"Confirmation number") \
        or _after(lines, r"Confirmation(?=\s*:)")  # the newer layout (partner offers): "Confirmation: 1111222233334444555"
    # the hotel's name from the subject ("... is confirmed at Some Hotel"); a reminder's subject names no hotel
    named = re.search(r"(?:confirmed at|cancell?ed for)\s+(.+)", subject)
    name = named.group(1) if named else ""
    # the hotel's address: "Street 1, Town, 1000, Country", not a room's description that has commas and a number too
    like = [l for l in lines if l.count(",") >= 3 and l != name and "expecting you" not in l
            and len(l.rsplit(",", 1)[-1].split()) <= 4 and not re.search(r"(?i)\b(?:views?|bathroom|featur\w+|offers|bed)\b", l)]
    # one without a number ("Some Hamlet, Town, , Country") only when it names the town
    address = next((l for l in like if re.search(r"\d", l)), "") or \
        next((l for l in like if confirmed and f", {confirmed.group(1)}," in l), "")
    parts = [p.strip() for p in address.split(",")]
    place = confirmed.group(1) if confirmed else (parts[-3] if len(parts) >= 3 else "")
    common = dict(provider="Booking.com", code=code.split()[0] if code else "", place=place,
                  country=parts[-1] if len(parts) >= 3 else "",
                  start=_after(lines, r"Check-in", received), end=_after(lines, r"Check-out", received))
    if cancelled:
        return Stay("cancel", "stay", **common)
    room = next((l for l in lines if re.match(r"(?i)\d+\s.*\b(room|bed|apartment|studio|suite|dorm|house|villa)\b", l)), "")
    return Stay("booking", "stay", **common, type=type_of(name, room), hotel=_name(name), address=_street(address, place),
                price=price(_after(lines, r"Total price") or _after(lines, r"You paid") or _after(lines, r"Price")),
                link=_link(html, r"^(?:Modify your booking|See confirmation online)", r"booking\.com/(?:tpi_)?confirmation"),
                paid=_paid_booking(lines), cancel_by=_cancel_by(lines, received))


def _airbnb(subject, lines, html, received):
    text = "\n".join(lines)
    m = re.search(r"/reservation-details/[^\"\s?]*?/(HM[A-Z0-9]+)", html) or re.search(r"Confirmation code:?\s*(HM[A-Z0-9]+)", text)
    if not m:
        return None
    code = m.group(1)
    common = dict(provider="Airbnb", code=code,
                  link=f"https://www.airbnb.com/trips/v1/reservation-details/ro/RESERVATION2_CHECKIN/{code}")
    if re.search(r"(?i)reservation (?:has been )?cancel+ed", subject + "\n" + text):
        r = re.search(rf"(?i)\b({MONTH})\.?\s+(\d{{1,2}})\s*[–-]\s*(?:({MONTH})\.?\s+)?(\d{{1,2}})\b", text)
        start = end = None
        if r:
            start = _date(f"{r.group(1)} {r.group(2)}", received)
            end = _date(f"{r.group(3) or r.group(1)} {r.group(4)}", datetime.combine(start, datetime.min.time()))
        return Stay("cancel", "stay", start=start, end=end, **common)
    place = re.search(r"(?i)all set for (.+)", text)
    if not place:
        return None
    i = next((i for i, l in enumerate(lines) if re.match(r"(?i)check-?in\b", l)), len(lines))
    days = [d for l in lines[i:i + 2] for d in [_date(x, received) for x in re.split(r"\s*\|\s*|(?<=\d) (?=[A-Z][a-z]{2},)", l)] if d]
    if len(days) == 1:
        days.append(_after(lines, r"Check-?out", received))
    address = _after(lines, r"Address")
    country = address.rsplit(",", 1)[-1].strip() if "," in address else ""
    return Stay("booking", "stay", place=place.group(1).strip(), country="" if re.search(r"\d", country) else country,
                start=days[0] if days else None, end=days[1] if len(days) > 1 else None, address=address if "," in address else "",
                type=type_of(next((l for l in lines if re.search(r"(?i)hosted by", l)), "")),
                price=price(_after(lines, r"Total \(\w+\)") or _after(lines, r"Balance due(?: \(\w+\))?") or _after(lines, r"Amount paid")),
                # Airbnb takes the whole price when you book, or a part now and the rest by itself on a day it gives
                paid="later" if _something(_amount(lines, r"Balance due")) else
                "paid" if _something(_amount(lines, r"Amount paid") or _amount(lines, r"Total \(\w+\)")) else "",
                cancel_by=_cancel_by(lines, received), **common)


def _discovercars(subject, lines, html, received):
    text = "\n".join(lines)
    code = re.search(r"\b(DC-?\d{6,}|D\d{6,})\b", subject + "\n" + text)
    if not code:
        return None
    common = dict(provider="DiscoverCars", code=code.group(1), type="Rental car")
    if re.search(r"(?i)geannuleerd|cancell?ed", subject):
        return Stay("cancel", "car", **common)
    where = re.search(r"(?i)boeking in (.+?) is bevestigd|booking in (.+?) (?:is|has been) confirmed", text)
    if not where:
        return None
    place, _, country = (where.group(1) or where.group(2)).rpartition(", ")
    return Stay("booking", "car", place=place or country, country=country if place else "",
                start=_after(lines, r"Ophalen|Pick-?up", received), end=_after(lines, r"Inleveren|Drop-?off", received),
                price=price(_after(lines, r"Totaalbedrag|Total(?: price| amount)?")),
                link=_link(html, r"Boeking bekijken|Boeking beheren|View booking|Manage booking", r"discovercars\.com/.*/reservation/show/"), **common)


def _vipcars(subject, lines, html, received):
    text = "\n".join(lines)
    code = (re.search(r"(?i)(?:reserveringsnummer|reservation number)[\s:]*(G\d+)", text) or re.match(r"(G\d+):", subject)
            or re.search(r"(?i)reservation no\.?\s*(G\d+)", subject))
    if not code:
        return None
    common = dict(provider="VIPCars", code=code.group(1), type="Rental car")
    if re.search(r"(?i)geannuleerd|cancell?ed|cancellation", subject):
        return Stay("cancel", "car", **common)
    where = (re.search(r"(?i)autoverhuur op (.+?)\.?$|car rental (?:at|in) (.+?)\.?$", text, re.M)
             or re.search(r"(?i)car rental booking in (.+?)(?: on \d|$)()", subject))
    place, _, country = ((where.group(1) or where.group(2) or "") if where else "").rpartition(", ")
    if not place:  # no country after a comma
        place, country = country, ""
    place = re.sub(r"(?i)\s+(stadscentrum|centrum|city cent(?:re|er)|downtown|luchthaven|airport)$", "", place)
    return Stay("booking", "car", place=place, country=country,
                start=_after(lines, r"Ophalen|Pick-?up|Tijdstip van ophaling", received),
                end=_after(lines, r"Inleveren|Drop-?off|Tijdstip van aflevering", received),
                price=price(_after(lines, r"Te betalen bedrag|Totaal|Amount to pay|Total")),
                link=_link(html, r"Voucher", r"vipcars\.com/voucher"), **common)


# Other rental car brokers and companies: (name, confirmation subject, cancellation subject); their confirmations are
# read by one rule (_rental) that looks for the labelled pick-up and drop-off details most of them have
# CarTrawler's brands: a cancellation, or "Reservation XX123456789 / 1234... - eDreams Cars", the refund after one
CARTRAWLER_CANCEL = r"annulering|annuleringsverzoek|cancell?|^reservation [A-Z]{2}\d{6,} /"
RENTALS = {
    "rentalcars.com": ("Rentalcars.com", r"^(?:uw|your) rentalcars\.com (?:boeking|booking)\b|car is confirmed|auto is bevestigd",
                       r"annulering|cancell?ation"),
    "holidayautos": ("Holiday Autos", r"boekingsbevestiging|booking confirmation", CARTRAWLER_CANCEL),
    "carrental.edreams": ("eDreams Cars", r"boekingsbevestiging|booking confirmation", CARTRAWLER_CANCEL),
    "arguscarhire": ("Argus Car Hire", r"boekingsbevestiging|booking confirmation", CARTRAWLER_CANCEL),
    "stressfreecarrental": ("Stressfree Car Rental", r"reservation confirmation", r"reservation cancell?ation"),
    "bsp-auto": ("BSP Auto", r"voucher", r"annulering|cancell?"),
    "bookinggroup.com": ("EconomyBookings", r"is confirmed|confirmation of your car rental", r"cancell?"),
    "economybookings": ("EconomyBookings", r"is confirmed|confirmation of your car rental", r"cancell?"),
    "qeeq.com": ("QEEQ", r"reservation confirm|reservering bevestigd", r"cancell?ed|geannuleerd"),
    "hertz.com": ("Hertz", r"my hertz reservation", r"cancell?"),
    "thrifty.com": ("Thrifty", r"my thrifty reservation", r"cancell?"),
    "goldcar": ("Goldcar", r"^check-out", r"^$"),
    "localrent.com": ("Localrent", r"car rental voucher", r"cancel"),
}
PICK_UP = (r"picking up your car|pick[- ]?up(?: details| location| date)?|pickup(?: details)?|ophalen|afhalen|ophaallocatie|vertrek|"
           r"recogida|levantamento|prise en charge|abholung|ritiro")
DROP_OFF = (r"dropping off your car|drop[- ]?off(?: details| location| date)?|return(?: details| location| date)?|inleveren|inlever\w+|afzetten|"
            r"terugkeer|terugbrengen|devoluci[oó]n|devolu[cç][aã]o|restitution|r[uü]ckgabe|riconsegna")
NOT_A_PLACE = (r"(?i)instructions|instructies|time|tijd|hora|date|datum|fecha|hours|uren|policy|voorwaarden|cancel|annul|deposit|borg|"
               r"company|bedrijf|supplied|leverancier|phone|telefoon|^[/|]|:\s*$|^\W*$|@|https?:|\d{1,2}:\d{2}|"
               r"^(?:mon|tue|wed|thu|fri|sat|sun|ma|di|wo|do|vr|za|zo)\w*\b.*\d")  # opening hours


def _day_month_blocks(lines, received):
    """[(date, place)] of the lines '12', 'May', then the place: pick-up and drop-off in CarTrawler's older mails (no
    year: the first such day from the email on)."""
    out = []
    for i in range(len(lines) - 2):
        if re.fullmatch(r"\d{1,2}", lines[i]) and re.fullmatch(rf"(?i){MONTH}", lines[i + 1]):
            day = _date(f"{lines[i + 1]} {lines[i]}", received)
            if day:
                desk = lines[i + 2]
                out.append((day, desk.split(",")[0] if desk.count(",") >= 2 else desk))  # an address: its first part
    return out


def _block(lines, label, received):
    """(place, date) after the first line that starts with this label: within the next few lines, the first date and the
    first line that reads as a place."""
    for i, line in enumerate(lines):
        m = re.match(rf"(?i)^(?:{label})\b[^:]*?[:|]?\s*(.*)$", line)
        if not m or len(line) > 60 and not m.group(1):
            continue
        near = [m.group(1)] + lines[i + 1:i + 6]
        when = next((d for d in (_date(x, received) for x in near if x) if d), None)
        on = re.match(r"(.+?)\s+(?:on|op)\s+\w{2,3}\s+\d", m.group(1))  # "Vliegveld Cairns on Sun 28-Sep-2025 at 10:00"
        if on and when:
            return on.group(1), when
        where = next((re.sub(r"(?i)^(?:location|locatie|lugar|adres|address)\s*:\s*|,\s*[\w-]*\d[\w-]*$", "", x) for x in near
                      if x and not _date(x, received) and not re.search(NOT_A_PLACE, x) and re.search(r"[^\W\d_]{3}", x)
                      and len(x) <= 80 and not re.match(rf"(?i)^(?:{PICK_UP}|{DROP_OFF})\b", x)), "")
        if when:
            return where, when
    return "", None


TIME = re.compile(r"(?<![\d.,])([01]?\d|2[0-3])[:.]([0-5]\d)(?![\d.,])\s*(?:uur|h|([AaPp])\.?[Mm]\.?)?")


def _clock(text):
    """"09:00" for the first time of day in text ("12 nov 2026, 10:00", "03-12-2026 . 11:00", "4:30 PM"), else ""."""
    m = TIME.search(re.sub(r"\d{1,4}[./-]\d{1,2}[./-]\d{2,4}", " ", text))  # a date's dots are not a time
    if not m:
        return ""
    h = int(m.group(1)) % 12 + (12 if m.group(3) in ("P", "p") else 0) if m.group(3) else int(m.group(1))
    return f"{h:02d}:{m.group(2)}"


def _car_blocks(lines, car, received):
    """{"pickup": lines, "dropoff": lines}: the lines from a rental car's pick-up (drop-off) label to the other label,
    at most six, the label's own words left out; a block that names another day than the booking's is not this car's."""
    out = {}
    for key, label, other, day in (("pickup", PICK_UP, DROP_OFF, car.start), ("dropoff", DROP_OFF, PICK_UP, car.end)):
        i = next((i for i, l in enumerate(lines) if re.match(rf"(?i)^(?:{label})\b", l)), None) if day else None
        if i is None:
            continue
        near = [re.sub(rf"(?i)^(?:{label})\b[^:|]*?[:|]?\s*", "", lines[i])]
        for l in lines[i + 1:i + 6]:
            if re.match(rf"(?i)^(?:{other}|{label})\b", l):
                break
            near.append(l)
        when = next((d for d in (_date(x, received) for x in near if x) if d), None)
        if not when or when == day:
            out[key] = (day, near)
    return out


BRACKETED = re.compile(r"\(\s*([^()]*\d[^()]*,[^()]*?)\s*\)")  # "Rental office ( 48 Some Street, Town, Province )"
NUMERIC_DATE = re.compile(r"\d{1,4}[./-]\d{1,2}[./-]\d{2,4}")


def _desk_address(near, received):
    """The desk's street address among a pick-up's or drop-off's lines: one in brackets after the desk's name, or a
    line of its own with a house number and a comma ("Rua Nova 12, Faro"); not a date, time, amount, phone or label
    ("Te betalen bedrag: THB 4.500,00"). "" when none."""
    for x in near:
        m = BRACKETED.search(x)
        if m:
            return " ".join(m.group(1).split())
    near = [re.sub(r"(?i)^(?:adres|address|adresse|direcci[oó]n|morada|indirizzo|anschrift)\b\s*:?\s*", "", x) for x in near]
    for x in near:
        if ("," in x and re.search(r"\b\d{1,5}[A-Za-z]?\b", NUMERIC_DATE.sub("", TIME.sub("", x))) and re.search(r"[^\W\d_]{3}", x)
                and not _date(x, received) and len(x) <= 120
                and not re.search(r"(?i)\+\d|@|https?:|:\s|\d[.,]\d{2}(?!\d)|\b(?:time|tijd|hours|uren|open)\b", x)):
            return " ".join(x.split())
    return ""


def _car_times(lines, car, received, pdf=()):
    """{"pickup", "dropoff", "pickup_at", "dropoff_at", "pickup_address", "dropoff_address"} of a rental car: the
    lines after its pick-up and drop-off labels give the time (the day is the booking's), the desk and its street
    address; the address also from the voucher PDF (pdf: its lines; Localrent's has it, its email not). What is not
    found is ""."""
    out = {}
    for key, (day, near) in _car_blocks(lines, car, received).items():
        clock = next((c for c in map(_clock, near) if c), "")
        out[key] = f"{day.isoformat()} {clock}".strip()
        desk = next((re.sub(r"^[\s,.|-]+|[\s,.|-]+$", "", TIME.sub("", NUMERIC_DATE.sub("", BRACKETED.sub("", x))))
                     for x in near if x and re.search(r"[^\W\d_]{3}", NUMERIC_DATE.sub("", x))
                     and not _date(x, received) and not re.search(r"(?i)\b(?:time|tijd|date|datum|hours|uren)\b|@|https?:", x)
                     and len(x) <= 80), "")
        out[key + "_at"] = desk
        out[key + "_address"] = _desk_address(near, received)
    for key, (day, near) in (_car_blocks(list(pdf), car, received).items() if pdf else ()):
        if not out.get(key + "_address"):
            out[key + "_address"] = _desk_address(near, received)
    return out


def _transaction(lines):
    """CarTrawler's payment summary: "Transactievaluta: EUR" and "Transactiebedrag: 14.75" on lines of their own."""
    amount = _after(lines, r"Transactiebedrag|Transaction amount", reach=0)
    currency = _after(lines, r"Transactievaluta|Transaction currency", reach=0)
    return price(f"{amount} {currency}") if amount and re.fullmatch(r"[A-Z]{3}", currency) else ""


def _rental(provider, confirm, cancel):
    def rule(subject, lines, html, received):
        code = re.search(r"(?i)(?:ref\.?:?|reference|referentie|verwijzing|voucher|reservation|reservering|contrat[oa]|contratto|"
                         r"booking|boeking|RA#)(?![a-z])\s*#?\s*(?=[A-Z-]*\d)([A-Z0-9][A-Z0-9-]{4,})|#\s*([A-Z0-9]{5,})|\b([A-Z]{0,3}\d{6,})\b", subject)
        code = code and next(g for g in code.groups() if g)
        if not code:
            return None
        common = dict(provider=provider, code=code, type="Rental car")
        if re.search(rf"(?i){cancel}", subject):
            return Stay("cancel", "car", **common)
        if not re.search(rf"(?i){confirm}", subject):
            return None
        if provider == "QEEQ":  # "Reservering bevestigd - Kos - December 28, 2024 (verwijzing 1)"
            m = re.search(r"(?i)(?:confirm\w*|bevestigd) - (.+?) - (\w+ \d{1,2}, \d{4})", subject)
            if m:
                where, _, country = m.group(1).rpartition(", ")
                day = _date(m.group(2), received)
                return Stay("booking", "car", place=where or country, country=country if where else "", start=day, end=day, **common)
        if provider == "Goldcar":  # a contract at the counter: the airport's code in the subject, the email's day
            airport = re.search(r"\(([A-Z]{3})\)", subject)
            return Stay("booking", "car", place=airport.group(1), start=received.date(), end=received.date(), **common) if airport else None
        place, start = _block(lines, PICK_UP, received)
        _, end = _block(lines, DROP_OFF, received)
        if not start:  # CarTrawler's older layout: the day, the month and the desk on lines of their own, no labels
            (start, place), (end, _) = (_day_month_blocks(lines, received) + [(None, ""), (None, "")])[:2]
        if not start:
            return None
        where, _, country = place.rpartition(", ")
        link = ""
        if provider == "Localrent":  # "Nha Trang, Rental office": the town, then the desk
            where, country = place.split(",")[0], ""
            link = _link(html, r"^Open booking page$", r"localrent\.com/.*booking") if html else ""
        return Stay("booking", "car", place=where or country, country=country if where else "", start=start, end=end or start,
                    price=price(_after(lines, r"Totaal(?:bedrag|prijs)?|Total(?: price| amount| cost)?|Prijs|Price"))
                    or _price_after(lines, r"Total service fee") or _transaction(lines), link=link, **common)
    return rule


# --- hospitality exchanges: staying with a host ---

PL_MONTHS = {"sty": 1, "lut": 2, "mar": 3, "kwi": 4, "maj": 5, "cze": 6, "lip": 7, "sie": 8, "wrz": 9, "paź": 10, "paz": 10,
             "lis": 11, "gru": 12}  # Couchsurfing wrote some dates in Polish: "wto, 18 cze, 2024"


def _day_month_year(text):
    """The dates like 'Thu, 30 Aug, 2018' or 'wto, 18 cze, 2024' in text, in order."""
    out = []
    for d, mon, y in re.findall(r"\b(\d{1,2})\s+([^\W\d_]{3,9})\.?,?\s+(\d{4})\b", text):
        m = MONTHS.get(mon.lower()) or MONTHS.get(mon.lower()[:3]) or PL_MONTHS.get(mon.lower()[:3])
        if m:
            out.append(date(int(y), m, int(d)))
    return out


def _couchsurfing(subject, lines, html, received):
    """'X accepted your request' (the host's town and the dates) and 'How was your stay with X?' (after the stay):
    the same stay, keyed by host and first night. A request someone sends you is you hosting: not a stay."""
    m = re.match(r"(?i)\s*(.+?) accepted your request\s*$", subject) or re.match(r"(?i)\s*How was your stay with (.+?)\?\s*$", subject)
    if not m:
        return None
    host = m.group(1).strip()
    text = re.sub(r"\s+", " ", " ".join(lines))
    text = re.sub(r"\[\]\(\s*https?://[^)]*\)|\(\s*https?://[^)]*\)|https?://\S+", " ", text)  # links after the host's name
    text = re.sub(r"\s+", " ", text)
    where = re.search(re.escape(host) + r"\s*(.+?)\s*•", text)
    when = re.search(r"(?:Accepted|Feedback Required)\s*:\s*(.+?\d{4})\s*[–-]\s*(.+?\d{4})", text)
    if not where or not when:
        return None
    days = _day_month_year(when.group(1)) + _day_month_year(when.group(2))
    if len(days) < 2:
        return None
    parts = [x.strip() for x in where.group(1).split(",") if x.strip()]
    country = parts[-1] if len(parts) > 1 else ""
    country = re.sub(r"\s*\(.*\)|, Republic of", "", country)
    return Stay("booking", "stay", "Couchsurfing", f"cs-{re.sub(r'\W+', '', host.lower())[:20]}-{days[0]:%Y%m%d}",
                place=parts[0], country=country, start=days[0], end=days[1], type=f"with {host}")


def _bewelcome(subject, lines, html, received):
    """'... has replied to your hosting request' with the request (accepted): the dates, not the host's town; the town
    is what the subject names, else Cairn puts the stay where the rest of your data has you then."""
    text = re.sub(r"\s+", " ", " ".join(lines))
    if not re.search(r"(?i)replied to your hosting request", text) or not re.search(r"(?i)(?<!tentatively )\baccepted\)", subject):
        return None
    host = re.search(r"(?i)Dear \S+,?\s*(\S+) has replied", text)
    arrival = re.search(r"(?i)Arrival:\s*\w+,\s*(\w+ \d{1,2}, \d{4})", text)
    departure = re.search(r"(?i)Departure:\s*\w+,\s*(\w+ \d{1,2}, \d{4})", text)
    if not host or not arrival:
        return None
    start = _date(arrival.group(1), received)
    end = _date(departure.group(1), received) if departure else start
    name = host.group(1).replace("\\_", "_")
    # the town in the subject: "Visiting Porto for a day", "coming to Palermo for 2 nights"
    # (not "in": "Ukrainian living in Holland, coming to Palermo")
    town = re.search(r"(?i:visiting|coming to|going to|trip to|travel(?:l?ing)? to|to)\s+([A-Z][\w'-]+(?: [A-Z][\w'-]+)?)", subject)
    return Stay("booking", "stay", "BeWelcome", f"bw-{re.sub(r'\W+', '', name.lower())[:20]}-{start:%Y%m%d}",
                place=town.group(1) if town else f"BeWelcome host {name}", start=start, end=end, type=f"with {name}")


# --- Hostelworld, Trip.com, Hotels.com and Expedia ---

def _price_after(lines, label):
    """The first price within two lines after a line that is just this label ("Total" then "Prepay Online", "€20.00")."""
    for i, line in enumerate(lines):
        if re.fullmatch(rf"(?i)(?:{label})\s*:?", line):
            found = next((p for p in map(price, lines[i + 1:i + 3]) if p), "")
            if found:
                return found
    return ""


def _town(address):
    """The town in an address like '1 Main Street, Charlotte Amalie, 00802, VI' or '..., Dubai, ARE, DXB': the last
    part that is not a postcode or a code."""
    parts = [p.strip() for p in address.split(",") if p.strip() and not re.fullmatch(r"[A-Z]{2,3}|[\w-]*\d[\w-]*", p.strip())]
    return parts[-1] if parts else ""


def _hostelworld(subject, lines, html, received):
    """'Confirmed booking from hostelworld.com - Some Hostel, Cork' and '... Booking Cancelled - ...' (Dutch:
    'Reservatie geannuleerd'). Since about 2020 'Check In:'/'Check Out:'; before, one row a night."""
    cancelled = re.search(r"(?i)booking cancell?ed|geannuleerd", subject)
    if not (cancelled or re.match(r"(?i)confirmed booking from hostelworld", subject)):
        return None
    text = "\n".join(lines)
    code = re.search(r"(?i)(?:Reference Number|Reserveringsaantal|reference number is)\s*:?\s*(\d+-\d+)", text)
    name, _, town = subject.rpartition(" - ")[2].rpartition(", ")
    if not code:
        return None
    start, end = _after(lines, r"Check ?In", received), _after(lines, r"Check ?Out", received)
    country = address = ""
    info = next((i for i, l in enumerate(lines) if re.fullmatch(r"(?i)booking ?information|boekingsinformatie", l)), None)
    if info is not None and info + 2 < len(lines) and lines[info + 2].count(","):  # name, then "Calle Mayor 1, Madrid, Spain"
        address = lines[info + 2]
        parts = [p.strip() for p in address.split(",")]
        town, country = town or parts[-2], parts[-1]
    old = next((i for i, l in enumerate(lines) if l.startswith("p. ")), None)
    if old:  # the old layout: name, street, town, ..., country, then the phone
        town, country = town or lines[old - 2], lines[old - 1]
    if not start:  # the old layout: a row for each night, "Sat 3rd May 2014 | 14 Bed Mixed Dorm Ensuite | £13.00 | ..."
        nights = [_date(l, received) for l in lines if re.match(r"[A-Z][a-z]{2} \d{1,2}(?:st|nd|rd|th) [A-Z][a-z]{2} \d{4}\b", l)]
        if nights:
            start, end = nights[0], date.fromordinal(nights[-1].toordinal() + 1)
    common = dict(provider="Hostelworld", code=code.group(1), place=town, country=country, start=start, end=end)
    if cancelled:
        return Stay("cancel", "stay", **common)
    named = next((n for n, rx in TYPES if re.search(rx, name, re.I)), "Hostel")  # a hostel unless its name says otherwise
    # Hostelworld takes a deposit; the rest you pay at the hostel
    due = _amount(lines, r"Balance (?:Due|Payable)|Te betalen bij aankomst|Amount due on arrival")
    return Stay("booking", "stay", **common, type=named, hotel=_name(name), address=address,
                price=price(_after(lines, r"Total Cost|Totaalbedrag|TOTAL \(taxes included\)|Total(?!\s*Paid)")),
                paid="property" if _something(due) else "")


def _tripcom(subject, lines, html, received):
    """Trip.com hotels: '[Booking confirmation] Your booking at X has been confirmed'. Its flights are left to parse.py."""
    m = re.search(r"(?i)your booking at (.+?) has been (confirmed|cancell?ed)", subject)
    if not m:
        return None
    text = "\n".join(lines)
    code = re.search(r"(?i)Booking No\.?\s*([\d ]{10,}\d)", text)
    if not code:
        return None
    town = re.search(r"(?i)your stay in (.+?) is (?:confirmed|cancell?ed)", text)
    address = _after(lines, r"Address")
    common = dict(provider="Trip.com", code=code.group(1).replace(" ", ""),
                  place=town.group(1) if town else _town(address), country=address.rpartition(",")[2].strip() if address else "",
                  start=_after(lines, r"Check-in(?=$)", received), end=_after(lines, r"Check-out(?=$)", received))
    if m.group(2).lower().startswith("cancel"):
        return Stay("cancel", "stay", **common)
    room = next((l for l in lines if re.search(r"(?i)\b(room|bed|dorm|apartment|suite|villa)\b", l) and len(l) < 60), "")
    return Stay("booking", "stay", **common, type=type_of(m.group(1), room), hotel=_name(m.group(1)), address=address,
                price=_price_after(lines, r"Total"))


def _hotelscom(subject, lines, html, received):
    """'Hotels.com reservation confirmation 9100000000001 - Some Villa - Some Town' and 'Your reservation has been
    canceled - confirmation no: 9100000000001, Some Villa'."""
    booked = re.search(r"(?i)reservation confirmation\s+(\d{6,})\s+-\s+(.+?)\s+-\s+(.+)$", subject)
    cancelled = re.search(r"(?i)cancell?ed\b.*?(?:confirmation no\.?|#)\s*:?\s*(\d{6,})", subject)
    if not (booked or cancelled):
        return None
    address = next((l for l in lines if l.count(",") >= 2 and re.search(r"\d", l)), "")
    common = dict(provider="Hotels.com", code=(booked or cancelled).group(1), place=booked.group(3) if booked else _town(address),
                  start=_after(lines, r"Check-in", received), end=_after(lines, r"Check-out", received))
    if cancelled:
        return Stay("cancel", "stay", **common)
    room = next((l for l in lines if re.search(r"(?i)\b(room|bed|apartment|suite|villa|studio)\b", l) and len(l) < 60), "")
    return Stay("booking", "stay", **common, type=type_of(booked.group(2), room), hotel=_name(booked.group(2)), address=address,
                price=_price_after(lines, r"Total price"))


def _expedia(subject, lines, html, received):
    """Expedia car rentals: 'Expedia car rental confirmation - Sat, May 2 - (Itinerary # 7200...)', in Dutch
    'Reisbevestiging van Expedia - 2 mei - (Reisplannr. 7500...)' or 'Bevestiging Expedia-autoverhuur: ... (reisplannr.
    ...)', and 'Confirmed: Expedia Car Rental Cancellation - ... (Itinerary #...)'. A cancellation without the
    itinerary's number cannot be matched to its booking."""
    code = re.search(r"(?i)(?:Itinerary\s*#|reisplannr\.?)\s*(\d{8,})", subject)
    text = "\n".join(lines)
    if not code or not re.search(r"(?i)car rental|autoverhuur|huurauto|car reservation", subject + "\n" + text[:2000]):
        return None
    common = dict(provider="Expedia", code=code.group(1), type="Rental car")
    if re.search(r"(?i)cancel|geannuleerd", subject):
        return Stay("cancel", "car", **common)
    lines = [re.sub(r"(?i)\s*\d{1,2}[.:]\d{2}\s*(?:uur|[ap]m)\b", "", l) for l in lines]  # "di. 6 mei, 09.00 uur"
    start = end = None
    for line in lines:  # "2 mei 2025 - 9 mei 2025", "di. 6 mei - wo. 7 mei"
        halves = re.split(r"\s+[-–]\s+", line)
        if len(halves) == 2 and all(_date(h, received) for h in halves):
            start, end = (_date(h, received) for h in halves)
            break
    start = start or _after(lines, r"Pick-up|Ophalen", received)
    end = end or _after(lines, r"Drop-off|Inleveren", received)
    town = re.search(r"(?i)(?:autoverhuur|car rental|rental car) in (.+)", text)
    address = next((l for l in lines if l.count(",") >= 2), "")
    place = town.group(1).strip() if town else _town(address)
    return Stay("booking", "car", **common, place=place, start=start, end=end or start, price=_price_after(lines, r"Total|Totaal"))


def _kayak(subject, lines, html, received):
    """KAYAK's 'you got a ride' email for a car booked through it (Priceline and others behind it): the rental
    company's 'Confirmation number:', the company and desk under 'Pick-up location', 'Pick up' and 'Drop off' each
    with a date and a time. Its emails for flights and hotels have no 'Your car rental details'."""
    if "Your car rental details" not in lines:
        return None
    code = next((m.group(1) for m in (re.match(r"(?i)^confirmation number:\s*([A-Z0-9-]{5,})$", l) for l in lines) if m), None)
    if not code:
        return None
    at = next((i for i, l in enumerate(lines) if re.match(r"(?i)^pick-?up location$", l)), None)
    company = lines[at + 1] if at is not None and at + 1 < len(lines) else ""
    common = dict(provider=company or "KAYAK", code=code, type="Rental car")
    if re.search(r"(?i)cancell?", subject):
        return Stay("cancel", "car", **common)
    town = re.search(r"(?i)your car for (.+?)\.?$", next((l for l in lines if re.search(r"(?i)your car for ", l)), ""))
    place = town.group(1) if town else ""
    if not place and at is not None and at + 3 < len(lines):  # "San Diego, CA 92154"
        place = lines[at + 3].split(",")[0]
    start, end = _after(lines, r"Pick up", received), _after(lines, r"Drop off", received)
    if not start:
        return None
    end = end or start

    def desk(label):  # the company, then its street and town lines up to the vehicle
        i = next((i for i, l in enumerate(lines) if re.match(rf"(?i)^{label}$", l)), None)
        if i is None:
            return "", ""
        rest = []
        for l in lines[i + 2:i + 5]:
            if re.match(r"(?i)^(?:vehicle|car type|pick|drop)", l):
                break
            rest.append(l)
        return lines[i + 1] if i + 1 < len(lines) else "", ", ".join(rest)

    def moment(label, day):  # "Pick up", "Saturday, February 20, 2027", "4:00 pm"
        i = next((i for i, l in enumerate(lines) if re.match(rf"(?i)^{label}$", l)), None)
        clock = next((c for c in map(_clock, lines[i + 1:i + 3]) if c), "") if i is not None else ""
        return f"{day.isoformat()} {clock}".strip()

    pick_at, pick_address = desk(r"pick-?up location")
    drop_at, drop_address = desk(r"drop-?off location")
    if not drop_at:  # one desk for both ends
        drop_at, drop_address = pick_at, pick_address
    return Stay("booking", "car", place=place, start=start, end=end, pickup=moment("pick up", start),
                dropoff=moment("drop off", end), pickup_at=pick_at, dropoff_at=drop_at, pickup_address=pick_address,
                dropoff_address=drop_address, **common)


def _agoda(subject, lines, html, received):
    """'Booking confirmation with Agoda - Booking ID: 1800000000': the hotel and its address after 'Manage my booking',
    'Check in'/'Check out' each with its day on the next line, 'Price Now' then 'USD 67.64', and free cancellation as
    'Free Cancellation' then 'Until 19 February 11:59pm (Town time)'. The link is the web page behind its app link
    (af_web_dp). A subject that says it is cancelled cancels it."""
    m = re.search(r"(?i)booking id:?\s*(\d{6,})", subject)
    if not m:
        return None
    common = dict(provider="Agoda", code=m.group(1))
    if re.search(r"(?i)cancel", subject):
        return Stay("cancel", "stay", **common)
    at = next((i for i, l in enumerate(lines) if re.fullmatch(r"(?i)manage my booking", l)), None)
    if at is None or at + 2 >= len(lines):
        return None
    hotel, address = lines[at + 1], lines[at + 2]
    parts = [re.sub(r"\s*\(.*?\)", "", x).strip() for x in address.split(",")]
    parts = [x for x in parts if x and not re.search(r"\d", x)]  # the street and the postcode out
    place, country = (parts[-2], parts[-1]) if len(parts) >= 2 else ((parts or [""])[0], "")
    room = _after(lines, r"Room type$")
    free = next((_moment(re.sub(r"(?i)^until\s+", "", lines[i + 1]), received) for i, l in enumerate(lines[:-1])
                 if re.fullmatch(r"(?i)free cancell?ation", l) and re.match(r"(?i)until\b", lines[i + 1])), "")
    if not free and re.search(r"(?i)\bnon-refundable\b", "\n".join(lines)) and not re.search(r"(?i)free cancell?ation", "\n".join(lines)):
        free = "no"
    web = next((unquote(x.group(1)) for u, _ in _links(html) for x in [re.search(r"af_web_dp=([^&]+)", u)] if x), "")
    text = "\n".join(lines)
    paid = "later" if re.search(r"(?i)you will pay online on|chosen to pay later", text) else \
        "property" if re.search(r"(?i)pay (?:at|to) the (?:hotel|property)", text) else ""
    return Stay("booking", "stay", **common, place=place, country=country, start=_after(lines, r"Check in$", received),
                end=_after(lines, r"Check out$", received), type=type_of(hotel, room), price=_price_after(lines, r"Price Now"),
                link=web, hotel=_name(hotel), address=address, paid=paid, cancel_by=free)


def _zenhotels(subject, lines, html, received):
    """'Hotel booking confirmation Some Hostel in Some Town no. 800000000': the address country first ('United States
    of America, Some Town, 1 Some Street, Some Town'), 'Check-in'/'Check-out' with the day over the next lines ('Thu,',
    '18 February 2027'), and 'You may cancel your reservation without charge until 15 February 2027 02:59*' in the
    time zone a later '*(GMT+3)' names: cancel_by keeps that offset ("2027-02-15 02:59 +03:00") for tripmail to put
    in the town's time. No price, and its links sign you in, so none is kept."""
    m = re.search(r"(?i)\bno\.?\s*(\d{6,})\s*$", subject)
    if not m:
        return None
    common = dict(provider="ZenHotels", code=m.group(1))
    if re.search(r"(?i)cancel", subject):
        return Stay("cancel", "stay", **common)
    hotel = next((re.sub(r"(?i)^booking successful:\s*", "", l) for l in lines if re.match(r"(?i)booking successful:", l)), "")
    parts = [x.strip() for x in _after(lines, r"Address$").split(",") if x.strip()]
    country = re.sub(r"(?i)^united states of america$", "United States", parts[0]) if parts else ""
    place = parts[1] if len(parts) > 1 else ""
    street = [x for x in parts[2:] if x != place]
    address = ", ".join(street + [place, country]) if street else ""

    def day(label):
        at = next((i for i, l in enumerate(lines) if re.fullmatch(label, l, re.I)), None)
        return _date(" ".join(lines[at + 1:at + 4]), received) if at is not None else None

    free = ""
    for line in lines:
        c = re.search(r"(?i)cancel your reservation without charge until\s+(.+?)\*?$", line)
        if c:
            free = _moment(c.group(1), received)
            zone = next((z for z in map(lambda l: re.search(r"GMT\s*([+-])\s*(\d{1,2})(?::?(\d\d))?", l), lines) if z), None)
            if free and len(free) > 10 and zone:
                free += f" {zone.group(1)}{int(zone.group(2)):02d}:{zone.group(3) or '00'}"
            break
    room = _after(lines, r"Room$")
    return Stay("booking", "stay", **common, place=place, country=country, start=day(r"Check-in"), end=day(r"Check-out"),
                type=type_of(hotel, room), hotel=_name(hotel), address=address, cancel_by=free)


PROVIDERS = {"booking.com": _booking, "airbnb.": _airbnb, "discovercars.com": _discovercars, "vipcars.com": _vipcars,
             "kayak.com": _kayak, "agoda.com": _agoda, "zenhotels.com": _zenhotels,
             "couchsurfing.com": _couchsurfing, "bewelcome.org": _bewelcome, "hostelworld.com": _hostelworld,
             "trip.com": _tripcom, "hotels.com": _hotelscom, "expedia": _expedia,
             **{k: _rental(*v) for k, v in RENTALS.items()}}


def parse_email(msg):
    """The Stay in a booking email from a known provider, else None."""
    subject, sender, received, html, plain = message_parts(msg)
    subject = " ".join(subject.split())  # unfolded
    domain = sender.rsplit("@", 1)[-1].lower()
    rule = next((f for k, f in PROVIDERS.items() if k in domain), None)
    if not rule:
        return None
    lines = (html_to_text(html) if html else plain).split("\n")
    lines = [l.strip() for l in lines if l.strip()]
    s = rule(subject, lines, html, received)
    if s and s.place and not LATIN.search(s.place):
        s = replace(s, hint=_hint(lines))
    if s and s.what == "car" and s.kind == "booking" and s.start and not s.pickup:  # (a rule may read them itself)
        times = _car_times(lines, s, received)
        if not (times.get("pickup_address") and times.get("dropoff_address")):  # the voucher PDF may have it
            import ground
            times = _car_times(lines, s, received, ground.pdf_lines(msg))
        s = replace(s, **times)
    return s if s and s.code else None


LATIN = re.compile(r"[A-Za-z]")


def _hint(lines):
    """What a booking email says before its dates (an Airbnb listing's title: "Quiet room near the
    ferry pier"), without links, and the country calling codes of phone numbers in it ("+852"), not the numbers."""
    end = next((i for i, l in enumerate(lines) if re.match(r"(?i)check-?in\b", l)), min(len(lines), 15))
    words = [re.sub(r"https?://\S+|\[[^\]]*\]", "", l) for l in lines[:end]]
    words = [" ".join(w.replace("\u034f", " ").replace("\u00ad", " ").split()) for w in words]
    text = " ".join(w for w in words if w and "%" not in w)[:400]
    codes = sorted(set(re.findall(r"(?<!\d)\+(\d{1,3})[\s-]\d", "\n".join(lines))))
    return (text + (f" (phone numbers in the email start +{', +'.join(codes)})" if codes else "")).strip()
