from __future__ import annotations

import asyncio
from collections import OrderedDict
import logging
from typing import Any, Optional
import httpx

from app.models import AirportResult, FlightCandidate, FlightSearchResponse
from app.services.airports import AirportStore

logger = logging.getLogger(__name__)

ADSBDB_URL = "https://api.adsbdb.com/v0/callsign/{callsign}"
HEXDB_URL = "https://hexdb.io/api/v1/route/iata/{callsign}"
HEADERS = {"User-Agent": "FogRemover/0.2 (+https://github.com/OKjustthisone/fogremover)"}


def _is_international_route(stops: list[AirportResult]) -> bool:
    countries = {s.country.strip().upper() for s in stops if s.country.strip()}
    return len(countries) > 1


def _strip_leading_zeros(num: str) -> str:
    if not num:
        return num
    digits = "".join(ch for ch in num if ch.isdigit())
    suffix = num[len(digits) :] if digits else ""
    if not digits:
        return num
    stripped = digits.lstrip("0") or "0"
    return f"{stripped}{suffix}"


class FlightLookupService:
    def __init__(self, airport_store: AirportStore) -> None:
        self.airport_store = airport_store
        self._client: Optional[httpx.AsyncClient] = None
        self._cache: OrderedDict[str, FlightSearchResponse] = OrderedDict()
        self._cache_max = 300

    async def initialize(self) -> None:
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=8.0,
                follow_redirects=True,
                headers=HEADERS,
            )

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _enrich_airport_from_adsbdb(self, raw: dict[str, Any]) -> Optional[AirportResult]:
        if not raw:
            return None
        iata = (raw.get("iata_code") or "").strip().upper()
        icao = (raw.get("icao_code") or "").strip().upper()

        if iata:
            hit = self.airport_store.get_by_iata(iata)
            if hit:
                return hit
        if icao:
            hit = self.airport_store.get_by_icao(icao)
            if hit:
                return hit

        lat = raw.get("latitude")
        lon = raw.get("longitude")
        if lat is None or lon is None:
            return None
        try:
            lat_f = float(lat)
            lon_f = float(lon)
        except (TypeError, ValueError):
            return None

        name_en = (raw.get("name") or iata or icao).strip()
        city_en = (raw.get("municipality") or "").strip()
        country = (raw.get("country_iso_name") or "").strip().upper()
        elev_raw = raw.get("elevation")
        elev: Optional[int] = None
        if elev_raw is not None:
            try:
                elev = int(round(float(elev_raw)))
            except (TypeError, ValueError):
                elev = None

        return AirportResult(
            iata=iata or icao[:3],
            icao=icao,
            name_zh="",
            name_en=name_en,
            display_name=name_en,
            city_zh="",
            city_en=city_en,
            country=country,
            type="",
            lat=lat_f,
            lon=lon_f,
            elevation_ft=elev,
        )

    async def _query_adsbdb(self, callsign: str) -> Optional[FlightCandidate]:
        if not callsign:
            return None
        if self._client is None:
            await self.initialize()
        assert self._client is not None

        try:
            resp = await self._client.get(ADSBDB_URL.format(callsign=callsign))
            if resp.status_code != 200:
                return None
            data = resp.json()
            fr = (data.get("response") or {}).get("flightroute")
            if not isinstance(fr, dict):
                return None

            raw_stops = [fr.get("origin"), fr.get("midpoint"), fr.get("destination")]
            stops: list[AirportResult] = []
            for item in raw_stops:
                if not item:
                    continue
                ap = self._enrich_airport_from_adsbdb(item)
                if ap:
                    stops.append(ap)

            if len(stops) < 2:
                return None

            airline_obj = fr.get("airline") or {}
            a_iata = (airline_obj.get("iata") or "").strip().upper()
            a_icao = (airline_obj.get("icao") or "").strip().upper()
            local_airline = (
                self.airport_store.airline_by_icao.get(a_icao)
                or self.airport_store.airline_by_iata.get(a_iata)
            )
            airline_name = (
                local_airline.display_name
                if local_airline
                else (airline_obj.get("name") or "").strip()
            )
            display_code = (
                (fr.get("callsign_iata") or "").strip().upper()
                or (fr.get("callsign_icao") or "").strip().upper()
                or callsign
            )
            # Fix ADSBDB known quirk where Spring Airlines 9C is returned as 9S
            if a_icao == "CQH" and display_code.startswith("9S"):
                display_code = "9C" + display_code[2:]
                a_iata = "9C"

            return FlightCandidate(
                flight_code=display_code,
                callsign_icao=(fr.get("callsign_icao") or callsign).strip().upper(),
                airline_name=airline_name,
                airline_iata=a_iata,
                airline_icao=a_icao,
                source="adsbdb",
                stops=stops,
                is_international=_is_international_route(stops),
            )
        except Exception as exc:
            logger.debug("ADSBDB lookup failed for %s: %s", callsign, exc)
            return None

    async def _query_hexdb(
        self, callsign: str, display_code: str, airline_name: str, airline_iata: str, airline_icao: str
    ) -> Optional[FlightCandidate]:
        if not callsign:
            return None
        if self._client is None:
            await self.initialize()
        assert self._client is not None

        try:
            resp = await self._client.get(HEXDB_URL.format(callsign=callsign))
            if resp.status_code != 200:
                return None
            data = resp.json()
            route_str = (data.get("route") or "").strip().upper()
            if not route_str or "-" not in route_str:
                return None

            codes = [c.strip() for c in route_str.split("-") if c.strip()]
            stops: list[AirportResult] = []
            for code in codes:
                ap = (
                    self.airport_store.get_by_iata(code)
                    if len(code) == 3
                    else self.airport_store.get_by_icao(code)
                )
                if ap:
                    stops.append(ap)
                else:
                    # Unknown airport code; cannot draw complete route safely
                    return None

            if len(stops) < 2:
                return None

            return FlightCandidate(
                flight_code=display_code or callsign,
                callsign_icao=callsign,
                airline_name=airline_name,
                airline_iata=airline_iata,
                airline_icao=airline_icao,
                source="hexdb",
                stops=stops,
                is_international=_is_international_route(stops),
            )
        except Exception as exc:
            logger.debug("HexDB lookup failed for %s: %s", callsign, exc)
            return None

    def _dedupe_and_stitch(self, raw_candidates: list[FlightCandidate]) -> list[FlightCandidate]:
        seen_seqs: set[tuple[str, ...]] = set()
        unique: list[FlightCandidate] = []
        for cand in raw_candidates:
            seq = tuple(s.iata for s in cand.stops)
            if len(seq) < 2 or seq in seen_seqs:
                continue
            seen_seqs.add(seq)
            unique.append(cand)

        # Prefer longer routes (e.g. SYD-SIN-LHR from HexDB over SYD-SIN from ADSBDB)
        unique.sort(key=lambda c: (-len(c.stops), 0 if c.source == "adsbdb" else 1))

        # Stitch chaining 2-stop legs A->B and B->C into A->B->C if not already present
        stitched: list[FlightCandidate] = []
        for c1 in unique:
            for c2 in unique:
                if c1 is c2:
                    continue
                if c1.stops[-1].iata == c2.stops[0].iata and c1.stops[0].iata != c2.stops[-1].iata:
                    combined_stops = c1.stops + c2.stops[1:]
                    seq = tuple(s.iata for s in combined_stops)
                    if seq not in seen_seqs and len(combined_stops) <= 5:
                        seen_seqs.add(seq)
                        stitched.append(
                            FlightCandidate(
                                flight_code=c1.flight_code,
                                callsign_icao=c1.callsign_icao,
                                airline_name=c1.airline_name or c2.airline_name,
                                airline_iata=c1.airline_iata or c2.airline_iata,
                                airline_icao=c1.airline_icao or c2.airline_icao,
                                source="stitched",
                                stops=combined_stops,
                                is_international=_is_international_route(combined_stops),
                            )
                        )

        return stitched + unique

    async def search_flight(self, raw_code: str) -> FlightSearchResponse:
        query = raw_code.strip()
        parsed = self.airport_store.parse_flight_code(query)
        cache_key = (parsed.icao_callsign or parsed.display_code or query).upper()

        if cache_key in self._cache:
            self._cache.move_to_end(cache_key)
            return self._cache[cache_key]

        if not parsed.display_code:
            return FlightSearchResponse(
                query=query,
                normalized_code="",
                candidates=[],
                notice="请输入有效航班号（例如 CA981、MU5101、9C8815、QF1）。",
            )

        # Build prioritized callsigns to probe concurrently
        callsigns: list[str] = []
        for cs in (parsed.icao_callsign, parsed.display_code):
            if cs and cs not in callsigns:
                callsigns.append(cs)
        stripped_num = _strip_leading_zeros(parsed.number)
        if parsed.icao_carrier and stripped_num and stripped_num != parsed.number:
            alt_icao = f"{parsed.icao_carrier}{stripped_num}"
            if alt_icao not in callsigns:
                callsigns.append(alt_icao)

        tasks = []
        for cs in callsigns:
            tasks.append(self._query_adsbdb(cs))
            tasks.append(
                self._query_hexdb(
                    cs,
                    display_code=parsed.display_code,
                    airline_name=parsed.airline_name,
                    airline_iata=parsed.iata_carrier,
                    airline_icao=parsed.icao_carrier,
                )
            )

        results = await asyncio.gather(*tasks, return_exceptions=True)
        raw_cands: list[FlightCandidate] = []
        for item in results:
            if isinstance(item, FlightCandidate):
                # Fill in airline metadata from local store if missing
                if not item.airline_name and parsed.airline_name:
                    item = item.model_copy(
                        update={
                            "airline_name": parsed.airline_name,
                            "airline_iata": item.airline_iata or parsed.iata_carrier,
                            "airline_icao": item.airline_icao or parsed.icao_carrier,
                        }
                    )
                if parsed.iata_carrier and item.flight_code == parsed.icao_callsign:
                    item = item.model_copy(update={"flight_code": parsed.display_code})
                raw_cands.append(item)

        candidates = self._dedupe_and_stitch(raw_cands)

        notice: Optional[str] = None
        if not candidates:
            notice = (
                f"未在免费航路库中查到航班「{parsed.display_code}」。"
                "部分低成本/季节性或新开航线未被 ADSBDB/HexDB 收录，建议切换至「起降机场」手动选择或「导入航迹」。"
            )
        elif any(c.source == "hexdb" for c in candidates) and not any(
            c.source == "adsbdb" for c in candidates
        ):
            notice = "航路数据来自 HexDB 历史记录，若与实际起降机场不符可在「起降机场」中微调。"

        response = FlightSearchResponse(
            query=query,
            normalized_code=parsed.display_code,
            callsign_icao=parsed.icao_callsign,
            airline_name=parsed.airline_name or (candidates[0].airline_name if candidates else ""),
            candidates=candidates,
            notice=notice,
        )

        self._cache[cache_key] = response
        while len(self._cache) > self._cache_max:
            self._cache.popitem(last=False)
        return response
