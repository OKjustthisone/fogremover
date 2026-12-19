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

YARD_OFFSETS_M: tuple[tuple[float, float], ...] = (
    (100.0, 0.0),
    (-100.0, 0.0),
    (0.0, 100.0),
    (0.0, -100.0),
    (180.0, 0.0),
    (-180.0, 0.0),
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
        p0 = clean[i - 1]
        p1 = clean[i]
        p2 = clean[i + 1]
        cos_lat = max(0.01, math.cos(math.radians(p1[0])))
        v1x = (p1[1] - p0[1]) * cos_lat
        v1y = p1[0] - p0[0]
        v2x = (p2[1] - p1[1]) * cos_lat
        v2y = p2[0] - p1[0]
        n1 = math.hypot(v1x, v1y)
        n2 = math.hypot(v2x, v2y)
        if n1 > 0.0 and n2 > 0.0:
            cos_a = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (n1 * n2)))
            deg = math.degrees(math.acos(cos_a))
            if deg >= angle_threshold_deg:
                hits.append((i, p1[0], p1[1], deg))
    return hits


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
        rounded = tuple((round(lat, 5), round(lon, 5)) for lat, lon in points)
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

        # Avoid wasting an upstream call if all points collapse to virtually the same spot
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

        # Via-point parallel-track hairpin guard (tiny ±20m nudge across double/quad tracks)
        if len(points) >= 3:
            current_hps = detect_hairpins(chosen_coords)
            if current_hps:
                best_via_coords = chosen_coords
                best_via_dist = chosen_dist_m
                best_via_hp_count = len(current_hps)
                for via_idx in range(1, len(points) - 1):
                    vp = points[via_idx]
                    near_hp = any(
                        haversine_m((hp[1], hp[2]), vp) <= 15_000.0 for hp in current_hps
                    )
                    if not near_hp:
                        continue
                    for north_m, east_m in VIA_OFFSETS_M:
                        nudged = list(points)
                        nudged[via_idx] = offset_coord(vp, north_m, east_m)
                        try:
                            n_coords, n_dist = await self._call_orr_cached(nudged, actual_profile)
                        except Exception:
                            continue
                        n_hp_count = len(detect_hairpins(n_coords))
                        if n_hp_count < best_via_hp_count or (
                            n_hp_count == best_via_hp_count and n_dist < best_via_dist * 0.995
                        ):
                            best_via_coords = n_coords
                            best_via_dist = n_dist
                            best_via_hp_count = n_hp_count
                    if best_via_hp_count == 0:
                        break
                if best_via_hp_count < len(current_hps):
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
            # Phase 3a: Station-join hairpin pass (re-project stop k+1 onto already-resolved k -> k+2)
            for k in range(n_valid - 2):
                mid_idx = k + 1
                if locked_flags[mid_idx]:
                    continue
                seg_l = seg_responses[k]
                seg_r = seg_responses[k + 1]
                if seg_l.status != "rail_snapped" or seg_r.status != "rail_snapped":
                    continue
                join_hps = detect_hairpins(seg_l.coordinates[-3:] + seg_r.coordinates[:3])
                if not join_hps:
                    continue
                try:
                    async with sem:
                        through_res = await self.route_segment(
                            [resolved_coords[k], resolved_coords[k + 2]],
                            profile=profile,
                        )
                    if through_res.status != "rail_snapped":
                        continue
                    proj_pt, proj_dist = project_onto_polyline(raw_coords[mid_idx], through_res.coordinates)
                    if proj_dist > 1200.0:
                        continue
                    cand_l, cand_r = await asyncio.gather(
                        _route_pair_at(k, resolved_coords[k], proj_pt),
                        _route_pair_at(k + 1, proj_pt, resolved_coords[k + 2]),
                    )
                    if cand_l.status != "rail_snapped" or cand_r.status != "rail_snapped":
                        continue
                    old_hp = (
                        len(join_hps)
                        + len(detect_hairpins(seg_l.coordinates))
                        + len(detect_hairpins(seg_r.coordinates))
                    )
                    new_join_hp = len(detect_hairpins(cand_l.coordinates[-3:] + cand_r.coordinates[:3]))
                    new_hp = (
                        new_join_hp
                        + len(detect_hairpins(cand_l.coordinates))
                        + len(detect_hairpins(cand_r.coordinates))
                    )
                    old_dist = seg_l.distance_m + seg_r.distance_m
                    new_dist = cand_l.distance_m + cand_r.distance_m
                    if new_hp < old_hp or (new_hp == old_hp and new_dist < old_dist * 0.995):
                        resolved_coords[mid_idx] = proj_pt
                        seg_responses[k] = cand_l
                        seg_responses[k + 1] = cand_r
                except Exception as exc:
                    logger.debug("Phase 3a join pass failed at stop %d: %s", mid_idx, exc)

            # Phase 3b: Hairpin-triggered yard offset probing for remaining in-segment hairpins
            for k in range(n_valid - 1):
                cur_res = seg_responses[k]
                if cur_res.status != "rail_snapped":
                    continue
                hps = detect_hairpins(cur_res.coordinates)
                if not hps:
                    continue
                hp_pt: Coord = (hps[0][1], hps[0][2])
                d_start = haversine_m(hp_pt[0], hp_pt[1], resolved_coords[k][0], resolved_coords[k][1])
                d_end = haversine_m(hp_pt[0], hp_pt[1], resolved_coords[k + 1][0], resolved_coords[k + 1][1])
                target = k if d_start < d_end else k + 1
                if min(d_start, d_end) > 25_000.0 or locked_flags[target]:
                    continue

                base_pt = raw_coords[target]
                cur_hp_count = len(hps)
                cur_dist = cur_res.distance_m

                neighbor_k: Optional[int] = None
                if target == k and k > 0:
                    neighbor_k = k - 1
                elif target == k + 1 and k + 1 < n_valid - 1:
                    neighbor_k = k + 1
                orig_neighbor_hp = (
                    len(detect_hairpins(seg_responses[neighbor_k].coordinates))
                    if neighbor_k is not None
                    else 0
                )
                orig_neighbor_dist = (
                    seg_responses[neighbor_k].distance_m if neighbor_k is not None else 0.0
                )

                async def _try_offset(north_m: float, east_m: float):
                    cand_pt = offset_coord(base_pt, north_m, east_m)
                    try:
                        if target == k:
                            cand_res = await _route_pair_at(k, cand_pt, resolved_coords[k + 1])
                        else:
                            cand_res = await _route_pair_at(k, resolved_coords[k], cand_pt)
                        if cand_res.status != "rail_snapped":
                            return None
                        return cand_pt, cand_res, len(detect_hairpins(cand_res.coordinates))
                    except Exception:
                        return None

                tries = [
                    x
                    for x in await asyncio.gather(*[_try_offset(nm, em) for nm, em in YARD_OFFSETS_M])
                    if x is not None
                ]
                # Sort candidates by (hairpins, distance)
                tries.sort(key=lambda item: (item[2], item[1].distance_m))

                for cand_pt, cand_res, cand_hp in tries:
                    improves_primary = cand_hp < cur_hp_count or (
                        cand_hp == cur_hp_count and cand_res.distance_m < cur_dist * 0.995
                    )
                    if not improves_primary:
                        continue
                    if neighbor_k is not None:
                        try:
                            if neighbor_k == k - 1:
                                n_res = await _route_pair_at(neighbor_k, resolved_coords[neighbor_k], cand_pt)
                            else:
                                n_res = await _route_pair_at(neighbor_k, cand_pt, resolved_coords[neighbor_k + 1])
                        except Exception:
                            continue
                        if n_res.status != "rail_snapped":
                            continue
                        n_hp = len(detect_hairpins(n_res.coordinates))
                        total_old_hp = cur_hp_count + orig_neighbor_hp
                        total_new_hp = cand_hp + n_hp
                        total_old_dist = cur_dist + orig_neighbor_dist
                        total_new_dist = cand_res.distance_m + n_res.distance_m
                        if total_new_hp < total_old_hp or (
                            total_new_hp == total_old_hp and total_new_dist < total_old_dist * 0.995
                        ):
                            resolved_coords[target] = cand_pt
                            seg_responses[k] = cand_res
                            seg_responses[neighbor_k] = n_res
                            break
                    else:
                        resolved_coords[target] = cand_pt
                        seg_responses[k] = cand_res
                        break

        optimized_stop_count = 0
        for k, (orig_idx, _) in enumerate(indexed_valid):
            snapped_stops[orig_idx] = resolved_coords[k]
            if haversine_m(raw_coords[k][0], raw_coords[k][1], resolved_coords[k][0], resolved_coords[k][1]) >= 5.0:
                optimized_stop_count += 1

        segments = [_make_seg_result(k, seg_responses[k]) for k in range(n_valid - 1)]
        total_distance_m = sum(seg.distance_m for seg in segments)

        return TrainRouteResponse(
            profile=profile,
            total_distance_m=total_distance_m,
            segments=segments,
            snapped_stops=snapped_stops,
            optimized_stop_count=optimized_stop_count,
        )
