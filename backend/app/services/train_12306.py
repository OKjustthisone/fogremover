from __future__ import annotations

import asyncio
import datetime as dt
import logging
from typing import Optional

import httpx

from app.models import (
    RouteProfile,
    StopInfo,
    TrainCandidate,
    TrainSearchResponse,
    TrainStopsResponse,
)
from app.services.stations import StationStore

logger = logging.getLogger(__name__)

SEARCH_URL = "https://search.12306.cn/search/v1/train/search"
STOPS_URL = "https://kyfw.12306.cn/otn/czxx/queryByTrainNo"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Referer": "https://kyfw.12306.cn/otn/leftTicket/init",
    "Accept": "application/json, text/plain, */*",
}


def suggest_profile(train_code: str) -> RouteProfile:
    code = (train_code or "").strip().upper()
    if not code:
        return "all_tracks_1435"
    first = code[0]
    if first in ("G", "C", "D"):
        return "all_tracks_1435"
    if first in ("Z", "T", "K", "Y", "S") or first.isdigit():
        return "non_tgv"
    return "all_tracks_1435"


def _parse_hhmm(value: str) -> Optional[int]:
    if not value or value.strip() in ("----", "--:--", "-"):
        return None
    parts = value.strip().split(":")
    if len(parts) != 2:
        return None
    try:
        hour = int(parts[0])
        minute = int(parts[1])
        if 0 <= hour <= 23 and 0 <= minute <= 59:
            return hour * 60 + minute
    except ValueError:
        return None
    return None


def _compute_day_offsets(raw_stops: list[dict]) -> list[int]:
    day_offsets: list[int] = []
    current_day = 0
    prev_minute: Optional[int] = None

    for stop in raw_stops:
        arr_min = _parse_hhmm(stop.get("arrive_time", ""))
        dep_min = _parse_hhmm(stop.get("start_time", ""))

        if arr_min is not None:
            if prev_minute is not None and arr_min < prev_minute:
                current_day += 1
            prev_minute = arr_min

        stop_day = current_day

        if dep_min is not None:
            if prev_minute is not None and dep_min < prev_minute:
                current_day += 1
            prev_minute = dep_min

        day_offsets.append(stop_day)

    return day_offsets


class Train12306Service:
    def __init__(self, station_store: StationStore) -> None:
        self.station_store = station_store
        self._client: Optional[httpx.AsyncClient] = None

    async def initialize(self) -> None:
        self._client = httpx.AsyncClient(headers=HEADERS, timeout=12.0, follow_redirects=True)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _parse_iso_date(self, date_str: Optional[str]) -> dt.date:
        if not date_str:
            return dt.date.today()
        cleaned = date_str.strip().replace("/", "-")
        if len(cleaned) == 8 and cleaned.isdigit():
            return dt.date.fromisoformat(f"{cleaned[:4]}-{cleaned[4:6]}-{cleaned[6:8]}")
        return dt.date.fromisoformat(cleaned)

    async def _query_search_api(self, keyword: str, d: dt.date) -> list[dict]:
        if self._client is None:
            raise RuntimeError("Train12306Service is not initialized")
        resp = await self._client.get(
            SEARCH_URL,
            params={"keyword": keyword, "date": d.strftime("%Y%m%d")},
        )
        resp.raise_for_status()
        payload = resp.json()
        data = payload.get("data")
        if isinstance(data, list):
            return data
        return []

    async def search_trains(
        self,
        keyword: str,
        date_str: Optional[str] = None,
        auto_probe_dates: bool = True,
    ) -> TrainSearchResponse:
        kw = keyword.strip().upper()
        req_date = self._parse_iso_date(date_str)
        today = dt.date.today()
        matched_date = req_date
        used_fallback = False
        notice: Optional[str] = None

        in_active_window = (today - dt.timedelta(days=2)) <= req_date <= (today + dt.timedelta(days=30))
        raw_items: list[dict] = []

        if in_active_window:
            raw_items = await self._query_search_api(kw, req_date)
            if not raw_items and auto_probe_dates:
                for delta in (1, 2, 3):
                    probe_date = req_date + dt.timedelta(days=delta)
                    probe_items = await self._query_search_api(kw, probe_date)
                    if probe_items:
                        raw_items = probe_items
                        matched_date = probe_date
                        notice = f"未查到 {req_date.isoformat()} 的班次，已自动匹配 {probe_date.isoformat()} 的现行时刻表。"
                        break

        if not raw_items and auto_probe_dates:
            for delta in (0, 1, 2, 3):
                probe_date = today + dt.timedelta(days=delta)
                probe_items = await self._query_search_api(kw, probe_date)
                if probe_items:
                    raw_items = probe_items
                    matched_date = probe_date
                    used_fallback = True
                    if req_date < today:
                        notice = (
                            f"12306 仅提供近期时刻表，未查到 {req_date.isoformat()} 的历史班次；"
                            f"已自动使用现行时刻表（{probe_date.isoformat()}）匹配停站，"
                            f"导出文件名与 GPX 时间戳仍会保留 {req_date.isoformat()}。"
                            "若当年停站不同，可在下方调整或手动选站。"
                        )
                    else:
                        notice = f"未查到 {req_date.isoformat()} 的班次，已自动匹配 {probe_date.isoformat()} 的现行时刻表。"
                    break

        candidates: list[TrainCandidate] = []
        for item in raw_items:
            code = str(item.get("station_train_code") or "").strip().upper()
            train_no = str(item.get("train_no") or "").strip()
            if not train_no or not code:
                continue
            try:
                total_num = int(item.get("total_num") or 0)
            except ValueError:
                total_num = 0
            candidates.append(
                TrainCandidate(
                    train_no=train_no,
                    train_code=code,
                    from_station=str(item.get("from_station") or "").strip(),
                    to_station=str(item.get("to_station") or "").strip(),
                    total_num=total_num,
                    date=str(item.get("date") or matched_date.strftime("%Y%m%d")),
                )
            )

        # Exact match first, then prefix match, then shorter codes
        candidates.sort(
            key=lambda c: (
                0 if c.train_code == kw else (1 if c.train_code.startswith(kw) else 2),
                len(c.train_code),
                c.train_code,
            )
        )

        return TrainSearchResponse(
            query=kw,
            requested_date=req_date.isoformat(),
            matched_date=matched_date.isoformat(),
            used_current_timetable_fallback=used_fallback,
            notice=notice,
            suggested_profile=suggest_profile(kw),
            candidates=candidates,
        )

    async def get_train_stops(
        self,
        train_no: str,
        from_station: str,
        to_station: str,
        date_str: Optional[str] = None,
        train_code: str = "",
    ) -> TrainStopsResponse:
        if self._client is None:
            raise RuntimeError("Train12306Service is not initialized")

        d = self._parse_iso_date(date_str)
        from_code = self.station_store.get_telecode(from_station) or "BJP"
        to_code = self.station_store.get_telecode(to_station) or "SHH"

        resp = await self._client.get(
            STOPS_URL,
            params={
                "train_no": train_no.strip(),
                "from_station_telecode": from_code,
                "to_station_telecode": to_code,
                "depart_date": d.isoformat(),
            },
        )
        resp.raise_for_status()
        payload = resp.json()
        raw_stops = payload.get("data", {}).get("data", [])
        if not isinstance(raw_stops, list):
            raw_stops = []

        day_offsets = _compute_day_offsets(raw_stops)

        sem = asyncio.Semaphore(6)

        async def _resolve_one(idx: int, raw: dict) -> StopInfo:
            name = str(raw.get("station_name") or "").strip()
            async with sem:
                lat, lon, source = await self.station_store.resolve_coord(name)
            return StopInfo(
                station_no=str(raw.get("station_no") or f"{idx + 1:02d}"),
                station_name=name,
                arrive_time=str(raw.get("arrive_time") or "----"),
                start_time=str(raw.get("start_time") or "----"),
                stopover_time=str(raw.get("stopover_time") or "----"),
                day_offset=day_offsets[idx],
                lat=lat,
                lon=lon,
                telecode=self.station_store.get_telecode(name),
                coord_source=source,  # type: ignore[arg-type]
            )

        stops = list(await asyncio.gather(*[_resolve_one(i, s) for i, s in enumerate(raw_stops)]))
        resolved_code = train_code.strip().upper()
        if not resolved_code and raw_stops:
            resolved_code = str(raw_stops[0].get("station_train_code") or "").strip().upper()
        resolved_from = from_station or (stops[0].station_name if stops else "")
        resolved_to = to_station or (stops[-1].station_name if stops else "")

        return TrainStopsResponse(
            train_no=train_no.strip(),
            train_code=resolved_code,
            from_station=resolved_from,
            to_station=resolved_to,
            date=d.isoformat(),
            suggested_profile=suggest_profile(resolved_code),
            stops=stops,
        )
