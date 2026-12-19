from __future__ import annotations

import asyncio
import csv
import json
import logging
from pathlib import Path
from typing import Optional

import httpx

from app.models import StationResult

logger = logging.getLogger(__name__)

DATA_DIR = Path(__file__).resolve().parent.parent.parent / "data"
CN_STATIONS_CSV = DATA_DIR / "cn_stations.csv"
STATION_NAME_JS = DATA_DIR / "station_name.js"
STATION_CACHE_JSON = DATA_DIR / "station_cache.json"

STATION_NAME_JS_URL = "https://kyfw.12306.cn/otn/resources/js/framework/station_name.js"
PHOTON_URL = "https://photon.komoot.io/api/"

HEADERS = {
    "User-Agent": "FogRemover/0.1 (local railway route simulator)"
}


def _strip_zhan(name: str) -> str:
    name = name.strip()
    if len(name) > 1 and name.endswith("站"):
        return name[:-1]
    return name


class StationStore:
    def __init__(self, data_dir: Optional[Path] = None) -> None:
        self.data_dir = data_dir or DATA_DIR
        self.csv_path = self.data_dir / "cn_stations.csv"
        self.telecode_path = self.data_dir / "station_name.js"
        self.cache_path = self.data_dir / "station_cache.json"

        self.coords: dict[str, tuple[float, float]] = {}
        self.name_to_telecode: dict[str, str] = {}
        self.name_to_pinyin: dict[str, str] = {}
        self.name_to_abbr: dict[str, str] = {}
        self.cache: dict[str, list[float]] = {}
        self._cache_lock = asyncio.Lock()
        self._client: Optional[httpx.AsyncClient] = None

    async def initialize(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._client = httpx.AsyncClient(headers=HEADERS, timeout=12.0, follow_redirects=True)
        self._load_csv()
        self._load_cache()
        if not self.telecode_path.exists():
            await self._fetch_telecodes()
        self._load_telecodes()
        logger.info(
            "StationStore ready: %d WGS-84 stations, %d 12306 telecodes, %d cached",
            len(self.coords),
            len(self.name_to_telecode),
            len(self.cache),
        )

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _load_csv(self) -> None:
        if not self.csv_path.exists():
            logger.warning("cn_stations.csv not found at %s", self.csv_path)
            return
        with self.csv_path.open("r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                name = (row.get("station_name") or "").strip()
                if not name:
                    continue
                try:
                    lat = float(row["lat"])
                    lon = float(row["lon"])
                except (KeyError, ValueError):
                    continue
                if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0:
                    self.coords[name] = (lat, lon)

    def _load_cache(self) -> None:
        if not self.cache_path.exists():
            return
        try:
            data = json.loads(self.cache_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                self.cache = {
                    k: [float(v[0]), float(v[1])]
                    for k, v in data.items()
                    if isinstance(v, list) and len(v) == 2
                }
        except Exception as exc:
            logger.warning("Failed to load station cache: %s", exc)

    def _save_cache(self) -> None:
        try:
            self.cache_path.write_text(
                json.dumps(self.cache, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception as exc:
            logger.warning("Failed to save station cache: %s", exc)

    async def _fetch_telecodes(self) -> None:
        if self._client is None:
            return
        try:
            resp = await self._client.get(STATION_NAME_JS_URL)
            resp.raise_for_status()
            self.telecode_path.write_text(resp.text, encoding="utf-8")
        except Exception as exc:
            logger.warning("Failed to fetch station_name.js: %s", exc)

    def _load_telecodes(self) -> None:
        if not self.telecode_path.exists():
            return
        raw = self.telecode_path.read_text(encoding="utf-8", errors="ignore")
        # Format: @bjb|北京北|VAP|beijingbei|bjb|0|0357|北京|||
        for entry in raw.split("@")[1:]:
            parts = entry.split("|")
            if len(parts) < 5:
                continue
            name = parts[1].strip()
            telecode = parts[2].strip()
            pinyin = parts[3].strip().lower()
            abbr = parts[4].strip().lower()
            if name and telecode:
                self.name_to_telecode[name] = telecode
                if pinyin:
                    self.name_to_pinyin[name] = pinyin
                if abbr:
                    self.name_to_abbr[name] = abbr

    def get_telecode(self, name: str) -> Optional[str]:
        name = name.strip()
        if name in self.name_to_telecode:
            return self.name_to_telecode[name]
        stripped = _strip_zhan(name)
        return self.name_to_telecode.get(stripped)

    async def resolve_coord(self, name: str) -> tuple[Optional[float], Optional[float], str]:
        raw = name.strip()
        if not raw:
            return None, None, "missing"

        # 1. Exact match in bundled WGS-84 CSV
        if raw in self.coords:
            lat, lon = self.coords[raw]
            return lat, lon, "cn_stations"

        # 2. Match with trailing 站 stripped
        stripped = _strip_zhan(raw)
        if stripped in self.coords:
            lat, lon = self.coords[stripped]
            return lat, lon, "cn_stations"

        # 3. Persistent local cache
        for key in (raw, stripped):
            if key in self.cache:
                lat, lon = self.cache[key]
                return lat, lon, "cache"

        # 4. Photon fallback (OSM railway=station)
        photon_hit = await self._lookup_photon(raw)
        if photon_hit is not None:
            lat, lon, _ = photon_hit
            async with self._cache_lock:
                self.cache[raw] = [lat, lon]
                self._save_cache()
            return lat, lon, "photon"

        return None, None, "missing"

    async def _lookup_photon(self, query: str) -> Optional[tuple[float, float, str]]:
        hits = await self._search_photon(query, limit=5, prefer_china=True)
        if not hits:
            return None
        first = hits[0]
        return first.lat, first.lon, first.name

    async def _search_photon(
        self, query: str, limit: int = 5, prefer_china: bool = True
    ) -> list[StationResult]:
        if self._client is None:
            return []
        try:
            resp = await self._client.get(
                PHOTON_URL,
                params={"q": query, "osm_tag": "railway:station", "limit": limit},
            )
            resp.raise_for_status()
            features = resp.json().get("features", [])
        except Exception as exc:
            logger.debug("Photon lookup failed for %s: %s", query, exc)
            return []

        cn_results: list[StationResult] = []
        other_results: list[StationResult] = []
        for feat in features:
            geom = feat.get("geometry") or {}
            coords = geom.get("coordinates") or []
            props = feat.get("properties") or {}
            if len(coords) != 2:
                continue
            lon, lat = float(coords[0]), float(coords[1])
            name = props.get("name") or query
            item = StationResult(
                name=name,
                lat=lat,
                lon=lon,
                telecode=self.get_telecode(name),
                pinyin=self.name_to_pinyin.get(_strip_zhan(name)),
                source="photon",
            )
            if 18.0 <= lat <= 54.0 and 73.0 <= lon <= 136.0:
                cn_results.append(item)
            else:
                other_results.append(item)

        if prefer_china:
            return (cn_results + other_results)[:limit]
        return (cn_results + other_results)[:limit]

    async def search_stations(
        self, query: str, limit: int = 12, include_global: bool = False
    ) -> list[StationResult]:
        q = query.strip()
        if not q:
            return []
        q_lower = q.lower()
        q_stripped = _strip_zhan(q)

        scored: list[tuple[int, str, tuple[float, float]]] = []
        for name, coord in self.coords.items():
            score = 0
            pinyin = self.name_to_pinyin.get(name, "")
            abbr = self.name_to_abbr.get(name, "")
            if name == q or name == q_stripped:
                score = 100
            elif name.startswith(q) or name.startswith(q_stripped):
                score = 80
            elif q in name or (q_stripped and q_stripped in name):
                score = 60
            elif pinyin and pinyin.startswith(q_lower):
                score = 50
            elif abbr and abbr.startswith(q_lower):
                score = 45
            elif pinyin and q_lower in pinyin:
                score = 25
            if score > 0:
                scored.append((score, name, coord))

        scored.sort(key=lambda x: (-x[0], len(x[1]), x[1]))
        results: list[StationResult] = []
        for _, name, (lat, lon) in scored[:limit]:
            results.append(
                StationResult(
                    name=name,
                    lat=lat,
                    lon=lon,
                    telecode=self.name_to_telecode.get(name),
                    pinyin=self.name_to_pinyin.get(name),
                    source="cn_stations",
                )
            )

        if include_global and len(results) < max(3, limit // 2):
            remote = await self._search_photon(q, limit=max(5, limit - len(results)), prefer_china=True)
            seen = {(round(r.lat, 3), round(r.lon, 3)) for r in results}
            for item in remote:
                key = (round(item.lat, 3), round(item.lon, 3))
                if key not in seen:
                    results.append(item)
                    seen.add(key)
                if len(results) >= limit:
                    break

        return results[:limit]
