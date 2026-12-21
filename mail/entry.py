"""Online forms a country wants before you arrive (arrival cards, travel authorisations), and the to-do tripmail keeps
for each flight into such a country (not trains or buses: their countries come only from time zones, not reliable
enough): "fill in Vietnam's arrival form (PAI)" with the official link, scheduled when the
form opens and due the day you land. Visas are not here: they depend on the passport, these forms on the trip.
Checked December 2026; standard library only."""
from datetime import datetime, timedelta

# country (as OpenFlights names it) -> (form, official site, days before arrival it opens; None: apply ahead, valid
# for years, so tick the to-do off when yours still is)
FORMS = {
    "Thailand": ("Thailand Digital Arrival Card (TDAC)", "https://tdac.immigration.go.th", 3),
    "Vietnam": ("Vietnam's arrival form (Pre-Arrival Information, PAI)", "https://prearrival.immigration.gov.vn", 3),
    "Laos": ("Laos's arrival form (Lao Digital Immigration Form, LDIF)", "https://immigration.gov.la", 3),
    "Cambodia": ("Cambodia e-Arrival card", "https://arrival.gov.kh", 7),
    "Malaysia": ("Malaysia Digital Arrival Card (MDAC)", "https://imigresen-online.imi.gov.my/mdac/main", 3),
    "Singapore": ("SG Arrival Card", "https://eservices.ica.gov.sg/sgarrivalcard/", 3),
    "Indonesia": ("All Indonesia arrival card", "https://allindonesia.imigrasi.go.id", 3),
    "Philippines": ("Philippines eTravel", "https://etravel.gov.ph", 3),
    "India": ("India e-Arrival card", "https://indianvisaonline.gov.in/earrival/", 3),
    "Dominican Republic": ("Dominican Republic e-Ticket", "https://eticket.migracion.gob.do", 3),
    "United States": ("ESTA for the United States", "https://esta.cbp.dhs.gov", None),
    "United Kingdom": ("UK ETA", "https://www.gov.uk/eta", None),
    "Canada": ("Canada eTA (flying in)", "https://www.canada.ca/en/immigration-refugees-citizenship/services/visit-canada/eta.html", None),
}
AHEAD = 21  # days before arrival to schedule a travel authorisation (ESTA can take 72 hours, a UK ETA 3 working days)
STAY = timedelta(hours=12)  # as plan.STAY: a shorter wait before leaving for another country is a connection


def _t(s):
    return datetime.fromisoformat(s)


def entries(legs):
    """(country, leg) for each entry into a country of FORMS: a leg that lands there from another country, unless the
    next leg leaves again within STAY for a third one (a connection airside needs no form). legs: dicts with
    dep_local, arr_local, flight and dep_country, arr_country."""
    legs = sorted(legs, key=lambda r: r["dep_local"])
    out = []
    for i, r in enumerate(legs):
        c = r.get("arr_country")
        if not c or c == r.get("dep_country") or c not in FORMS:
            continue
        nxt = legs[i + 1] if i + 1 < len(legs) else None
        if nxt and _t(nxt["dep_local"]) - _t(r["arr_local"]) < STAY and nxt.get("arr_country") != c:
            continue
        out.append((c, r))
    return out


def todo(country, leg, place, now):
    """The to-do for one entry: scheduled when the form opens (today when that has passed), due the day of arrival."""
    form, url, days = FORMS[country]
    arrive = _t(leg["arr_local"])
    opens = arrive - timedelta(days=days if days else AHEAD)
    when = max(opens.date(), now.date())
    if days:
        timing = (f"Opens {days * 24} hours before landing, {opens:%-d.%-m. %H:%M} local time; free, only on this site "
                  "(paid lookalikes exist).")
    else:
        timing = "Valid for years: tick this off if yours still is. Apply on the official site only."
    return {"title": f"fill in {form}", "when": when.isoformat(), "due": max(arrive.date(), when).isoformat(),
            "notes": f"{url}\nArriving {arrive:%-d.%-m. %H:%M} in {place} ({leg['flight']}). One for each traveller. {timing}"}
