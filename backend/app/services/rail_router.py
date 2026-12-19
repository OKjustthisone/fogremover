from __future__ import annotations

import asyncio
from collections import OrderedDict
import logging
import math
from typing import Optional

import httpx

from app.models import (
    Coord,
    RouteProfile,
    SegmentRouteResponse,
    TrainRouteResponse,
    TrainRouteStopInput,
    TrainSegmentResult,
)
from app.services.track_export import haversine_m, polyline_distance_m

logger = logging.getLogger(__name__)

ORR_ROUTE_URL = "https://routing.openrailrouting.org/route"
VALID_ORR_PROFILES: tuple[RouteProfile, ...] = (
    "all_tracks_1435",
    "all_tracks",
    "non_tgv",
    "tgv_all",
    "tramtrain",
)
FALLBACK_ORDER: tuple[RouteProfile, ...] = (
    "all_tracks_1435",
    "all_tracks",
    "non_tgv",
    "tgv_all",
)
GUARDRAIL_CANDIDATES: tuple[RouteProfile, ...] = (
    "all_tracks_1435",
    "all_tracks",
)
CACHE_MAX_SIZE = 500
METERS_PER_DEG_LAT = 111319.490793

HEADERS = {
    "User-Agent": "FogRemover/0.1 (local railway route simulator)",
    "Content-Type": "application/json",
}

PERP_OFFSETS_M: tuple[float, ...] = (
    -220.0,
    -150.0,
    -80.0,
    -30.0,
    30.0,
    80.0,
    150.0,
    220.0,
)

FALLBACK_AXIS_OFFSETS_M: tuple[tuple[float, float], ...] = (
    (100.0, 0.0),
    (-100.0, 0.0),
    (0.0, 100.0),
    (0.0, -100.0),
    (180.0, 0.0),
    (-180.0, 0.0),
    (0.0, 180.0),
    (0.0, -180.0),
)

VIA_OFFSETS_M: tuple[tuple[float, float], ...] = (
    (20.0, 0.0),
    (-20.0, 0.0),
    (0.0, 20.0),
    (0.0, -20.0),
)


def offset_coord(pt: Coord, north_m: float, east_m: float) -> Coord:
    dlat = north_m / METERS_PER_DEG_LAT
    cos_lat = max(0.01, math.cos(math.radians(pt[0])))
    dlon = east_m / (METERS_PER_DEG_LAT * cos_lat)
    return (pt[0] + dlat, pt[1] + dlon)


def _vec_local(a: Coord, b: Coord) -> tuple[float, float]:
    cos_lat = max(0.01, math.cos(math.radians((a[0] + b[0]) * 0.5)))
    return ((b[1] - a[1]) * cos_lat, b[0] - a[0])


def _angle_deg(v1: tuple[float, float], v2: tuple[float, float]) -> float:
    n1 = math.hypot(v1[0], v1[1])
    n2 = math.hypot(v2[0], v2[1])
    if n1 < 1e-12 or n2 < 1e-12:
        return 0.0
    cos_a = max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)))
    return math.degrees(math.acos(cos_a))


def _point_at_dist_back(coords: list[Coord], dist_m: float) -> Coord:
    acc = 0.0
    for i in range(len(coords) - 1, 0, -1):
        d = haversine_m(coords[i][0], coords[i][1], coords[i - 1][0], coords[i - 1][1])
        if acc + d >= dist_m:
            return coords[i - 1]
        acc += d
    return coords[0]


def _point_at_dist_fwd(coords: list[Coord], dist_m: float) -> Coord:
    acc = 0.0
    for i in range(0, len(coords) - 1):
        d = haversine_m(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1])
        if acc + d >= dist_m:
            return coords[i + 1]
        acc += d
    return coords[-1]


def project_onto_polyline(target: Coord, poly: list[Coord]) -> tuple[Coord, float]:
    """Exact local-metric point-to-segment projection onto every chord of a [lat, lon] polyline."""
    if not poly:
        return target, float("inf")
    if len(poly) == 1:
        return poly[0], haversine_m(target[0], target[1], poly[0][0], poly[0][1])

    cos_lat = max(0.01, math.cos(math.radians(target[0])))
    m_lat = METERS_PER_DEG_LAT
    m_lon = m_lat * cos_lat

    best_d = float("inf")
    best_pt: Coord = poly[0]
    for i in range(len(poly) - 1):
        a = poly[i]
        b = poly[i + 1]
        ax = (a[1] - target[1]) * m_lon
        ay = (a[0] - target[0]) * m_lat
        bx = (b[1] - target[1]) * m_lon
        by = (b[0] - target[0]) * m_lat
        vx = bx - ax
        vy = by - ay
        vlen2 = vx * vx + vy * vy
        t = 0.0 if vlen2 < 1e-9 else max(0.0, min(1.0, -(ax * vx + ay * vy) / vlen2))
        px = ax + t * vx
        py = ay + t * vy
        d = math.hypot(px, py)
        if d < best_d:
            best_d = d
            best_pt = (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))
    return best_pt, best_d


def detect_hairpins(
    coords: list[Coord],
    angle_threshold_deg: float = 135.0,
    min_step_m: float = 3.0,
) -> list[tuple[int, float, float, float]]:
    """Collapse tiny consecutive duplicates (< min_step_m) and return vertices turning >= angle_threshold_deg."""
    if len(coords) < 3:
        return []
    clean: list[Coord] = [coords[0]]
    for pt in coords[1:]:
        if haversine_m(clean[-1][0], clean[-1][1], pt[0], pt[1]) >= min_step_m:
            clean.append(pt)
    if len(clean) < 3:
        return []

    hits: list[tuple[int, float, float, float]] = []
    for i in range(1, len(clean) - 1):
        deg = _angle_deg(_vec_local(clean[i - 1], clean[i]), _vec_local(clean[i], clean[i + 1]))
        if deg >= angle_threshold_deg:
            hits.append((i, clean[i][0], clean[i][1], deg))
    return hits


def detect_segment_reversals(
    coords: list[Coord],
    dedup_radius_m: float = 2000.0,
) -> list[tuple[float, float, float]]:
    """Detect BOTH sharp micro hairpins and smooth multi-vertex curved U-turns (150m/500m/1500m)."""
    if len(coords) < 3:
        return []

    hits: list[tuple[float, float, float]] = []

    def _add_hit(lat: float, lon: float, deg: float) -> None:
        if not any(haversine_m(lat, lon, h[0], h[1]) < dedup_radius_m for h in hits):
            hits.append((lat, lon, deg))

    for _, lat, lon, deg in detect_hairpins(coords, angle_threshold_deg=135.0, min_step_m=3.0):
        _add_hit(lat, lon, deg)

    cum: list[float] = [0.0]
    for i in range(1, len(coords)):
        cum.append(cum[-1] + haversine_m(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]))

    for win in (150.0, 500.0, 1500.0):
        j_back = 0
        j_fwd = 0
        for i in range(1, len(coords) - 1):
            while j_back < i and cum[i] - cum[j_back] > win:
                j_back += 1
            while j_fwd < len(coords) - 1 and cum[j_fwd] - cum[i] < win:
                j_fwd += 1
            if cum[i] - cum[j_back] < win * 0.4 or cum[j_fwd] - cum[i] < win * 0.4:
                continue
            deg = _angle_deg(_vec_local(coords[j_back], coords[i]), _vec_local(coords[i], coords[j_fwd]))
            if deg >= 140.0:
                _add_hit(coords[i][0], coords[i][1], deg)

    return hits


def count_station_join_reversals(seg_in: list[Coord], seg_out: list[Coord]) -> int:
    """Count approach-to-departure reversals across a station join (micro, macro angles, and stem overlap)."""
    if len(seg_in) < 2 or len(seg_out) < 2:
        return 0
    cnt = 0
    if detect_hairpins(seg_in[-5:] + seg_out[:5], angle_threshold_deg=135.0, min_step_m=3.0):
        cnt = 1
    else:
        mid = seg_in[-1]
        for w in (60.0, 200.0, 600.0, 1500.0):
            p_in = _point_at_dist_back(seg_in, w)
            p_out = _point_at_dist_fwd(seg_out, w)
            if _angle_deg(_vec_local(p_in, mid), _vec_local(mid, p_out)) >= 130.0:
                cnt = 1
                break

    stem_in = _point_at_dist_back(seg_in, 250.0)
    stem_out = _point_at_dist_fwd(seg_out, 250.0)
    if (
        haversine_m(stem_in[0], stem_in[1], mid := seg_in[-1][0], seg_in[-1][1]) >= 120.0
        and haversine_m(stem_out[0], stem_out[1], mid, seg_in[-1][1]) >= 120.0
        and haversine_m(stem_in[0], stem_in[1], stem_out[0], stem_out[1]) < 60.0
    ):
        cnt += 1
    return cnt


def _perpendicular_station_candidates(
    base_pt: Coord,
    track_tangent: tuple[float, float],
    offsets_m: tuple[float, ...] = PERP_OFFSETS_M,
) -> list[Coord]:
    tx, ty = track_tangent
    norm = math.hypot(tx, ty)
    if norm < 1e-12:
        return [offset_coord(base_pt, nm, em) for nm, em in FALLBACK_AXIS_OFFSETS_M]
    ux = tx / norm
    uy = ty / norm
    px = -uy
    py = ux
    return [offset_coord(base_pt, py * off, px * off) for off in offsets_m]


def _dedup_candidates(
    candidates: list[Coord],
    exclude: list[Coord],
    min_sep_m: float = 10.0,
) -> list[Coord]:
    out: list[Coord] = []
    seen = list(exclude)
    for c in candidates:
        if any(haversine_m(c[0], c[1], s[0], s[1]) < min_sep_m for s in seen):
            continue
        out.append(c)
        seen.append(c)
    return out


def _parse_hhmm_minutes(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    s = value.strip()
    if s in ("", "----", "--:--", "-"):
        return None
    parts = s.split(":")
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


def _compute_segment_duration_minutes(
    stop_a: TrainRouteStopInput,
    stop_b: TrainRouteStopInput,
) -> Optional[float]:
    start_min = _parse_hhmm_minutes(stop_a.start_time)
    if start_min is None:
        start_min = _parse_hhmm_minutes(stop_a.arrive_time)
    end_min = _parse_hhmm_minutes(stop_b.arrive_time)
    if end_min is None:
        end_min = _parse_hhmm_minutes(stop_b.start_time)
    if start_min is None or end_min is None:
        return None

    start_total = stop_a.day_offset * 1440 + start_min
    end_total = stop_b.day_offset * 1440 + end_min
    diff = end_total - start_total
    if diff <= 0 and abs(diff) < 1440:
        diff += 1440
    if diff <= 0:
        return None
    return float(diff)


class RailRouterService:
    def __init__(self) -> None:
        self._client: Optional[httpx.AsyncClient] = None
        self._raw_cache: OrderedDict[
            tuple[tuple[Coord, ...], RouteProfile], tuple[list[Coord], float]
        ] = OrderedDict()

    async def initialize(self) -> None:
        self._client = httpx.AsyncClient(headers=HEADERS, timeout=25.0, follow_redirects=True)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _cache_key(
        self, points: list[Coord], profile: RouteProfile
    ) -> tuple[tuple[Coord, ...], RouteProfile]:
        # 6 decimals (~0.11m) avoids colliding opposite-direction double tracks (~4.5m apart)
        rounded = tuple((round(lat, 6), round(lon, 6)) for lat, lon in points)
        return rounded, profile

    def _get_cached_raw(
        self, key: tuple[tuple[Coord, ...], RouteProfile]
    ) -> Optional[tuple[list[Coord], float]]:
        if key in self._raw_cache:
            self._raw_cache.move_to_end(key)
            return self._raw_cache[key]
        return None

    def _set_cached_raw(
        self,
        key: tuple[tuple[Coord, ...], RouteProfile],
        value: tuple[list[Coord], float],
    ) -> None:
        self._raw_cache[key] = value
        self._raw_cache.move_to_end(key)
        while len(self._raw_cache) > CACHE_MAX_SIZE:
            self._raw_cache.popitem(last=False)

    async def _call_orr(
        self, points: list[Coord], profile: RouteProfile
    ) -> tuple[list[Coord], float]:
        if self._client is None:
            raise RuntimeError("RailRouterService is not initialized")

        payload = {
            "points": [[lon, lat] for lat, lon in points],
            "profile": profile,
            "points_encoded": False,
            "instructions": False,
        }

        resp = await self._client.post(ORR_ROUTE_URL, json=payload)
        if resp.status_code != 200:
            detail = ""
            try:
                detail = str(resp.json().get("message", ""))
            except Exception:
                detail = resp.text[:160]
            raise ValueError(f"HTTP {resp.status_code}: {detail}")

        data = resp.json()
        paths = data.get("paths") or []
        if not paths:
            raise ValueError("No path returned by OpenRailRouting")

        path = paths[0]
        raw_coords = path.get("points", {}).get("coordinates") or []
        if len(raw_coords) < 2:
            raise ValueError("Insufficient coordinates returned by OpenRailRouting")

        # IMMEDIATELY flip GeoJSON [lon, lat] -> internal API [lat, lon]
        coords: list[Coord] = [(float(pt[1]), float(pt[0])) for pt in raw_coords]
        dist_m = float(path.get("distance") or polyline_distance_m(coords))
        return coords, dist_m

    async def _call_orr_cached(
        self, points: list[Coord], profile: RouteProfile
    ) -> tuple[list[Coord], float]:
        key = self._cache_key(points, profile)
        cached = self._get_cached_raw(key)
        if cached is not None:
            return cached
        result = await self._call_orr(points, profile)
        self._set_cached_raw(key, result)
        return result

    async def route_segment(
        self,
        points: list[Coord],
        profile: RouteProfile = "all_tracks_1435",
        duration_minutes: Optional[float] = None,
    ) -> SegmentRouteResponse:
        if len(points) < 2 or profile == "manual":
            return SegmentRouteResponse(
                coordinates=[(float(lat), float(lon)) for lat, lon in points],
                distance_m=polyline_distance_m(points),
                profile=profile,
                actual_profile="manual",
                status="manual",
                warning=None,
            )

        if len(points) == 2 and haversine_m(points[0][0], points[0][1], points[1][0], points[1][1]) < 5.0:
            return SegmentRouteResponse(
                coordinates=[(float(lat), float(lon)) for lat, lon in points],
                distance_m=polyline_distance_m(points),
                profile=profile,
                actual_profile=profile,
                status="manual",
                warning="起终点过于接近，已保持直连。",
            )

        cascade: list[RouteProfile] = []
        if profile in VALID_ORR_PROFILES:
            cascade.append(profile)
        for p in FALLBACK_ORDER:
            if p not in cascade:
                cascade.append(p)

        chosen_coords: Optional[list[Coord]] = None
        chosen_dist_m = 0.0
        actual_profile: RouteProfile = profile
        warning: Optional[str] = None
        last_err: Optional[str] = None

        for idx, candidate_profile in enumerate(cascade):
            try:
                coords, dist_m = await self._call_orr_cached(points, candidate_profile)
                chosen_coords = coords
                chosen_dist_m = dist_m
                actual_profile = candidate_profile
                if idx > 0:
                    warning = f"{profile} 未连通，已自动切换至 {candidate_profile}"
                break
            except Exception as exc:
                last_err = str(exc)
                logger.info("ORR profile %s failed (%s); trying next", candidate_profile, last_err)

        if chosen_coords is None:
            logger.warning("All OpenRailRouting profiles failed for segment: %s", last_err)
            return SegmentRouteResponse(
                coordinates=[(float(lat), float(lon)) for lat, lon in points],
                distance_m=polyline_distance_m(points),
                profile=profile,
                actual_profile="manual",
                status="straight_fallback",
                warning="未能吸附到 OSM 铁路网，已回退为直线连接；请在卫星地图上切换为自由折线或拖动节点手动微调。",
            )

        # Automatic detour & impossible-speed guardrail
        straight_m = polyline_distance_m(points)
        geometric_detour = straight_m >= 15_000.0 and (chosen_dist_m / straight_m) > 1.75
        impossible_speed = (
            duration_minutes is not None
            and duration_minutes > 5.0
            and ((chosen_dist_m / 1000.0) / (duration_minutes / 60.0)) > 360.0
        )

        if geometric_detour or impossible_speed:
            best_alt: Optional[tuple[list[Coord], float, RouteProfile]] = None
            for alt_profile in GUARDRAIL_CANDIDATES:
                if alt_profile == actual_profile:
                    continue
                try:
                    alt_coords, alt_dist_m = await self._call_orr_cached(points, alt_profile)
                except Exception as exc:
                    logger.info("Guardrail alt profile %s failed: %s", alt_profile, exc)
                    continue
                if best_alt is None or alt_dist_m < best_alt[1]:
                    best_alt = (alt_coords, alt_dist_m, alt_profile)

            if best_alt is not None and best_alt[1] < chosen_dist_m * 0.85:
                orig_profile = actual_profile
                orig_dist_km = chosen_dist_m / 1000.0
                chosen_coords, chosen_dist_m, actual_profile = best_alt
                warning = (
                    f"检测到 {orig_profile} 存在明显绕行（{orig_dist_km:.1f} km），"
                    f"已自动优化为 {actual_profile}（{chosen_dist_m / 1000.0:.1f} km）"
                )

        # Via-point parallel-track reversal guard (tiny ±20m nudge across double/quad tracks)
        if len(points) >= 3:
            current_revs = detect_segment_reversals(chosen_coords)
            if current_revs:
                best_via_coords = chosen_coords
                best_via_dist = chosen_dist_m
                best_via_rev_count = len(current_revs)
                for via_idx in range(1, len(points) - 1):
                    vp = points[via_idx]
                    near_rev = any(
                        haversine_m(rv[0], rv[1], vp[0], vp[1]) <= 15_000.0 for rv in current_revs
                    )
                    if not near_rev:
                        continue
                    for north_m, east_m in VIA_OFFSETS_M:
                        nudged = list(points)
                        nudged[via_idx] = offset_coord(vp, north_m, east_m)
                        try:
                            n_coords, n_dist = await self._call_orr_cached(nudged, actual_profile)
                        except Exception:
                            continue
                        n_rev_count = len(detect_segment_reversals(n_coords))
                        if n_rev_count < best_via_rev_count or (
                            n_rev_count == best_via_rev_count and n_dist < best_via_dist * 0.995
                        ):
                            best_via_coords = n_coords
                            best_via_dist = n_dist
                            best_via_rev_count = n_rev_count
                    if best_via_rev_count == 0:
                        break
                if best_via_rev_count < len(current_revs):
                    chosen_coords = best_via_coords
                    chosen_dist_m = best_via_dist

        return SegmentRouteResponse(
            coordinates=chosen_coords,
            distance_m=chosen_dist_m,
            profile=profile,
            actual_profile=actual_profile,
            status="rail_snapped",
            warning=warning,
        )

    async def route_train(
        self,
        stops: list[TrainRouteStopInput],
        profile: RouteProfile = "all_tracks_1435",
        prev_stop: Optional[TrainRouteStopInput] = None,
        next_stop: Optional[TrainRouteStopInput] = None,
    ) -> TrainRouteResponse:
        indexed_valid = [
            (i, s)
            for i, s in enumerate(stops)
            if s.lat is not None and s.lon is not None
        ]
        snapped_stops: list[Optional[Coord]] = [
            (float(s.lat), float(s.lon)) if s.lat is not None and s.lon is not None else None
            for s in stops
        ]
        if len(indexed_valid) < 2:
            return TrainRouteResponse(
                profile=profile,
                total_distance_m=0.0,
                segments=[],
                snapped_stops=snapped_stops,
                optimized_stop_count=0,
                remaining_reversal_count=0,
            )

        n_valid = len(indexed_valid)
        raw_coords: list[Coord] = [
            (float(s.lat), float(s.lon)) for _, s in indexed_valid  # type: ignore[arg-type]
        ]
        resolved_coords: list[Coord] = list(raw_coords)
        locked_flags: list[bool] = [bool(s.locked) for _, s in indexed_valid]

        sem = asyncio.Semaphore(6)

        async def _route_pair_at(k: int, coord_a: Coord, coord_b: Coord) -> SegmentRouteResponse:
            stop_a = indexed_valid[k][1]
            stop_b = indexed_valid[k + 1][1]
            duration_min = _compute_segment_duration_minutes(stop_a, stop_b)
            async with sem:
                return await self.route_segment(
                    [coord_a, coord_b],
                    profile=profile,
                    duration_minutes=duration_min,
                )

        def _make_seg_result(k: int, res: SegmentRouteResponse) -> TrainSegmentResult:
            idx_a, stop_a = indexed_valid[k]
            idx_b, stop_b = indexed_valid[k + 1]
            return TrainSegmentResult(
                id=f"{stop_a.station_no}-{stop_b.station_no}",
                from_index=idx_a,
                to_index=idx_b,
                from_name=stop_a.station_name,
                to_name=stop_b.station_name,
                coordinates=res.coordinates,
                distance_m=res.distance_m,
                profile=res.profile,
                actual_profile=res.actual_profile,
                status=res.status,
                warning=res.warning,
            )

        def _near_revs(coords: list[Coord], anchor: Coord, radius_m: float = 25_000.0) -> int:
            return sum(
                1
                for rv in detect_segment_reversals(coords)
                if haversine_m(rv[0], rv[1], anchor[0], anchor[1]) <= radius_m
            )

        if profile != "manual":
            # Phase 1: Parallel Prev -> Next through-projection for every unlocked valid stop
            prev_ctx_coord: Optional[Coord] = (
                (float(prev_stop.lat), float(prev_stop.lon))
                if prev_stop is not None and prev_stop.lat is not None and prev_stop.lon is not None
                else None
            )
            next_ctx_coord: Optional[Coord] = (
                (float(next_stop.lat), float(next_stop.lon))
                if next_stop is not None and next_stop.lat is not None and next_stop.lon is not None
                else None
            )

            async def _project_stop(k: int) -> tuple[int, Optional[Coord]]:
                if locked_flags[k]:
                    return k, None
                left_coord = raw_coords[k - 1] if k > 0 else prev_ctx_coord
                right_coord = raw_coords[k + 1] if k < n_valid - 1 else next_ctx_coord
                if left_coord is None or right_coord is None:
                    return k, None
                try:
                    async with sem:
                        through_res = await self.route_segment(
                            [left_coord, right_coord],
                            profile=profile,
                        )
                    if through_res.status != "rail_snapped":
                        return k, None
                    proj_pt, proj_dist = project_onto_polyline(raw_coords[k], through_res.coordinates)
                    if proj_dist <= 1200.0:
                        return k, proj_pt
                except Exception as exc:
                    logger.debug("Phase 1 projection failed for stop %d: %s", k, exc)
                return k, None

            proj_results = await asyncio.gather(*[_project_stop(k) for k in range(n_valid)])
            for k, proj_pt in proj_results:
                if proj_pt is not None:
                    resolved_coords[k] = proj_pt

        # Phase 2: Route every consecutive pair concurrently
        seg_responses = list(
            await asyncio.gather(
                *[_route_pair_at(k, resolved_coords[k], resolved_coords[k + 1]) for k in range(n_valid - 1)]
            )
        )

        if profile != "manual":
            # Phase 3A: Post-routing multi-scale audit & same-track repair for EVERY unlocked intermediate station
            for k in range(n_valid - 2):
                mid_idx = k + 1
                if locked_flags[mid_idx]:
                    continue
                seg_l = seg_responses[k]
                seg_r = seg_responses[k + 1]
                if seg_l.status != "rail_snapped" or seg_r.status != "rail_snapped":
                    continue

                def _eval_station_pair(l_res: SegmentRouteResponse, r_res: SegmentRouteResponse, pt: Coord) -> tuple[int, float]:
                    jr = count_station_join_reversals(l_res.coordinates, r_res.coordinates)
                    nr = _near_revs(l_res.coordinates, pt) + _near_revs(r_res.coordinates, pt)
                    return jr + nr, l_res.distance_m + r_res.distance_m

                best_pt = resolved_coords[mid_idx]
                best_l = seg_l
                best_r = seg_r
                best_rev, best_dist = _eval_station_pair(seg_l, seg_r, best_pt)
                if best_rev == 0:
                    continue

                tested_pts: list[Coord] = [best_pt]

                async def _eval_mid_candidates(cands: list[Coord]):
                    nonlocal best_pt, best_l, best_r, best_rev, best_dist
                    if not cands:
                        return
                    async def _one(pt: Coord):
                        try:
                            cl, cr = await asyncio.gather(
                                _route_pair_at(k, resolved_coords[k], pt),
                                _route_pair_at(k + 1, pt, resolved_coords[k + 2]),
                            )
                            if cl.status != "rail_snapped" or cr.status != "rail_snapped":
                                return None
                            rv, ds = _eval_station_pair(cl, cr, pt)
                            return rv, ds, pt, cl, cr
                        except Exception:
                            return None
                    results = [x for x in await asyncio.gather(*[_one(c) for c in cands]) if x is not None]
                    results.sort(key=lambda item: (item[0], item[1]))
                    for rv, ds, pt, cl, cr in results:
                        if rv < best_rev or (rv == best_rev and ds < best_dist * 0.995):
                            best_rev, best_dist, best_pt, best_l, best_r = rv, ds, pt, cl, cr
                            break

                # Round 1: raw node, re-projection on resolved neighbors, and local 5 km through-pass
                r1_raw: list[Coord] = [raw_coords[mid_idx]]

                async def _proj_anchor(a_pt: Coord, b_pt: Coord) -> Optional[Coord]:
                    try:
                        async with sem:
                            tr = await self.route_segment([a_pt, b_pt], profile=profile)
                        if tr.status != "rail_snapped":
                            return None
                        pp, pd = project_onto_polyline(raw_coords[mid_idx], tr.coordinates)
                        return pp if pd <= 1200.0 else None
                    except Exception:
                        return None

                anchor_in = _point_at_dist_back(seg_l.coordinates, 5000.0)
                anchor_out = _point_at_dist_fwd(seg_r.coordinates, 5000.0)
                p_resolved, p_local = await asyncio.gather(
                    _proj_anchor(resolved_coords[k], resolved_coords[k + 2]),
                    _proj_anchor(anchor_in, anchor_out),
                )
                if p_resolved is not None:
                    r1_raw.append(p_resolved)
                if p_local is not None:
                    r1_raw.append(p_local)

                r1_cands = _dedup_candidates(r1_raw, tested_pts)
                tested_pts.extend(r1_cands)
                await _eval_mid_candidates(r1_cands)

                # Round 2: perpendicular track-axis yard sweep (only if reversal still remains!)
                if best_rev > 0:
                    tangent = _vec_local(_point_at_dist_back(best_l.coordinates, 200.0), best_l.coordinates[-1])
                    r2_raw = _perpendicular_station_candidates(raw_coords[mid_idx], tangent, PERP_OFFSETS_M)
                    r2_cands = _dedup_candidates(r2_raw, tested_pts)
                    tested_pts.extend(r2_cands)
                    await _eval_mid_candidates(r2_cands)

                if best_pt != resolved_coords[mid_idx]:
                    resolved_coords[mid_idx] = best_pt
                    seg_responses[k] = best_l
                    seg_responses[k + 1] = best_r

            # Phase 3B: Audit & perpendicular yard sweep for unlocked terminus stops (0 and n_valid - 1)
            for target, seg_idx in ((0, 0), (n_valid - 1, n_valid - 2)):
                if locked_flags[target]:
                    continue
                cur_res = seg_responses[seg_idx]
                if cur_res.status != "rail_snapped":
                    continue
                cur_rev = _near_revs(cur_res.coordinates, resolved_coords[target])
                if cur_rev == 0:
                    continue

                if target == 0:
                    tangent = _vec_local(cur_res.coordinates[0], _point_at_dist_fwd(cur_res.coordinates, 200.0))
                else:
                    tangent = _vec_local(_point_at_dist_back(cur_res.coordinates, 200.0), cur_res.coordinates[-1])

                cand_pool = _dedup_candidates(
                    [raw_coords[target]]
                    + _perpendicular_station_candidates(raw_coords[target], tangent, PERP_OFFSETS_M)
                    + [offset_coord(raw_coords[target], nm, em) for nm, em in ((120.0, 0.0), (-120.0, 0.0), (0.0, 120.0), (0.0, -120.0))],
                    [resolved_coords[target]],
                )

                async def _try_term(cand_pt: Coord):
                    try:
                        if target == 0:
                            cr = await _route_pair_at(0, cand_pt, resolved_coords[1])
                        else:
                            cr = await _route_pair_at(seg_idx, resolved_coords[seg_idx], cand_pt)
                        if cr.status != "rail_snapped":
                            return None
                        return _near_revs(cr.coordinates, cand_pt), cr.distance_m, cand_pt, cr
                    except Exception:
                        return None

                term_results = [x for x in await asyncio.gather(*[_try_term(c) for c in cand_pool]) if x is not None]
                term_results.sort(key=lambda item: (item[0], item[1]))
                for rv, ds, cand_pt, cr in term_results:
                    if rv < cur_rev or (rv == cur_rev and ds < cur_res.distance_m * 0.995):
                        resolved_coords[target] = cand_pt
                        seg_responses[seg_idx] = cr
                        break

        optimized_stop_count = 0
        for k, (orig_idx, _) in enumerate(indexed_valid):
            snapped_stops[orig_idx] = resolved_coords[k]
            if haversine_m(raw_coords[k][0], raw_coords[k][1], resolved_coords[k][0], resolved_coords[k][1]) >= 5.0:
                optimized_stop_count += 1

        remaining_reversal_count = sum(
            len(detect_segment_reversals(sr.coordinates))
            for sr in seg_responses
            if sr.status == "rail_snapped"
        )
        for k in range(len(seg_responses) - 1):
            if seg_responses[k].status == "rail_snapped" and seg_responses[k + 1].status == "rail_snapped":
                remaining_reversal_count += count_station_join_reversals(
                    seg_responses[k].coordinates, seg_responses[k + 1].coordinates
                )

        segments = [_make_seg_result(k, seg_responses[k]) for k in range(n_valid - 1)]
        total_distance_m = sum(seg.distance_m for seg in segments)

        return TrainRouteResponse(
            profile=profile,
            total_distance_m=total_distance_m,
            segments=segments,
            snapped_stops=snapped_stops,
            optimized_stop_count=optimized_stop_count,
            remaining_reversal_count=remaining_reversal_count,
        )
