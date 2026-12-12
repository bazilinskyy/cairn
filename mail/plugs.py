"""Power plugs: which sockets each country has (IEC letters, as World Standards lists them) and its mains voltage, and
the line tripmail writes under a trip doc's Information heading: where the Dutch plug fits (a thin two-pin Europlug,
type C, fits wherever C is listed; a round Schuko, type F, only where E or F is), and which adapter to take for the rest.
Standard library only."""

PLUGS = {}  # country -> (socket letters, volts)


def _add(letters, volts, *countries):
    for c in countries:
        PLUGS[c] = (letters, volts)


# Europe
_add("CEF", 230, "Netherlands", "Belgium", "France", "Germany", "Austria", "Spain", "Portugal", "Luxembourg", "Monaco",
     "Andorra", "Poland", "Czech Republic", "Slovakia", "Hungary", "Slovenia", "Croatia", "Bosnia and Herzegovina",
     "Serbia", "Montenegro", "North Macedonia", "Albania", "Kosovo", "Bulgaria", "Romania", "Moldova", "Greece",
     "Sweden", "Finland", "Norway", "Iceland", "Estonia", "Latvia", "Lithuania", "Belarus", "Ukraine", "Russia",
     "Turkey", "Georgia", "Armenia", "Azerbaijan", "San Marino", "Vatican City")
_add("CEFK", 230, "Denmark", "Greenland", "Faroe Islands")
_add("CFL", 230, "Italy")
_add("CJ", 230, "Switzerland", "Liechtenstein")
_add("G", 230, "United Kingdom", "Ireland", "Malta", "Cyprus", "Gibraltar", "Isle of Man", "Jersey", "Guernsey")
# Asia and the Middle East
_add("ACI", 220, "China")
_add("G", 220, "Hong Kong")
_add("DFG", 220, "Macau")
_add("AB", 110, "Taiwan")
_add("AB", 100, "Japan")
_add("CF", 220, "South Korea", "Indonesia", "Kazakhstan", "Uzbekistan", "Kyrgyzstan", "Tajikistan", "Turkmenistan",
     "Iran", "Afghanistan")
_add("AC", 220, "Vietnam", "North Korea")
_add("ABCO", 230, "Thailand")
_add("ABCEF", 230, "Laos")
_add("ACG", 230, "Cambodia")
_add("ACDFG", 230, "Myanmar")
_add("ABC", 220, "Philippines")
_add("G", 230, "Singapore", "Malaysia", "Brunei", "Bahrain", "Qatar")
_add("CDM", 230, "India", "Nepal")
_add("DGM", 230, "Sri Lanka")
_add("CDFGM", 230, "Bhutan")
_add("ACDGK", 220, "Bangladesh")
_add("CD", 230, "Pakistan")
_add("CDGJKL", 230, "Maldives")
_add("CE", 220, "Mongolia")
_add("CDG", 230, "United Arab Emirates", "Iraq")
_add("CG", 240, "Kuwait", "Oman")
_add("ABG", 230, "Saudi Arabia")
_add("BCDFGJ", 230, "Jordan")
_add("CHM", 230, "Israel", "Palestine")
_add("ABCDG", 230, "Lebanon")
_add("CEL", 220, "Syria")
# Africa
_add("CF", 220, "Egypt", "Cape Verde")
_add("CE", 220, "Morocco", "Algeria")
_add("CE", 230, "Tunisia")
_add("CDMN", 230, "South Africa")
_add("DM", 220, "Namibia")
_add("DGM", 230, "Botswana")
_add("G", 240, "Kenya", "Uganda", "Seychelles")
_add("DG", 230, "Tanzania", "Nigeria", "Ghana", "Zimbabwe")
_add("CDG", 230, "Zambia")
_add("CG", 230, "Mauritius")
_add("CDEJK", 220, "Madagascar")
_add("CEFL", 220, "Ethiopia")
_add("CJ", 230, "Rwanda")
_add("CDEK", 230, "Senegal")
# the Americas
_add("AB", 120, "United States", "Canada", "Puerto Rico", "Bermuda", "Bahamas")
_add("AB", 127, "Mexico")
_add("AB", 120, "Guatemala", "Honduras", "El Salvador", "Nicaragua", "Costa Rica", "Panama", "Ecuador", "Dominican Republic")
_add("AB", 110, "Colombia", "Jamaica", "Haiti")
_add("AB", 120, "Venezuela")
_add("ABG", 110, "Belize")
_add("ABCL", 110, "Cuba")
_add("AC", 220, "Peru")
_add("AC", 230, "Bolivia")
_add("CN", 127, "Brazil")  # 220 V in some states
_add("CI", 220, "Argentina")
_add("CL", 220, "Chile")
_add("CFIL", 220, "Uruguay")
_add("C", 220, "Paraguay")
# Oceania
_add("I", 230, "Australia", "New Zealand", "Fiji", "Papua New Guinea", "Samoa", "Tonga")
_add("CGI", 230, "Vanuatu")
_add("CF", 220, "New Caledonia")
_add("ABE", 220, "French Polynesia")

ALIASES = {"Viet Nam": "Vietnam", "España": "Spain", "Türkiye": "Turkey", "Czechia": "Czech Republic",
           "UK": "United Kingdom", "Great Britain": "United Kingdom", "England": "United Kingdom", "Scotland": "United Kingdom",
           "Wales": "United Kingdom", "Northern Ireland": "United Kingdom", "USA": "United States",
           "United States of America": "United States", "Hong Kong SAR": "Hong Kong", "Lao PDR": "Laos",
           "Lao People's Democratic Republic": "Laos", "Korea": "South Korea", "Republic of Korea": "South Korea",
           "Burma": "Myanmar", "Macao": "Macau", "UAE": "United Arab Emirates", "Macedonia": "North Macedonia",
           "Italia": "Italy", "Deutschland": "Germany", "Nederland": "Netherlands", "The Netherlands": "Netherlands",
           "Ελλάδα": "Greece", "Hrvatska": "Croatia", "Schweiz": "Switzerland", "Österreich": "Austria",
           "Canary Islands": "Spain", "Madeira": "Portugal", "Azores": "Portugal"}
NAMES = {"A": "A (US, two flat pins)", "B": "B (US, with earth pin)", "D": "D (three large round pins)",
         "G": "G (UK, three square pins)", "I": "I (Australian, angled flat pins)", "M": "M (South African)"}
PREFIX = "Power plugs:"


def country(name):
    name = (name or "").strip()
    return ALIASES.get(name, name)


def _join(items):
    items = list(items)
    return items[0] if len(items) == 1 else ", ".join(items[:-1]) + " and " + items[-1]


def line(countries, home="Netherlands"):
    """The "Power plugs: ..." line for a trip through these countries; "" when none is known (or all are home)."""
    known = sorted({c for c in map(country, countries) if c in PLUGS and c != home})
    if not known:
        return ""
    fits = [c for c in known if set(PLUGS[c][0]) & set("EF")]
    thin = [c for c in known if "C" in PLUGS[c][0] and c not in fits]
    adapter = [c for c in known if "C" not in PLUGS[c][0]]
    parts = []
    if fits and not thin and not adapter:
        parts.append(f"your NL plug fits in {_join(fits)}, no adapter needed.")
    else:
        if fits:
            parts.append(f"your NL plug fits in {_join(fits)}.")
        if thin:
            parts.append(f"Only the thin two-pin one (like Apple's charger, not a round Schuko) fits in {_join(thin)}.")
        for c in adapter:
            kinds = [k for k in PLUGS[c][0] if k in NAMES and not (k == "B" and "A" in PLUGS[c][0])]
            parts.append(f"{c} needs an adapter: type {' or '.join(NAMES[k] for k in kinds)}.")
    low = [c for c in known if PLUGS[c][1] < 200]
    if low:
        parts.append(f"{_join(low)}: {'/'.join(sorted({str(PLUGS[c][1]) for c in low}))} V, fine for chargers marked "
                     "100–240 V, not for a hair dryer or kettle from home.")
    text = " ".join(parts)
    return f"{PREFIX} {text[0].upper()}{text[1:]}"
