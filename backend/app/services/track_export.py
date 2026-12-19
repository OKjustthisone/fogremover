from __future__ import annotations

from dataclasses import dataclass
import datetime as dt
import math
from typing import Optional
from urllib.parse import quote
from xml.sax.saxutils import escape

from app.models import (
    Coord,
    ExportChecks,
    ExportPreviewResponse,
    ExportRequest,
)

EARTH_RADIUS_M = 6371008.8
CST = dt.timezone(dt.timedelta(hours=8))


@dataclass(frozen=True)
class TrackPoint:
    lat: float
    lon: float
    time_utc: dt.datetime


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def polyline_distance_m(coords: list[Coord]) -> float:
    total = 0.0
    for i in range(1, len(coords)):
        total += haversine_m(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1])
    return total


def interpolate_geodesic(p1: Coord, p2: Coord, fraction: float) -> Coord:
    if fraction <= 0.0:
        return (float(p1[0]), float(p1[1]))
    if fraction >= 1.0:
        return (float(p2[0]), float(p2[1]))

    lat1, lon1 = math.radians(p1[0]), math.radians(p1[1])
    lat2, lon2 = math.radians(p2[0]), math.radians(p2[1])

    x1 = math.cos(lat1) * math.cos(lon1)
    y1 = math.cos(lat1) * math.sin(lon1)
    z1 = math.sin(lat1)

    x2 = math.cos(lat2) * math.cos(lon2)
    y2 = math.cos(lat2) * math.sin(lon2)
    z2 = math.sin(lat2)

    dot = max(-1.0, min(1.0, x1 * x2 + y1 * y2 + z1 * z2))
    omega = math.acos(dot)
    if omega < 1e-9:
        # Very short arc: linear interpolation avoids division by ~0
        return (
            p1[0] + (p2[0] - p1[0]) * fraction,
            p1[1] + (p2[1] - p1[1]) * fraction,
        )

    sin_omega = math.sin(omega)
    a = math.sin((1.0 - fraction) * omega) / sin_omega
    b = math.sin(fraction * omega) / sin_omega

    x = a * x1 + b * x2
    y = a * y1 + b * y2
    z = a * z1 + b * z2

    lat = math.atan2(z, math.sqrt(x * x + y * y))
    lon = math.atan2(y, x)
    return (math.degrees(lat), math.degrees(lon))


def _parse_cst_datetime(base_date: dt.date, hhmm: Optional[str], day_offset: int) -> Optional[dt.datetime]:
    if not hhmm:
        return None
    s = hhmm.strip()
    if s in ("", "----", "--:--", "-"):
        return None
    parts = s.split(":")
    if len(parts) != 2:
        return None
    try:
        hour = int(parts[0])
        minute = int(parts[1])
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            return None
    except ValueError:
        return None
    target_date = base_date + dt.timedelta(days=day_offset)
    return dt.datetime(
        target_date.year,
        target_date.month,
        target_date.day,
        hour,
        minute,
        0,
        tzinfo=CST,
    ).astimezone(dt.timezone.utc)


def _is_valid_wgs84(lat: float, lon: float) -> bool:
    return math.isfinite(lat) and math.isfinite(lon) and -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0


def build_interpolated_track(req: ExportRequest) -> tuple[list[TrackPoint], ExportPreviewResponse]:
    max_gap_limit = float(max(50, min(1800, req.max_gap_meters)))
    try:
        base_date = dt.date.fromisoformat(req.date.strip()[:10])
    except Exception:
        base_date = dt.date.today()

    speed_mps = max(1.0, (req.default_speed_kmh * 1000.0) / 3600.0)

    default_start_utc = dt.datetime(
        base_date.year, base_date.month, base_date.day, 8, 0, 0, tzinfo=CST
    ).astimezone(dt.timezone.utc)
    cursor_time: Optional[dt.datetime] = None

    raw_point_count = 0
    track_points: list[TrackPoint] = []
    all_wgs84_valid = True

    for seg in req.segments:
        raw_coords = seg.coordinates
        if len(raw_coords) < 2:
            continue
        raw_point_count += len(raw_coords)

        # Interpolate segment points so no consecutive edge exceeds max_gap_limit
        dense_coords: list[Coord] = [(float(raw_coords[0][0]), float(raw_coords[0][1]))]
        cum_dist: list[float] = [0.0]

        for i in range(1, len(raw_coords)):
            p1 = (float(raw_coords[i - 1][0]), float(raw_coords[i - 1][1]))
            p2 = (float(raw_coords[i][0]), float(raw_coords[i][1]))
            d = haversine_m(p1[0], p1[1], p2[0], p2[1])
            if d > max_gap_limit:
                steps = math.ceil(d / max_gap_limit)
                for s in range(1, steps):
                    mid = interpolate_geodesic(p1, p2, s / steps)
                    step_d = haversine_m(dense_coords[-1][0], dense_coords[-1][1], mid[0], mid[1])
                    dense_coords.append(mid)
                    cum_dist.append(cum_dist[-1] + step_d)
            step_d = haversine_m(dense_coords[-1][0], dense_coords[-1][1], p2[0], p2[1])
            dense_coords.append(p2)
            cum_dist.append(cum_dist[-1] + step_d)

        seg_total_dist = cum_dist[-1]

        # Determine start and end timestamps (UTC)
        sched_start = _parse_cst_datetime(base_date, seg.start_time, seg.start_day_offset)
        sched_end = _parse_cst_datetime(base_date, seg.arrive_time, seg.arrive_day_offset)

        if sched_start is not None:
            if cursor_time is not None and sched_start < cursor_time:
                while sched_start < cursor_time:
                    sched_start += dt.timedelta(days=1)
            seg_start = sched_start
        elif cursor_time is not None:
            seg_start = cursor_time + dt.timedelta(seconds=1)
        else:
            seg_start = default_start_utc

        if sched_end is not None:
            while sched_end <= seg_start and (seg_start - sched_end) < dt.timedelta(hours=24):
                sched_end += dt.timedelta(days=1)
        if sched_end is not None and sched_end > seg_start:
            seg_duration_s = (sched_end - seg_start).total_seconds()
        else:
            seg_duration_s = max(float(len(dense_coords) - 1), seg_total_dist / speed_mps)

        for idx, (lat, lon) in enumerate(dense_coords):
            if not _is_valid_wgs84(lat, lon):
                all_wgs84_valid = False
            frac = (cum_dist[idx] / seg_total_dist) if seg_total_dist > 0 else (idx / max(1, len(dense_coords) - 1))
            t = seg_start + dt.timedelta(seconds=seg_duration_s * frac)

            # Deduplicate exact consecutive duplicate coordinates (e.g. segment boundaries)
            if track_points:
                prev = track_points[-1]
                if haversine_m(prev.lat, prev.lon, lat, lon) < 0.05:
                    continue
                if t <= prev.time_utc:
                    t = prev.time_utc + dt.timedelta(milliseconds=1)

            track_points.append(TrackPoint(lat=lat, lon=lon, time_utc=t))

        if track_points:
            cursor_time = track_points[-1].time_utc

    # Verify actual output invariants
    total_dist_m = 0.0
    actual_max_gap_m = 0.0
    monotonic = True
    for i in range(1, len(track_points)):
        p_prev = track_points[i - 1]
        p_curr = track_points[i]
        d = haversine_m(p_prev.lat, p_prev.lon, p_curr.lat, p_curr.lon)
        total_dist_m += d
        if d > actual_max_gap_m:
            actual_max_gap_m = d
        if p_curr.time_utc < p_prev.time_utc:
            monotonic = False

    duration_minutes = 0.0
    if len(track_points) >= 2:
        duration_minutes = (track_points[-1].time_utc - track_points[0].time_utc).total_seconds() / 60.0

    # Render once to get accurate estimated_bytes
    if req.format == "gpx":
        rendered = render_gpx(req.name, track_points, req.include_timestamps)
    else:
        rendered = render_kml(req.name, track_points)

    checks = ExportChecks(
        wgs84_valid=all_wgs84_valid and len(track_points) >= 2,
        gap_under_2km=actual_max_gap_m < 2000.0,
        continuous_track=len(track_points) >= 2,
        timestamps_monotonic=monotonic,
    )

    preview = ExportPreviewResponse(
        total_distance_km=round(total_dist_m / 1000.0, 2),
        raw_points=raw_point_count,
        interpolated_points=len(track_points),
        max_gap_meters=round(actual_max_gap_m, 1),
        estimated_bytes=len(rendered.encode("utf-8")),
        duration_minutes=round(duration_minutes, 1),
        checks=checks,
    )
    return track_points, preview


def _format_utc(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def render_gpx(name: str, points: list[TrackPoint], include_timestamps: bool = True) -> str:
    safe_name = escape(name.strip() or "FogRemover Train Route")
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="FogRemover" xmlns="http://www.topografix.com/GPX/1/1">',
        "  <metadata>",
        f"    <name>{safe_name}</name>",
    ]
    if include_timestamps and points:
        lines.append(f"    <time>{_format_utc(points[0].time_utc)}</time>")
    lines.extend([
        "  </metadata>",
        "  <trk>",
        f"    <name>{safe_name}</name>",
        "    <type>train</type>",
        "    <trkseg>",
    ])
    for pt in points:
        if include_timestamps:
            lines.append(
                f'      <trkpt lat="{pt.lat:.6f}" lon="{pt.lon:.6f}"><time>{_format_utc(pt.time_utc)}</time></trkpt>'
            )
        else:
            lines.append(f'      <trkpt lat="{pt.lat:.6f}" lon="{pt.lon:.6f}"/>')
    lines.extend([
        "    </trkseg>",
        "  </trk>",
        "</gpx>",
        "",
    ])
    return "\n".join(lines)


def render_kml(name: str, points: list[TrackPoint]) -> str:
    safe_name = escape(name.strip() or "FogRemover Train Route")
    # KML uses lon,lat,alt ordering
    coord_text = " ".join(f"{pt.lon:.6f},{pt.lat:.6f},0" for pt in points)
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<kml xmlns="http://www.opengis.net/kml/2.2">',
        "  <Document>",
        f"    <name>{safe_name}</name>",
        "    <Style id=\"fogRoute\">",
        "      <LineStyle>",
        "        <color>ffeed322</color>",
        "        <width>4</width>",
        "      </LineStyle>",
        "    </Style>",
        "    <Placemark>",
        f"      <name>{safe_name}</name>",
        "      <styleUrl>#fogRoute</styleUrl>",
        "      <LineString>",
        "        <tessellate>1</tessellate>",
        f"        <coordinates>{coord_text}</coordinates>",
        "      </LineString>",
        "    </Placemark>",
        "  </Document>",
        "</kml>",
        "",
    ]
    return "\n".join(lines)


def build_content_disposition(utf8_name: str, ext: str) -> str:
    ext = ext.lstrip(".")
    ascii_fallback = f"fogremover_track.{ext}"
    clean_name = "".join(ch for ch in utf8_name.strip() if ch not in '\\/:*?"<>|\r\n') or "fogremover_track"
    if not clean_name.lower().endswith(f".{ext.lower()}"):
        clean_name = f"{clean_name}.{ext}"
    encoded = quote(clean_name, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded}'
