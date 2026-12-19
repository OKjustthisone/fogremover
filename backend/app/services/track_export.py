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
    ExportSegmentInput,
    ExportTrackInput,
    TransportType,
)

EARTH_RADIUS_M = 6371008.8
CST = dt.timezone(dt.timedelta(hours=8))

# KML ABGR color palette rotating across tracks in a multi-track export
KML_COLORS = (
    "ffeed322",  # cyan (#22d3ee)
    "ff99d334",  # emerald (#34d399)
    "ff24bffb",  # amber (#fbbf24)
    "ffb672f4",  # pink (#f472b6)
    "fffa8ba7",  # violet (#a78bfa)
    "ff3c92fb",  # orange (#fb923c)
)


@dataclass(frozen=True)
class TrackPoint:
    lat: float
    lon: float
    time_utc: dt.datetime


@dataclass(frozen=True)
class BuiltTrack:
    name: str
    points: list[TrackPoint]
    transport: TransportType = "train"


def _normalize_lon(lon: float) -> float:
    return ((((lon + 180.0) % 360.0) + 360.0) % 360.0) - 180.0


def _split_antimeridian_subsegments(points: list[TrackPoint]) -> list[list[TrackPoint]]:
    if len(points) < 2:
        return [points] if points else []

    subsegments: list[list[TrackPoint]] = [[points[0]]]
    for i in range(1, len(points)):
        prev = subsegments[-1][-1]
        curr = points[i]
        lon_diff = curr.lon - prev.lon

        if abs(lon_diff) > 180.0:
            # Binary search along spherical geodesic for exact ±180° crossing
            lo, hi = 0.0, 1.0
            for _ in range(22):
                mid = (lo + hi) * 0.5
                _, mid_lon = interpolate_geodesic((prev.lat, prev.lon), (curr.lat, curr.lon), mid)
                if (prev.lon >= 0.0 and mid_lon >= 0.0) or (prev.lon < 0.0 and mid_lon < 0.0):
                    lo = mid
                else:
                    hi = mid
            frac = (lo + hi) * 0.5
            cross_lat, _ = interpolate_geodesic((prev.lat, prev.lon), (curr.lat, curr.lon), frac)
            dt_s = max(0.0, (curr.time_utc - prev.time_utc).total_seconds())
            t_cross = prev.time_utc + dt.timedelta(seconds=dt_s * frac)
            if t_cross <= prev.time_utc:
                t_cross = prev.time_utc + dt.timedelta(milliseconds=1)

            exit_lon = 179.9999 if prev.lon >= 0.0 else -179.9999
            enter_lon = -exit_lon

            subsegments[-1].append(TrackPoint(lat=cross_lat, lon=exit_lon, time_utc=t_cross))
            t_enter = t_cross + dt.timedelta(milliseconds=1)
            if curr.time_utc < t_enter:
                curr = TrackPoint(lat=curr.lat, lon=curr.lon, time_utc=t_enter + dt.timedelta(milliseconds=1))
            subsegments.append([TrackPoint(lat=cross_lat, lon=enter_lon, time_utc=t_enter), curr])
        else:
            subsegments[-1].append(curr)

    return [seg for seg in subsegments if len(seg) >= 2]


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


def _parse_date(date_str: Optional[str], fallback: dt.date) -> dt.date:
    if not date_str:
        return fallback
    try:
        return dt.date.fromisoformat(date_str.strip()[:10])
    except Exception:
        return fallback


def _interpolate_one_track(
    name: str,
    segments: list[ExportSegmentInput],
    base_date: dt.date,
    max_gap_limit: float,
    default_speed_kmh: float,
    transport: TransportType = "train",
) -> tuple[BuiltTrack, int, bool]:
    speed_mps = max(1.0, (default_speed_kmh * 1000.0) / 3600.0)
    default_start_utc = dt.datetime(
        base_date.year, base_date.month, base_date.day, 8, 0, 0, tzinfo=CST
    ).astimezone(dt.timezone.utc)
    cursor_time: Optional[dt.datetime] = None

    raw_point_count = 0
    track_points: list[TrackPoint] = []
    all_wgs84_valid = True

    for seg in segments:
        raw_coords = seg.coordinates
        if len(raw_coords) < 2:
            continue
        raw_point_count += len(raw_coords)

        dense_coords: list[Coord] = [
            (float(raw_coords[0][0]), _normalize_lon(float(raw_coords[0][1])))
        ]
        cum_dist: list[float] = [0.0]

        for i in range(1, len(raw_coords)):
            p1 = (float(raw_coords[i - 1][0]), _normalize_lon(float(raw_coords[i - 1][1])))
            p2 = (float(raw_coords[i][0]), _normalize_lon(float(raw_coords[i][1])))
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
            frac = (
                (cum_dist[idx] / seg_total_dist)
                if seg_total_dist > 0
                else (idx / max(1, len(dense_coords) - 1))
            )
            t = seg_start + dt.timedelta(seconds=seg_duration_s * frac)

            if track_points:
                prev = track_points[-1]
                if haversine_m(prev.lat, prev.lon, lat, lon) < 0.05:
                    continue
                if t <= prev.time_utc:
                    t = prev.time_utc + dt.timedelta(milliseconds=1)

            track_points.append(TrackPoint(lat=lat, lon=lon, time_utc=t))

        if track_points:
            cursor_time = track_points[-1].time_utc

    return BuiltTrack(name=name, points=track_points, transport=transport), raw_point_count, all_wgs84_valid


def build_interpolated_tracks(req: ExportRequest) -> tuple[list[BuiltTrack], ExportPreviewResponse]:
    max_gap_limit = float(max(50, min(1800, req.max_gap_meters)))
    fallback_date = _parse_date(req.date, dt.date.today())

    track_inputs: list[ExportTrackInput]
    if req.tracks and len(req.tracks) > 0:
        track_inputs = req.tracks
    else:
        track_inputs = [
            ExportTrackInput(
                name=req.name,
                date=req.date,
                default_speed_kmh=req.default_speed_kmh,
                segments=req.segments,
            )
        ]

    built_tracks: list[BuiltTrack] = []
    total_raw_points = 0
    all_wgs84_valid = True

    for t_in in track_inputs:
        t_date = _parse_date(t_in.date, fallback_date)
        t_speed = t_in.default_speed_kmh if t_in.default_speed_kmh is not None else req.default_speed_kmh
        built, raw_cnt, valid = _interpolate_one_track(
            name=t_in.name.strip() or req.name,
            segments=t_in.segments,
            base_date=t_date,
            max_gap_limit=max_gap_limit,
            default_speed_kmh=t_speed,
            transport=t_in.transport,
        )
        total_raw_points += raw_cnt
        if not valid:
            all_wgs84_valid = False
        if len(built.points) >= 2:
            built_tracks.append(built)

    # Verify invariants independently inside each track (never bridge gaps between separate tracks!)
    total_dist_m = 0.0
    total_points = 0
    actual_max_gap_m = 0.0
    total_duration_s = 0.0
    monotonic = True
    all_continuous = len(built_tracks) > 0

    for bt in built_tracks:
        pts = bt.points
        total_points += len(pts)
        if len(pts) < 2:
            all_continuous = False
            continue
        subsegs = _split_antimeridian_subsegments(pts)
        if not subsegs:
            all_continuous = False
            continue
        total_duration_s += max(0.0, (pts[-1].time_utc - pts[0].time_utc).total_seconds())
        for sub in subsegs:
            for i in range(1, len(sub)):
                p_prev = sub[i - 1]
                p_curr = sub[i]
                d = haversine_m(p_prev.lat, p_prev.lon, p_curr.lat, p_curr.lon)
                total_dist_m += d
                if d > actual_max_gap_m:
                    actual_max_gap_m = d
                if p_curr.time_utc < p_prev.time_utc:
                    monotonic = False

    if req.format == "gpx":
        rendered = render_gpx_multi(req.name, built_tracks, req.include_timestamps)
    else:
        rendered = render_kml_multi(req.name, built_tracks)

    checks = ExportChecks(
        wgs84_valid=all_wgs84_valid and total_points >= 2,
        gap_under_2km=actual_max_gap_m < 2000.0,
        continuous_track=all_continuous,
        timestamps_monotonic=monotonic,
    )

    preview = ExportPreviewResponse(
        total_distance_km=round(total_dist_m / 1000.0, 2),
        raw_points=total_raw_points,
        interpolated_points=total_points,
        max_gap_meters=round(actual_max_gap_m, 1),
        estimated_bytes=len(rendered.encode("utf-8")),
        duration_minutes=round(total_duration_s / 60.0, 1),
        track_count=len(built_tracks),
        checks=checks,
    )
    return built_tracks, preview


def build_interpolated_track(req: ExportRequest) -> tuple[list[TrackPoint], ExportPreviewResponse]:
    tracks, preview = build_interpolated_tracks(req)
    points = tracks[0].points if tracks else []
    return points, preview


def _format_utc(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def render_gpx_multi(
    doc_name: str,
    tracks: list[BuiltTrack],
    include_timestamps: bool = True,
) -> str:
    safe_doc_name = escape(doc_name.strip() or "FogRemover Train Route")
    first_time = next((t.points[0].time_utc for t in tracks if t.points), None)
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="FogRemover" xmlns="http://www.topografix.com/GPX/1/1">',
        "  <metadata>",
        f"    <name>{safe_doc_name}</name>",
    ]
    if include_timestamps and first_time is not None:
        lines.append(f"    <time>{_format_utc(first_time)}</time>")
    lines.append("  </metadata>")

    for trk in tracks:
        safe_trk_name = escape(trk.name.strip() or safe_doc_name)
        subsegs = _split_antimeridian_subsegments(trk.points)
        if not subsegs:
            continue
        lines.extend([
            "  <trk>",
            f"    <name>{safe_trk_name}</name>",
            f"    <type>{trk.transport}</type>",
        ])
        for sub in subsegs:
            lines.append("    <trkseg>")
            for pt in sub:
                if include_timestamps:
                    lines.append(
                        f'      <trkpt lat="{pt.lat:.6f}" lon="{pt.lon:.6f}"><time>{_format_utc(pt.time_utc)}</time></trkpt>'
                    )
                else:
                    lines.append(f'      <trkpt lat="{pt.lat:.6f}" lon="{pt.lon:.6f}"/>')
            lines.append("    </trkseg>")
        lines.append("  </trk>")

    lines.extend(["</gpx>", ""])
    return "\n".join(lines)


def render_gpx(name: str, points: list[TrackPoint], include_timestamps: bool = True) -> str:
    return render_gpx_multi(name, [BuiltTrack(name=name, points=points)], include_timestamps)


def render_kml_multi(doc_name: str, tracks: list[BuiltTrack]) -> str:
    safe_doc_name = escape(doc_name.strip() or "FogRemover Train Route")
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<kml xmlns="http://www.opengis.net/kml/2.2">',
        "  <Document>",
        f"    <name>{safe_doc_name}</name>",
    ]
    for idx, color in enumerate(KML_COLORS):
        lines.extend([
            f'    <Style id="fogRoute{idx}">',
            "      <LineStyle>",
            f"        <color>{color}</color>",
            "        <width>4</width>",
            "      </LineStyle>",
            "    </Style>",
        ])

    for idx, trk in enumerate(tracks):
        safe_trk_name = escape(trk.name.strip() or safe_doc_name)
        style_id = f"fogRoute{idx % len(KML_COLORS)}"
        subsegs = _split_antimeridian_subsegments(trk.points)
        if not subsegs:
            continue
        lines.extend([
            "    <Placemark>",
            f"      <name>{safe_trk_name}</name>",
            f"      <styleUrl>#{style_id}</styleUrl>",
        ])
        if len(subsegs) == 1:
            coord_text = " ".join(f"{pt.lon:.6f},{pt.lat:.6f},0" for pt in subsegs[0])
            lines.extend([
                "      <LineString>",
                "        <tessellate>1</tessellate>",
                f"        <coordinates>{coord_text}</coordinates>",
                "      </LineString>",
            ])
        else:
            lines.append("      <MultiGeometry>")
            for sub in subsegs:
                coord_text = " ".join(f"{pt.lon:.6f},{pt.lat:.6f},0" for pt in sub)
                lines.extend([
                    "        <LineString>",
                    "          <tessellate>1</tessellate>",
                    f"          <coordinates>{coord_text}</coordinates>",
                    "        </LineString>",
                ])
            lines.append("      </MultiGeometry>")
        lines.append("    </Placemark>")

    lines.extend([
        "  </Document>",
        "</kml>",
        "",
    ])
    return "\n".join(lines)


def render_kml(name: str, points: list[TrackPoint]) -> str:
    return render_kml_multi(name, [BuiltTrack(name=name, points=points)])


def build_content_disposition(utf8_name: str, ext: str) -> str:
    ext = ext.lstrip(".")
    ascii_fallback = f"fogremover_track.{ext}"
    clean_name = "".join(ch for ch in utf8_name.strip() if ch not in '\\/:*?"<>|\r\n') or "fogremover_track"
    if not clean_name.lower().endswith(f".{ext.lower()}"):
        clean_name = f"{clean_name}.{ext}"
    encoded = quote(clean_name, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded}'
