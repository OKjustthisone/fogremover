from __future__ import annotations

import csv
import io
import math
from typing import Literal, Optional
import xml.etree.ElementTree as ET

from app.models import (
    Coord,
    FlightProfile,
    FlightRouteResponse,
    FlightRouteStopInput,
    FlightSegmentResult,
    FlightTrackParseResponse,
    RouteStatus,
)
from app.services.airports import AirportStore
from app.services.track_export import haversine_m, polyline_distance_m

EARTH_RADIUS_KM = 6371.0088


def normalize_lon(lon: float) -> float:
    return ((((lon + 180.0) % 360.0) + 360.0) % 360.0) - 180.0


def clamp_lat(lat: float) -> float:
    return max(-90.0, min(90.0, float(lat)))


def normalize_coord(p: Coord) -> Coord:
    return (clamp_lat(p[0]), normalize_lon(float(p[1])))


def latlon_to_vec(lat: float, lon: float) -> tuple[float, float, float]:
    phi = math.radians(lat)
    lam = math.radians(lon)
    c = math.cos(phi)
    return (c * math.cos(lam), c * math.sin(lam), math.sin(phi))


def _vec_norm(v: tuple[float, float, float]) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _vec_normalize(v: tuple[float, float, float]) -> tuple[float, float, float]:
    n = _vec_norm(v)
    if n < 1e-12:
        return (1.0, 0.0, 0.0)
    return (v[0] / n, v[1] / n, v[2] / n)


def _vec_sub(
    a: tuple[float, float, float], b: tuple[float, float, float]
) -> tuple[float, float, float]:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _vec_add(
    a: tuple[float, float, float], b: tuple[float, float, float]
) -> tuple[float, float, float]:
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def _vec_scale(v: tuple[float, float, float], s: float) -> tuple[float, float, float]:
    return (v[0] * s, v[1] * s, v[2] * s)


def vec_to_latlon(x: float, y: float, z: float) -> Coord:
    n = math.sqrt(x * x + y * y + z * z)
    if n > 0:
        x, y, z = x / n, y / n, z / n
    lat = math.degrees(math.atan2(z, math.sqrt(x * x + y * y)))
    lon = math.degrees(math.atan2(y, x))
    return (clamp_lat(lat), normalize_lon(lon))


def great_circle_points(
    p1: Coord,
    p2: Coord,
    step_km: float = 25.0,
    min_points: int = 12,
    max_points: int = 320,
) -> list[Coord]:
    c1 = normalize_coord(p1)
    c2 = normalize_coord(p2)
    dist_km = haversine_m(c1[0], c1[1], c2[0], c2[1]) / 1000.0
    if dist_km < 0.05:
        return [c1, c2]

    steps = max(min_points, min(max_points, int(math.ceil(dist_km / max(1.0, step_km)))))
    v1 = latlon_to_vec(c1[0], c1[1])
    v2 = latlon_to_vec(c2[0], c2[1])
    dot = max(-1.0, min(1.0, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]))
    omega = math.acos(dot)

    if omega < 1e-8:
        return [c1, c2]

    sin_omega = math.sin(omega)
    out: list[Coord] = [c1]
    for i in range(1, steps):
        t = i / steps
        a = math.sin((1.0 - t) * omega) / sin_omega
        b = math.sin(t * omega) / sin_omega
        out.append(
            vec_to_latlon(
                a * v1[0] + b * v2[0],
                a * v1[1] + b * v2[1],
                a * v1[2] + b * v2[2],
            )
        )
    out.append(c2)
    return out


def _catmull_rom_vec(
    p0: tuple[float, float, float],
    p1: tuple[float, float, float],
    p2: tuple[float, float, float],
    p3: tuple[float, float, float],
    samples: int,
    alpha: float = 0.5,
) -> list[tuple[float, float, float]]:
    def tj(ti: float, pa: tuple[float, float, float], pb: tuple[float, float, float]) -> float:
        d = _vec_norm(_vec_sub(pb, pa))
        return ti + max(1e-6, d ** alpha)

    t0 = 0.0
    t1 = tj(t0, p0, p1)
    t2 = tj(t1, p1, p2)
    t3 = tj(t2, p2, p3)

    pts: list[tuple[float, float, float]] = []
    for i in range(1, samples):
        t = t1 + (t2 - t1) * (i / samples)

        a1 = _vec_add(
            _vec_scale(p0, (t1 - t) / (t1 - t0)),
            _vec_scale(p1, (t - t0) / (t1 - t0)),
        )
        a2 = _vec_add(
            _vec_scale(p1, (t2 - t) / (t2 - t1)),
            _vec_scale(p2, (t - t1) / (t2 - t1)),
        )
        a3 = _vec_add(
            _vec_scale(p2, (t3 - t) / (t3 - t2)),
            _vec_scale(p3, (t - t2) / (t3 - t2)),
        )

        b1 = _vec_add(
            _vec_scale(a1, (t2 - t) / (t2 - t0)),
            _vec_scale(a2, (t - t0) / (t2 - t0)),
        )
        b2 = _vec_add(
            _vec_scale(a2, (t3 - t) / (t3 - t1)),
            _vec_scale(a3, (t - t1) / (t3 - t1)),
        )

        c = _vec_add(
            _vec_scale(b1, (t2 - t) / (t2 - t1)),
            _vec_scale(b2, (t - t1) / (t2 - t1)),
        )
        pts.append(_vec_normalize(c))
    return pts


def spherical_catmull_rom(points: list[Coord], step_km: float = 25.0) -> list[Coord]:
    norm_pts = [normalize_coord(p) for p in points]
    # Deduplicate adjacent coincident control points
    cleaned: list[Coord] = []
    for p in norm_pts:
        if not cleaned or haversine_m(cleaned[-1][0], cleaned[-1][1], p[0], p[1]) >= 50.0:
            cleaned.append(p)
    if len(cleaned) < 2:
        return norm_pts[:2] if len(norm_pts) >= 2 else [norm_pts[0], norm_pts[0]]
    if len(cleaned) == 2:
        return great_circle_points(cleaned[0], cleaned[1], step_km=step_km)

    vecs = [latlon_to_vec(p[0], p[1]) for p in cleaned]
    phantom_start = _vec_normalize(_vec_sub(_vec_scale(vecs[0], 2.0), vecs[1]))
    phantom_end = _vec_normalize(_vec_sub(_vec_scale(vecs[-1], 2.0), vecs[-2]))
    ext = [phantom_start, *vecs, phantom_end]

    out: list[Coord] = [cleaned[0]]
    for i in range(len(cleaned) - 1):
        span_km = haversine_m(
            cleaned[i][0], cleaned[i][1], cleaned[i + 1][0], cleaned[i + 1][1]
        ) / 1000.0
        samples = max(12, min(200, int(math.ceil(span_km / max(1.0, step_km)))))
        mid_vecs = _catmull_rom_vec(ext[i], ext[i + 1], ext[i + 2], ext[i + 3], samples=samples)
        for v in mid_vecs:
            out.append(vec_to_latlon(v[0], v[1], v[2]))
        out.append(cleaned[i + 1])

    return out


def crosses_antimeridian(coords: list[Coord]) -> bool:
    for i in range(1, len(coords)):
        if abs(coords[i][1] - coords[i - 1][1]) > 180.0:
            return True
    return False


def estimate_flight_minutes(distance_m: float) -> float:
    dist_km = max(0.0, distance_m / 1000.0)
    if dist_km < 1.0:
        return 0.0
    if dist_km < 400.0:
        # Regional hop: taxi/climb/descent overhead scales smoothly with distance
        overhead = 12.0 + (dist_km / 400.0) * 10.0
        cruise_kmh = 520.0 + (dist_km / 400.0) * 230.0
        return round(overhead + (dist_km / cruise_kmh) * 60.0, 1)
    return round(22.0 + (dist_km / 830.0) * 60.0, 1)


def route_flight_segment(
    points: list[Coord],
    profile: FlightProfile = "great_circle_smooth",
) -> tuple[list[Coord], float, float, RouteStatus, bool]:
    if len(points) < 2:
        norm = [normalize_coord(p) for p in points]
        return norm, 0.0, 0.0, "great_circle", False

    if profile == "recorded":
        coords = [normalize_coord(p) for p in points]
        status: RouteStatus = "recorded"
    elif profile == "great_circle" or len(points) == 2:
        coords = []
        for i in range(len(points) - 1):
            arc = great_circle_points(points[i], points[i + 1], step_km=25.0)
            if coords:
                coords.extend(arc[1:])
            else:
                coords.extend(arc)
        status = "great_circle"
    else:
        coords = spherical_catmull_rom(points, step_km=25.0)
        status = "smooth_curve"

    dist_m = polyline_distance_m(coords)
    est_min = estimate_flight_minutes(dist_m)
    dateline = crosses_antimeridian(coords)
    return coords, round(dist_m, 1), est_min, status, dateline


def route_flight(
    stops: list[FlightRouteStopInput],
    profile: FlightProfile = "great_circle_smooth",
) -> FlightRouteResponse:
    segments: list[FlightSegmentResult] = []
    total_dist = 0.0
    total_min = 0.0
    any_dateline = False

    eff_profile: FlightProfile = (
        "great_circle" if profile == "recorded" else profile
    )

    for i in range(len(stops) - 1):
        a = stops[i]
        b = stops[i + 1]
        coords, dist_m, est_min, status, dateline = route_flight_segment(
            [(a.lat, a.lon), (b.lat, b.lon)],
            profile=eff_profile,
        )
        total_dist += dist_m
        total_min += est_min
        if dateline:
            any_dateline = True
        segments.append(
            FlightSegmentResult(
                id=f"fseg-{i}-{i + 1}",
                from_index=i,
                to_index=i + 1,
                from_name=a.name or a.iata or f"航点 {i + 1}",
                to_name=b.name or b.iata or f"航点 {i + 2}",
                from_iata=a.iata,
                to_iata=b.iata,
                coordinates=coords,
                distance_m=dist_m,
                estimated_minutes=est_min,
                profile=eff_profile,
                status=status,
                crosses_antimeridian=dateline,
            )
        )

    return FlightRouteResponse(
        profile=eff_profile,
        total_distance_m=round(total_dist, 1),
        total_estimated_minutes=round(total_min, 1),
        crosses_antimeridian=any_dateline,
        segments=segments,
    )


def _strip_ns(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag


def _parse_gpx_coords(content: str) -> list[Coord]:
    root = ET.fromstring(content)
    coords: list[Coord] = []
    for elem in root.iter():
        tag = _strip_ns(elem.tag)
        if tag in ("trkpt", "rtept"):
            lat_s = elem.attrib.get("lat")
            lon_s = elem.attrib.get("lon")
            if lat_s is None or lon_s is None:
                continue
            try:
                lat, lon = float(lat_s), float(lon_s)
            except ValueError:
                continue
            if math.isfinite(lat) and math.isfinite(lon) and -90.0 <= lat <= 90.0:
                coords.append((lat, normalize_lon(lon)))
    return coords


def _parse_kml_coords(content: str) -> list[Coord]:
    root = ET.fromstring(content)
    coords: list[Coord] = []

    # 1. Standard KML <LineString><coordinates>lon,lat[,alt] ...</coordinates>
    ls_coords: list[Coord] = []
    for elem in root.iter():
        tag = _strip_ns(elem.tag)
        if tag == "LineString":
            for child in elem.iter():
                if _strip_ns(child.tag) == "coordinates" and child.text:
                    for token in child.text.strip().split():
                        parts = token.split(",")
                        if len(parts) < 2:
                            continue
                        try:
                            lon, lat = float(parts[0]), float(parts[1])
                        except ValueError:
                            continue
                        if math.isfinite(lat) and math.isfinite(lon) and -90.0 <= lat <= 90.0:
                            ls_coords.append((lat, normalize_lon(lon)))

    # 2. FlightRadar24 <gx:Track><gx:coord>lon lat [alt]</gx:coord>
    gx_coords: list[Coord] = []
    for elem in root.iter():
        tag = _strip_ns(elem.tag)
        if tag == "coord" and elem.text:
            parts = elem.text.strip().split()
            if len(parts) >= 2:
                try:
                    lon, lat = float(parts[0]), float(parts[1])
                except ValueError:
                    continue
                if math.isfinite(lat) and math.isfinite(lon) and -90.0 <= lat <= 90.0:
                    gx_coords.append((lat, normalize_lon(lon)))

    if len(gx_coords) >= len(ls_coords) and len(gx_coords) >= 2:
        coords = gx_coords
    elif len(ls_coords) >= 2:
        coords = ls_coords
    else:
        # Fallback: any <coordinates> tag with >= 2 points
        for elem in root.iter():
            if _strip_ns(elem.tag) == "coordinates" and elem.text:
                pts: list[Coord] = []
                for token in elem.text.strip().split():
                    parts = token.split(",")
                    if len(parts) >= 2:
                        try:
                            lon, lat = float(parts[0]), float(parts[1])
                        except ValueError:
                            continue
                        if math.isfinite(lat) and math.isfinite(lon) and -90.0 <= lat <= 90.0:
                            pts.append((lat, normalize_lon(lon)))
                if len(pts) > len(coords):
                    coords = pts

    return coords


def _parse_csv_coords(content: str) -> list[Coord]:
    reader = csv.DictReader(io.StringIO(content.lstrip("\ufeff")))
    if not reader.fieldnames:
        return []
    fields_lower = {f.strip().lower(): f for f in reader.fieldnames if f}

    pos_col = fields_lower.get("position")
    lat_col = fields_lower.get("latitude") or fields_lower.get("lat")
    lon_col = fields_lower.get("longitude") or fields_lower.get("lon") or fields_lower.get("lng")

    coords: list[Coord] = []
    for row in reader:
        lat: Optional[float] = None
        lon: Optional[float] = None
        if pos_col and row.get(pos_col):
            raw_pos = row[pos_col].strip().strip('"')
            parts = raw_pos.split(",")
            if len(parts) >= 2:
                try:
                    lat, lon = float(parts[0].strip()), float(parts[1].strip())
                except ValueError:
                    continue
        elif lat_col and lon_col and row.get(lat_col) and row.get(lon_col):
            try:
                lat = float(row[lat_col].strip())
                lon = float(row[lon_col].strip())
            except ValueError:
                continue

        if (
            lat is not None
            and lon is not None
            and math.isfinite(lat)
            and math.isfinite(lon)
            and -90.0 <= lat <= 90.0
        ):
            coords.append((lat, normalize_lon(lon)))

    return coords


def _detect_format(filename: str, content: str) -> Literal["gpx", "kml", "csv"]:
    lower_name = filename.lower()
    if lower_name.endswith(".gpx"):
        return "gpx"
    if lower_name.endswith(".kml"):
        return "kml"
    if lower_name.endswith(".csv"):
        return "csv"
    head = content.lstrip("\ufeff \t\r\n")[:400].lower()
    if "<gpx" in head:
        return "gpx"
    if "<kml" in head or "<gx:track" in head:
        return "kml"
    return "csv"


def parse_flight_track_file(
    filename: str,
    content: str,
    airport_store: AirportStore,
) -> FlightTrackParseResponse:
    fmt = _detect_format(filename, content)
    if fmt == "gpx":
        raw_coords = _parse_gpx_coords(content)
    elif fmt == "kml":
        raw_coords = _parse_kml_coords(content)
    else:
        raw_coords = _parse_csv_coords(content)

    # Deduplicate < 5m jitter while preserving order
    cleaned: list[Coord] = []
    for p in raw_coords:
        if not cleaned or haversine_m(cleaned[-1][0], cleaned[-1][1], p[0], p[1]) >= 5.0:
            cleaned.append(p)

    if len(cleaned) < 2:
        raise ValueError(f"未能从 {filename} 中解析出至少 2 个有效坐标点（识别格式：{fmt.upper()}）。")

    max_gap_m = 0.0
    gaps_over_2km = 0
    for i in range(1, len(cleaned)):
        d = haversine_m(cleaned[i - 1][0], cleaned[i - 1][1], cleaned[i][0], cleaned[i][1])
        if d > max_gap_m:
            max_gap_m = d
        if d > 2000.0:
            gaps_over_2km += 1

    dist_m = polyline_distance_m(cleaned)
    est_min = estimate_flight_minutes(dist_m)
    dateline = crosses_antimeridian(cleaned)

    orig_ap = airport_store.find_nearest_airport(cleaned[0][0], cleaned[0][1], max_km=20.0)
    dest_ap = airport_store.find_nearest_airport(cleaned[-1][0], cleaned[-1][1], max_km=20.0)

    warnings: list[str] = []
    if gaps_over_2km > 0:
        warnings.append(
            f"原文件存在 {gaps_over_2km} 处 >2 km 断档（最大 {max_gap_m / 1000:.1f} km），导出时将自动做球面大圆插值补齐。"
        )
    if dateline:
        warnings.append("航迹跨越国际日期变更线（±180°），导出时将自动切片避免环绕地球。")

    return FlightTrackParseResponse(
        filename=filename,
        detected_format=fmt,
        coordinates=cleaned,
        distance_m=round(dist_m, 1),
        estimated_minutes=est_min,
        raw_point_count=len(raw_coords),
        cleaned_point_count=len(cleaned),
        max_gap_m=round(max_gap_m, 1),
        gaps_over_2km=gaps_over_2km,
        crosses_antimeridian=dateline,
        origin_airport=orig_ap,
        destination_airport=dest_ap,
        warning=" ".join(warnings) if warnings else None,
    )
