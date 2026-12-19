from __future__ import annotations

import csv
from dataclasses import dataclass
import logging
from pathlib import Path
import re
from typing import Optional

from app.models import AirportResult
from app.services.track_export import haversine_m

logger = logging.getLogger(__name__)

DATA_DIR = Path(__file__).resolve().parent.parent.parent / "data"
AIRPORTS_CSV = DATA_DIR / "airports.csv"
AIRLINES_CSV = DATA_DIR / "airlines.csv"

TYPE_BOOST = {
    "large_airport": 30,
    "medium_airport": 15,
    "small_airport": 5,
}

# Patterns for flight code parsing
# 3-letter ICAO carrier + 1-4 digits (+ optional operational letter)
_ICAO_FLIGHT_RE = re.compile(r"^([A-Z]{3})(\d{1,4}[A-Z]?)$")
# 2-char IATA carrier (e.g. CA, 9C, 3U, G5, 8L, U2, 5J) + 1-4 digits (+ optional letter)
_IATA_FLIGHT_RE = re.compile(r"^([A-Z]{2}|[A-Z]\d|\d[A-Z])(\d{1,4}[A-Z]?)$")


@dataclass(frozen=True)
class AirlineEntry:
    iata: str
    icao: str
    name_zh: str
    name_en: str
    country: str

    @property
    def display_name(self) -> str:
        return self.name_zh or self.name_en or self.iata or self.icao


@dataclass(frozen=True)
class ParsedFlightCode:
    display_code: str
    iata_carrier: str
    icao_carrier: str
    number: str
    icao_callsign: str
    airline_name: str


def _make_airport_result(row: dict[str, str]) -> AirportResult:
    iata = row["iata"].strip().upper()
    icao = row.get("icao", "").strip().upper()
    name_zh = row.get("name_zh", "").strip()
    name_en = row.get("name_en", "").strip()
    city_zh = row.get("city_zh", "").strip()
    city_en = row.get("city_en", "").strip()
    country = row.get("country", "").strip().upper()
    atype = row.get("type", "").strip()
    elev_raw = row.get("elevation_ft", "").strip()
    elev: Optional[int] = None
    if elev_raw:
        try:
            elev = int(round(float(elev_raw)))
        except ValueError:
            elev = None

    display_name = name_zh or name_en or iata
    return AirportResult(
        iata=iata,
        icao=icao,
        name_zh=name_zh,
        name_en=name_en,
        display_name=display_name,
        city_zh=city_zh,
        city_en=city_en,
        country=country,
        type=atype,
        lat=float(row["lat"]),
        lon=float(row["lon"]),
        elevation_ft=elev,
    )


class AirportStore:
    def __init__(self) -> None:
        self.airports: list[AirportResult] = []
        self.by_iata: dict[str, AirportResult] = {}
        self.by_icao: dict[str, AirportResult] = {}
        self._search_index: list[tuple[AirportResult, dict[str, str]]] = []

        self.airlines: list[AirlineEntry] = []
        self.airline_by_iata: dict[str, AirlineEntry] = {}
        self.airline_by_icao: dict[str, AirlineEntry] = {}

    async def initialize(self) -> None:
        self._load_airports()
        self._load_airlines()
        logger.info(
            "AirportStore loaded %d airports and %d airlines",
            len(self.airports),
            len(self.airlines),
        )

    def _load_airports(self) -> None:
        if not AIRPORTS_CSV.exists():
            logger.warning("Missing airports dataset at %s", AIRPORTS_CSV)
            return

        airports: list[AirportResult] = []
        by_iata: dict[str, AirportResult] = {}
        by_icao: dict[str, AirportResult] = {}
        search_index: list[tuple[AirportResult, dict[str, str]]] = []

        with AIRPORTS_CSV.open("r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                iata = (row.get("iata") or "").strip().upper()
                if len(iata) != 3:
                    continue
                try:
                    ap = _make_airport_result(row)
                except (KeyError, ValueError):
                    continue
                airports.append(ap)
                by_iata[iata] = ap
                if ap.icao and len(ap.icao) == 4:
                    by_icao[ap.icao] = ap

                kw = (row.get("keywords") or "").lower()
                search_index.append(
                    (
                        ap,
                        {
                            "iata": ap.iata.lower(),
                            "icao": ap.icao.lower(),
                            "name_zh": ap.name_zh.lower(),
                            "name_en": ap.name_en.lower(),
                            "city_zh": ap.city_zh.lower(),
                            "city_en": ap.city_en.lower(),
                            "kw": kw,
                        },
                    )
                )

        self.airports = airports
        self.by_iata = by_iata
        self.by_icao = by_icao
        self._search_index = search_index

    def _load_airlines(self) -> None:
        if not AIRLINES_CSV.exists():
            logger.warning("Missing airlines dataset at %s", AIRLINES_CSV)
            return

        airlines: list[AirlineEntry] = []
        by_iata: dict[str, AirlineEntry] = {}
        by_icao: dict[str, AirlineEntry] = {}

        with AIRLINES_CSV.open("r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                iata = (row.get("iata") or "").strip().upper()
                icao = (row.get("icao") or "").strip().upper()
                if not iata and not icao:
                    continue
                entry = AirlineEntry(
                    iata=iata,
                    icao=icao,
                    name_zh=(row.get("name_zh") or "").strip(),
                    name_en=(row.get("name_en") or "").strip(),
                    country=(row.get("country") or "").strip(),
                )
                airlines.append(entry)
                if iata and iata not in by_iata:
                    by_iata[iata] = entry
                if icao and icao not in by_icao:
                    by_icao[icao] = entry

        self.airlines = airlines
        self.airline_by_iata = by_iata
        self.airline_by_icao = by_icao

    def get_by_iata(self, iata: str) -> Optional[AirportResult]:
        return self.by_iata.get(iata.strip().upper())

    def get_by_icao(self, icao: str) -> Optional[AirportResult]:
        return self.by_icao.get(icao.strip().upper())

    def search_airports(self, q: str, limit: int = 15) -> list[AirportResult]:
        raw = q.strip()
        if not raw:
            return []
        ql = raw.lower()
        scored: list[tuple[int, AirportResult]] = []

        for ap, idx in self._search_index:
            score = 0
            if idx["iata"] == ql:
                score = 1000
            elif idx["icao"] == ql:
                score = 950
            elif idx["name_zh"] and idx["name_zh"] == ql:
                score = 900
            elif idx["city_zh"] and idx["city_zh"] == ql:
                score = 860
            elif idx["iata"].startswith(ql):
                score = 720
            elif idx["icao"].startswith(ql):
                score = 680
            elif idx["city_zh"] and idx["city_zh"].startswith(ql):
                score = 650
            elif idx["name_zh"] and idx["name_zh"].startswith(ql):
                score = 630
            elif idx["city_en"] and idx["city_en"] == ql:
                score = 600
            elif idx["city_en"] and idx["city_en"].startswith(ql):
                score = 520
            elif idx["name_en"] and idx["name_en"].startswith(ql):
                score = 480
            elif idx["city_zh"] and ql in idx["city_zh"]:
                score = 430
            elif idx["name_zh"] and ql in idx["name_zh"]:
                score = 410
            elif idx["city_en"] and ql in idx["city_en"]:
                score = 320
            elif idx["name_en"] and ql in idx["name_en"]:
                score = 300
            elif idx["kw"] and ql in idx["kw"]:
                score = 260

            if score > 0:
                score += TYPE_BOOST.get(ap.type, 0)
                if ap.country in ("CN", "HK", "MO", "TW"):
                    score += 6
                scored.append((score, ap))

        scored.sort(key=lambda item: (-item[0], item[1].iata))
        return [ap for _, ap in scored[:limit]]

    def resolve_airport(self, query: str) -> Optional[AirportResult]:
        q = query.strip()
        if not q:
            return None
        qu = q.upper()
        if len(qu) == 3 and qu in self.by_iata:
            return self.by_iata[qu]
        if len(qu) == 4 and qu in self.by_icao:
            return self.by_icao[qu]

        # Strip common suffix like "机场" / "国际机场" for flexible Chinese matching
        hits = self.search_airports(q, limit=1)
        if hits:
            return hits[0]
        for suffix in ("国际机场", "机场"):
            if q.endswith(suffix) and len(q) > len(suffix) + 1:
                trimmed = q[: -len(suffix)].strip()
                hits = self.search_airports(trimmed, limit=1)
                if hits:
                    return hits[0]
        return None

    def find_nearest_airport(
        self, lat: float, lon: float, max_km: float = 20.0
    ) -> Optional[AirportResult]:
        max_m = max_km * 1000.0
        best_ap: Optional[AirportResult] = None
        best_d = max_m
        # Quick bounding-box prefilter (~0.25 deg lat)
        lat_tol = max(0.25, max_km / 100.0)
        for ap in self.airports:
            if abs(ap.lat - lat) > lat_tol:
                continue
            d = haversine_m(lat, lon, ap.lat, ap.lon)
            if d <= best_d:
                best_d = d
                best_ap = ap
        return best_ap

    def parse_flight_code(self, raw: str) -> ParsedFlightCode:
        cleaned = re.sub(r"[\s\-_/]+", "", raw.strip().upper())
        if not cleaned:
            return ParsedFlightCode("", "", "", "", "", "")

        # Try 2-char IATA flight code first if carrier exists in our airline table
        # (prevents ambiguous matches like "3U8881" or "CA981")
        m_iata = _IATA_FLIGHT_RE.match(cleaned)
        if m_iata:
            carrier, num = m_iata.group(1), m_iata.group(2)
            entry = self.airline_by_iata.get(carrier)
            if entry:
                icao_carrier = entry.icao
                return ParsedFlightCode(
                    display_code=f"{carrier}{num}",
                    iata_carrier=carrier,
                    icao_carrier=icao_carrier,
                    number=num,
                    icao_callsign=f"{icao_carrier}{num}" if icao_carrier else f"{carrier}{num}",
                    airline_name=entry.display_name,
                )

        # Try 3-letter ICAO callsign (e.g. CCA981, CQH8815, QFA1)
        m_icao = _ICAO_FLIGHT_RE.match(cleaned)
        if m_icao:
            carrier, num = m_icao.group(1), m_icao.group(2)
            entry = self.airline_by_icao.get(carrier)
            if entry:
                display = f"{entry.iata}{num}" if entry.iata else f"{carrier}{num}"
                return ParsedFlightCode(
                    display_code=display,
                    iata_carrier=entry.iata,
                    icao_carrier=carrier,
                    number=num,
                    icao_callsign=f"{carrier}{num}",
                    airline_name=entry.display_name,
                )
            return ParsedFlightCode(
                display_code=cleaned,
                iata_carrier="",
                icao_carrier=carrier,
                number=num,
                icao_callsign=cleaned,
                airline_name="",
            )

        # Fallback: unrecognized IATA carrier code (still allow ADSBDB/HexDB attempt)
        if m_iata:
            carrier, num = m_iata.group(1), m_iata.group(2)
            return ParsedFlightCode(
                display_code=cleaned,
                iata_carrier=carrier,
                icao_carrier="",
                number=num,
                icao_callsign=cleaned,
                airline_name="",
            )

        return ParsedFlightCode(cleaned, "", "", "", cleaned, "")
