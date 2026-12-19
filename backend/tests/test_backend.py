from __future__ import annotations

import asyncio
import datetime as dt
import sys
from pathlib import Path
import unittest
from unittest.mock import AsyncMock
from urllib.parse import unquote
import xml.etree.ElementTree as ET

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient

from app.main import app
from app.models import (
    ExportRequest,
    ExportSegmentInput,
    ExportTrackInput,
    FlightRouteStopInput,
    TrainRouteStopInput,
)
from app.services.airports import AirportStore
from app.services.flight_lookup import FlightLookupService
from app.services.flight_router import (
    crosses_antimeridian,
    great_circle_points,
    parse_flight_track_file,
    route_flight,
    spherical_catmull_rom,
)
from app.services.rail_router import (
    RailRouterService,
    count_station_join_reversals,
    detect_hairpins,
    detect_segment_reversals,
    offset_coord,
    project_onto_polyline,
)
from app.services.stations import StationStore
from app.services.track_export import (
    build_content_disposition,
    build_interpolated_track,
    haversine_m,
    render_gpx,
    render_kml,
)
from app.services.train_12306 import Train12306Service, suggest_profile


class StationStoreTests(unittest.TestCase):
    def test_loads_bundled_stations_and_telecodes(self):
        store = StationStore()
        asyncio.run(store.initialize())
        try:
            self.assertGreater(len(store.coords), 5000)
            self.assertGreater(len(store.name_to_telecode), 3000)

            for name in ("北京南", "上海虹桥", "拉萨", "香港西九龙"):
                lat, lon, source = asyncio.run(store.resolve_coord(name))
                self.assertIsNotNone(lat, f"Missing lat for {name}")
                self.assertIsNotNone(lon, f"Missing lon for {name}")
                self.assertEqual(source, "cn_stations")

            self.assertEqual(store.get_telecode("北京南"), "VNP")
            self.assertEqual(store.get_telecode("上海虹桥"), "AOH")
            self.assertEqual(store.get_telecode("拉萨"), "LSO")
        finally:
            asyncio.run(store.close())


class TrackExportTests(unittest.TestCase):
    def test_interpolation_respects_max_gap_and_valid_xml(self):
        req = ExportRequest(
            name="G1 北京南-上海虹桥",
            format="gpx",
            date="2026-12-19",
            max_gap_meters=300,
            include_timestamps=True,
            segments=[
                # Sparse long segment (~150 km)
                ExportSegmentInput(
                    name="北京南-沧州西",
                    coordinates=[(39.863483, 116.372399), (38.306279, 116.761963)],
                    start_time="23:30",
                    start_day_offset=0,
                    arrive_time="00:25",
                    arrive_day_offset=1,
                ),
                # Overnight rollover segment continuing from 00:30
                ExportSegmentInput(
                    name="沧州西-德州东",
                    coordinates=[(38.306279, 116.761963), (37.408934, 116.455821)],
                    start_time="00:30",
                    start_day_offset=1,
                    arrive_time="01:05",
                    arrive_day_offset=1,
                ),
            ],
        )

        pts, preview = build_interpolated_track(req)
        self.assertGreater(len(pts), 800)
        self.assertTrue(preview.checks.wgs84_valid)
        self.assertTrue(preview.checks.gap_under_2km)
        self.assertTrue(preview.checks.continuous_track)
        self.assertTrue(preview.checks.timestamps_monotonic)
        self.assertLessEqual(preview.max_gap_meters, 300.5)

        for i in range(1, len(pts)):
            d = haversine_m(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon)
            self.assertLessEqual(d, 300.5, f"Gap {d}m exceeded max at index {i}")
            self.assertGreaterEqual(pts[i].time_utc, pts[i - 1].time_utc)

        gpx_xml = render_gpx(req.name, pts, include_timestamps=True)
        root_gpx = ET.fromstring(gpx_xml)
        self.assertTrue(root_gpx.tag.endswith("gpx"))
        trkpts = root_gpx.findall(".//{http://www.topografix.com/GPX/1/1}trkpt")
        self.assertEqual(len(trkpts), len(pts))

        kml_xml = render_kml(req.name, pts)
        root_kml = ET.fromstring(kml_xml)
        self.assertTrue(root_kml.tag.endswith("kml"))
        coords_el = root_kml.find(".//{http://www.opengis.net/kml/2.2}coordinates")
        self.assertIsNotNone(coords_el)
        self.assertTrue((coords_el.text or "").startswith(f"{pts[0].lon:.6f},{pts[0].lat:.6f},0"))

    def test_content_disposition_utf8_rfc5987(self):
        header = build_content_disposition("G1 北京南-上海虹桥 2026-12-19", "gpx")
        self.assertIn('filename="fogremover_track.gpx"', header)
        self.assertIn("filename*=UTF-8''", header)
        encoded = header.split("filename*=UTF-8''", 1)[1]
        self.assertEqual(unquote(encoded), "G1 北京南-上海虹桥 2026-12-19.gpx")

    def test_multi_track_gpx_and_kml_export(self):
        payload = {
            "name": "铁路总图_2趟_2026-12-19",
            "format": "gpx",
            "date": "2026-12-19",
            "max_gap_meters": 300,
            "include_timestamps": True,
            "tracks": [
                {
                    "name": "G1 北京南-沧州西",
                    "date": "2026-12-19",
                    "segments": [
                        {
                            "name": "北京南-沧州西",
                            "coordinates": [[39.863483, 116.372399], [38.306279, 116.761963]],
                            "start_time": "06:30",
                            "start_day_offset": 0,
                            "arrive_time": "07:18",
                            "arrive_day_offset": 0,
                        }
                    ],
                },
                {
                    "name": "G1317 芜湖-苏州南",
                    "date": "2024-05-01",
                    "segments": [
                        {
                            "name": "芜湖-苏州南",
                            "coordinates": [[31.349784, 118.386002], [31.065556, 120.794940]],
                            "start_time": "18:08",
                            "start_day_offset": 0,
                            "arrive_time": "19:27",
                            "arrive_day_offset": 0,
                        }
                    ],
                },
            ],
        }

        with TestClient(app) as client:
            rp = client.post("/api/export/preview", json=payload)
            self.assertEqual(rp.status_code, 200)
            prev = rp.json()
            self.assertEqual(prev["track_count"], 2)
            self.assertLessEqual(prev["max_gap_meters"], 300.5)
            self.assertTrue(prev["checks"]["gap_under_2km"])
            self.assertTrue(prev["checks"]["continuous_track"])
            self.assertTrue(prev["checks"]["timestamps_monotonic"])

            rg = client.post("/api/export", json=payload)
            self.assertEqual(rg.status_code, 200)
            self.assertEqual(rg.headers.get("X-FogRemover-Tracks"), "2")
            groot = ET.fromstring(rg.content)
            trks = groot.findall("{http://www.topografix.com/GPX/1/1}trk")
            self.assertEqual(len(trks), 2)
            for trk in trks:
                pts = trk.findall(".//{http://www.topografix.com/GPX/1/1}trkpt")
                self.assertGreater(len(pts), 100)
                for i in range(1, len(pts)):
                    d = haversine_m(
                        float(pts[i - 1].attrib["lat"]),
                        float(pts[i - 1].attrib["lon"]),
                        float(pts[i].attrib["lat"]),
                        float(pts[i].attrib["lon"]),
                    )
                    self.assertLessEqual(d, 300.5)

            rk = client.post("/api/export", json={**payload, "format": "kml"})
            self.assertEqual(rk.status_code, 200)
            self.assertEqual(rk.headers.get("X-FogRemover-Tracks"), "2")
            kroot = ET.fromstring(rk.content)
            placemarks = kroot.findall(".//{http://www.opengis.net/kml/2.2}Placemark")
            self.assertEqual(len(placemarks), 2)


class ApiTests(unittest.TestCase):
    def test_api_health_stations_and_export(self):
        with TestClient(app) as client:
            r = client.get("/api/health")
            self.assertEqual(r.status_code, 200)
            body = r.json()
            self.assertEqual(body["status"], "ok")
            self.assertGreater(body["stations_loaded"], 5000)

            rs = client.get("/api/stations/search", params={"q": "北京南"})
            self.assertEqual(rs.status_code, 200)
            items = rs.json()
            self.assertTrue(any(x["name"] == "北京南" for x in items))

            payload = {
                "name": "测试 G1 北京南-沧州西",
                "format": "gpx",
                "date": "2026-12-19",
                "max_gap_meters": 500,
                "include_timestamps": True,
                "segments": [
                    {
                        "name": "北京南-沧州西",
                        "coordinates": [[39.863483, 116.372399], [38.306279, 116.761963]],
                        "start_time": "06:30",
                        "start_day_offset": 0,
                        "arrive_time": "07:18",
                        "arrive_day_offset": 0,
                    }
                ],
            }

            rp = client.post("/api/export/preview", json=payload)
            self.assertEqual(rp.status_code, 200)
            prev = rp.json()
            self.assertTrue(prev["checks"]["gap_under_2km"])
            self.assertGreater(prev["interpolated_points"], 300)

            re_gpx = client.post("/api/export", json=payload)
            self.assertEqual(re_gpx.status_code, 200)
            self.assertIn("filename*=UTF-8''", re_gpx.headers["content-disposition"])
            ET.fromstring(re_gpx.content)

            payload_kml = {**payload, "format": "kml"}
            re_kml = client.post("/api/export", json=payload_kml)
            self.assertEqual(re_kml.status_code, 200)
            self.assertIn("fogremover_track.kml", re_kml.headers["content-disposition"])
            ET.fromstring(re_kml.content)


class TrainAndRouterTests(unittest.TestCase):
    def test_suggest_profile_defaults_to_standard_gauge_for_hsr(self):
        self.assertEqual(suggest_profile("G1317"), "all_tracks_1435")
        self.assertEqual(suggest_profile("C2001"), "all_tracks_1435")
        self.assertEqual(suggest_profile("D311"), "all_tracks_1435")
        self.assertEqual(suggest_profile("Z21"), "non_tgv")
        self.assertEqual(suggest_profile("K105"), "non_tgv")

    def test_rail_router_detour_guardrail_switches_from_tgv_all(self):
        router = RailRouterService()
        wuhu = (31.349784, 118.386002)
        suzhou_south = (31.065556, 120.794940)

        async def fake_orr(points, profile):
            if profile == "tgv_all":
                return [wuhu, (31.800299, 117.284875), suzhou_south], 544_500.0
            if profile == "all_tracks_1435":
                return [wuhu, (30.950, 118.769), (30.865, 120.018), suzhou_south], 290_200.0
            if profile == "all_tracks":
                return [wuhu, (30.950, 118.769), (30.865, 120.018), suzhou_south], 290_200.0
            raise ValueError(f"unexpected profile {profile}")

        router._call_orr = AsyncMock(side_effect=fake_orr)  # type: ignore[method-assign]
        res = asyncio.run(
            router.route_segment([wuhu, suzhou_south], profile="tgv_all", duration_minutes=79.0)
        )
        self.assertEqual(res.status, "rail_snapped")
        self.assertEqual(res.actual_profile, "all_tracks_1435")
        self.assertAlmostEqual(res.distance_m, 290_200.0, places=1)
        self.assertIsNotNone(res.warning)
        self.assertIn("自动优化", res.warning or "")

    def test_historical_date_falls_back_to_active_timetable(self):
        service = Train12306Service(StationStore())
        today = dt.date.today()

        async def fake_query(keyword, d):
            if d == today:
                return [
                    {
                        "date": today.strftime("%Y%m%d"),
                        "from_station": "郑州东",
                        "station_train_code": "G1317",
                        "to_station": "上海南",
                        "total_num": "8",
                        "train_no": "38000G131702",
                    }
                ]
            return []

        service._query_search_api = AsyncMock(side_effect=fake_query)  # type: ignore[method-assign]
        resp = asyncio.run(service.search_trains("G1317", date_str="2024-05-01"))
        self.assertEqual(resp.requested_date, "2024-05-01")
        self.assertEqual(resp.matched_date, today.isoformat())
        self.assertTrue(resp.used_current_timetable_fallback)
        self.assertEqual(len(resp.candidates), 1)
        self.assertIn("2024-05-01", resp.notice or "")
        self.assertEqual(resp.suggested_profile, "all_tracks_1435")

    def test_project_onto_polyline_exact_chord(self):
        # 2 km east-west chord; target sits 150 m north of its midpoint
        a = (31.8000, 117.2000)
        b = (31.8000, 117.2212)  # ~2000 m east at 31.8N
        target = offset_coord((31.8000, 117.2106), 150.0, 0.0)
        proj, dist_m = project_onto_polyline(target, [a, b])
        self.assertLess(abs(proj[0] - 31.8000), 1e-5)
        self.assertLess(haversine_m(proj[0], proj[1], 31.8000, 117.2106), 1.0)
        self.assertLess(abs(dist_m - 150.0), 1.0)

    def test_detect_hairpins_ignores_gentle_curves_and_micro_duplicates(self):
        # Gentle eastbound curve: no hairpins
        gentle = [(31.8000, 117.2000), (31.8010, 117.2050), (31.8012, 117.2100)]
        self.assertEqual(detect_hairpins(gentle), [])

        # Sharp 180-degree reversal: 1 hairpin detected
        reversal = [(31.8000, 117.2000), (31.8000, 117.2050), (31.8000, 117.2000)]
        self.assertEqual(len(detect_hairpins(reversal)), 1)

        # Micro-jitter (< 3m) collapsed cleanly: no fake hairpin
        jitter = [(31.8000, 117.2000), (31.800005, 117.200005), (31.8000, 117.2000)]
        self.assertEqual(detect_hairpins(jitter), [])

    def test_route_train_through_projection_and_locked_stop(self):
        router = RailRouterService()
        s_prev = TrainRouteStopInput(station_no="01", station_name="阜阳西", lat=32.885, lon=115.748)
        s_mid_raw = (31.8003, 117.2849)  # north yard (200m off south through track)
        s_mid = TrainRouteStopInput(station_no="02", station_name="合肥南", lat=s_mid_raw[0], lon=s_mid_raw[1])
        s_next = TrainRouteStopInput(station_no="03", station_name="芜湖", lat=31.350, lon=118.386)
        south_track = (31.7985, 117.2849)

        async def fake_orr(points, profile):
            # Direct prev -> next passes east-west right through south_track
            if len(points) == 2 and abs(points[0][0] - 32.885) < 1e-3 and abs(points[1][0] - 31.350) < 1e-3:
                return [points[0], (31.7985, 117.2700), south_track, (31.7985, 117.3000), points[1]], 368_000.0
            # Routing to north yard produces a hairpin; routing to south_track is clean
            if any(abs(p[0] - s_mid_raw[0]) < 1e-4 for p in points):
                return [points[0], (31.790, 117.130), points[1]], 253_000.0
            return [points[0], points[1]], 150_000.0

        router._call_orr = AsyncMock(side_effect=fake_orr)  # type: ignore[method-assign]
        # Unlocked intermediate stop using prev_stop/next_stop context: snapped onto south_track!
        res = asyncio.run(
            router.route_train([s_mid, s_next], profile="all_tracks_1435", prev_stop=s_prev)
        )
        self.assertEqual(res.optimized_stop_count, 1)
        self.assertEqual(len(res.snapped_stops), 2)
        self.assertIsNotNone(res.snapped_stops[0])
        self.assertLess(haversine_m(res.snapped_stops[0][0], res.snapped_stops[0][1], south_track[0], south_track[1]), 5.0)

        # Locked stop must NOT be moved
        s_mid_locked = TrainRouteStopInput(
            station_no="02", station_name="合肥南", lat=s_mid_raw[0], lon=s_mid_raw[1], locked=True
        )
        router_locked = RailRouterService()
        router_locked._call_orr = AsyncMock(side_effect=fake_orr)  # type: ignore[method-assign]
        res_locked = asyncio.run(
            router_locked.route_train([s_mid_locked, s_next], profile="all_tracks_1435", prev_stop=s_prev)
        )
        self.assertEqual(res_locked.optimized_stop_count, 0)
        self.assertEqual(res_locked.snapped_stops[0], s_mid_raw)

    def test_route_train_endpoint_yard_probing_eliminates_hairpin(self):
        router = RailRouterService()
        a = TrainRouteStopInput(station_no="01", station_name="苏州北", lat=31.4237, lon=120.6389)
        b_raw = (31.1960, 121.3162)
        b = TrainRouteStopInput(station_no="02", station_name="上海虹桥", lat=b_raw[0], lon=b_raw[1])

        async def fake_orr(points, profile):
            dst = points[-1]
            # Original b_raw causes a 180-deg hairpin near the terminus
            if haversine_m(dst[0], dst[1], b_raw[0], b_raw[1]) < 10.0:
                return [points[0], (31.1878, 121.3173), dst, (31.1878, 121.3173), dst], 76_800.0
            # Shifted -100m south yard returns clean straight path
            if dst[0] < b_raw[0] - 0.0007:
                return [points[0], dst], 74_900.0
            return [points[0], (31.1878, 121.3173), dst, (31.1878, 121.3173), dst], 76_900.0

        router._call_orr = AsyncMock(side_effect=fake_orr)  # type: ignore[method-assign]
        res = asyncio.run(router.route_train([a, b], profile="all_tracks_1435"))
        self.assertEqual(res.optimized_stop_count, 1)
        self.assertEqual(len(detect_hairpins(res.segments[0].coordinates)), 0)
        self.assertAlmostEqual(res.segments[0].distance_m, 74_900.0, places=1)
        self.assertEqual(res.remaining_reversal_count, 0)

    def test_detect_segment_reversals_catches_smooth_curved_uturn(self):
        # Smooth multi-vertex 180-deg curved U-turn spanning ~500m (each vertex only turns ~30 deg!)
        curve = []
        base_lat, base_lon = 31.8000, 117.2000
        # Go east 500m
        for k in range(6):
            curve.append(offset_coord((base_lat, base_lon), 0.0, k * 100.0))
        # Semicircle radius 120m curving north then back west (6 steps, 30 deg each!)
        import math
        for k in range(1, 7):
            ang = -math.pi / 2 + k * (math.pi / 6)
            curve.append(offset_coord((base_lat, base_lon), 120.0 + 120.0 * math.sin(ang), 500.0 + 120.0 * math.cos(ang)))
        # Go west 500m
        for k in range(1, 6):
            curve.append(offset_coord((base_lat, base_lon), 240.0, 500.0 - k * 100.0))

        # Micro detector misses smooth 30-deg steps; multi-scale detector catches it!
        self.assertEqual(detect_hairpins(curve), [])
        revs = detect_segment_reversals(curve)
        self.assertGreaterEqual(len(revs), 1)

    def test_count_station_join_reversals_catches_stem_overlap(self):
        s0 = (30.8000, 120.0000)
        s_mid = (30.2935, 120.2082)
        s_stem = offset_coord(s_mid, 300.0, -200.0)
        seg_in = [s0, s_stem, offset_coord(s_mid, 120.0, -80.0), s_mid]
        seg_out = [s_mid, offset_coord(s_mid, 120.0, -80.0), s_stem, (29.7300, 120.1800)]
        self.assertGreaterEqual(count_station_join_reversals(seg_in, seg_out), 2)

    def test_post_routing_perp_sweep_fixes_bypassed_station_join_reversal(self):
        router = RailRouterService()
        a = TrainRouteStopInput(station_no="01", station_name="湖州", lat=30.8651, lon=120.0176)
        mid_raw = (30.2935, 120.2082)
        mid = TrainRouteStopInput(station_no="02", station_name="杭州东", lat=mid_raw[0], lon=mid_raw[1])
        b = TrainRouteStopInput(station_no="03", station_name="诸暨", lat=29.7297, lon=120.1805)

        async def fake_orr(points, profile):
            p0, p1 = points[0], points[-1]
            # Direct A -> B bypasses mid (> 5 km away), so Phase 1 skips it!
            if haversine_m(p0[0], p0[1], a.lat, a.lon) < 50 and haversine_m(p1[0], p1[1], b.lat, b.lon) < 50:
                return [p0, (30.2935, 120.0500), p1], 140_000.0
            # Local 5km anchor bypass also stays far (> 1200m)
            if haversine_m(p0[0], p0[1], p1[0], p1[1]) < 15_000:
                return [p0, offset_coord(mid_raw, 1800.0, 0.0), p1], 10_000.0

            # Endpoint tested at mid
            is_left = haversine_m(p0[0], p0[1], a.lat, a.lon) < 50
            cand = p1 if is_left else p0
            # East/south shift >= 100m from mid_raw yields clean through-track!
            d_from_raw = haversine_m(cand[0], cand[1], mid_raw[0], mid_raw[1])
            east_m = (cand[1] - mid_raw[1]) * 111319.49 * 0.863
            if d_from_raw >= 100.0 and east_m > 60.0:
                return [p0, p1], 71_500.0
            # Original mid_raw causes a mirror-image throat reversal (approaches & departs via NW stem)
            stem = offset_coord(mid_raw, 300.0, -200.0)
            if is_left:
                return [p0, stem, cand], 69_000.0
            return [cand, stem, p1], 86_000.0

        router._call_orr = AsyncMock(side_effect=fake_orr)  # type: ignore[method-assign]
        res = asyncio.run(router.route_train([a, mid, b], profile="all_tracks_1435"))
        self.assertEqual(res.remaining_reversal_count, 0)
        self.assertEqual(res.optimized_stop_count, 1)
        self.assertLess(res.total_distance_m, 145_000.0)


class AviationTests(unittest.TestCase):
    def test_airport_store_and_airline_parsing(self):
        store = AirportStore()
        asyncio.run(store.initialize())
        self.assertGreater(len(store.airports), 8000)
        self.assertGreater(len(store.airlines), 500)

        for q, expected_iata in [
            ("北京大兴", "PKX"),
            ("PKX", "PKX"),
            ("TFU", "TFU"),
            ("东京", "NRT"),
            ("伦敦", "LHR"),
            ("纽约", "JFK"),
        ]:
            hits = store.search_airports(q, limit=10)
            self.assertTrue(
                any(ap.iata == expected_iata for ap in hits),
                f"Expected {expected_iata} in search results for {q!r}, got {[h.iata for h in hits[:5]]}",
            )

        p_9c = store.parse_flight_code("9c 8815")
        self.assertEqual(p_9c.icao_callsign, "CQH8815")
        self.assertEqual(p_9c.display_code, "9C8815")

        p_qf = store.parse_flight_code("QF1")
        self.assertEqual(p_qf.icao_callsign, "QFA1")
        self.assertEqual(p_qf.display_code, "QF1")

        p_ca = store.parse_flight_code("ca981")
        self.assertEqual(p_ca.icao_callsign, "CCA981")
        self.assertEqual(p_ca.display_code, "CA981")

    def test_flight_lookup_icao_conversion_and_stitching(self):
        store = AirportStore()
        asyncio.run(store.initialize())
        lookup = FlightLookupService(store)

        class DummyResp:
            def __init__(self, status_code: int, payload: dict):
                self.status_code = status_code
                self._payload = payload

            def json(self):
                return self._payload

        async def fake_get(url: str):
            if "adsbdb.com" in url and url.endswith("/QFA1"):
                return DummyResp(
                    200,
                    {
                        "response": {
                            "flightroute": {
                                "callsign_icao": "QFA1",
                                "callsign_iata": "QF1",
                                "airline": {"name": "Qantas", "iata": "QF", "icao": "QFA"},
                                "origin": {"iata_code": "SYD", "icao_code": "YSSY"},
                                "destination": {"iata_code": "SIN", "icao_code": "WSSS"},
                            }
                        }
                    },
                )
            if "hexdb.io" in url and url.endswith("/QFA1"):
                return DummyResp(200, {"flight": "QFA1", "route": "SIN-LHR"})
            if "adsbdb.com" in url and url.endswith("/CQH8815"):
                return DummyResp(
                    200,
                    {
                        "response": {
                            "flightroute": {
                                "callsign_icao": "CQH8815",
                                "callsign_iata": "9S8815",
                                "airline": {"name": "Spring Airlines", "iata": "9S", "icao": "CQH"},
                                "origin": {"iata_code": "SHA", "icao_code": "ZSSS"},
                                "destination": {"iata_code": "XMN", "icao_code": "ZSAM"},
                            }
                        }
                    },
                )
            return DummyResp(404, {})

        lookup._client = type("FakeClient", (), {"get": staticmethod(fake_get), "aclose": AsyncMock()})()

        res_qf = asyncio.run(lookup.search_flight("QF1"))
        self.assertEqual(res_qf.callsign_icao, "QFA1")
        self.assertTrue(len(res_qf.candidates) >= 1)
        # First candidate should be stitched SYD -> SIN -> LHR
        self.assertEqual([s.iata for s in res_qf.candidates[0].stops], ["SYD", "SIN", "LHR"])
        self.assertTrue(res_qf.candidates[0].is_international)

        res_9c = asyncio.run(lookup.search_flight("9C8815"))
        self.assertEqual(res_9c.candidates[0].flight_code, "9C8815")
        self.assertEqual(res_9c.candidates[0].airline_iata, "9C")
        self.assertFalse(res_9c.candidates[0].is_international)

        res_unknown = asyncio.run(lookup.search_flight("ZZ9999"))
        self.assertEqual(res_unknown.candidates, [])
        self.assertIsNotNone(res_unknown.notice)

    def test_great_circle_catmull_rom_and_antimeridian(self):
        pek = (40.0801, 116.585)
        jfk = (40.6398, -73.7789)
        arc_pj = great_circle_points(pek, jfk, step_km=50.0)
        dist_pj_km = sum(
            haversine_m(arc_pj[i - 1][0], arc_pj[i - 1][1], arc_pj[i][0], arc_pj[i][1])
            for i in range(1, len(arc_pj))
        ) / 1000.0
        self.assertTrue(10_800.0 < dist_pj_km < 11_200.0, f"PEK-JFK distance off: {dist_pj_km}")
        # Polar route goes well north (> 70N)
        self.assertGreater(max(p[0] for p in arc_pj), 70.0)

        pvg = (31.1434, 121.805)
        sfo = (37.6190, -122.3749)
        arc_ps = great_circle_points(pvg, sfo, step_km=50.0)
        self.assertTrue(crosses_antimeridian(arc_ps))
        for lat, lon in arc_ps:
            self.assertTrue(-90.0 <= lat <= 90.0)
            self.assertTrue(-180.0 <= lon <= 180.0)

        # Spherical Catmull-Rom across ±180° passes through middle via-point smoothly
        via = (51.0, 178.0)
        smooth = spherical_catmull_rom([pvg, via, sfo], step_km=80.0)
        self.assertTrue(crosses_antimeridian(smooth))
        self.assertTrue(any(haversine_m(p[0], p[1], via[0], via[1]) < 1.0 for p in smooth))
        for lat, lon in smooth:
            self.assertTrue(-180.0 <= lon <= 180.0)

    def test_parse_flight_tracks_fr24_kml_csv_gpx(self):
        store = AirportStore()
        asyncio.run(store.initialize())

        # FR24 KML with <gx:Track><gx:coord>
        fr24_kml = """<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
  <Document><Placemark><gx:Track>
    <gx:coord>121.805 31.1434 100</gx:coord>
    <gx:coord>121.820 31.1550 500</gx:coord>
    <gx:coord>116.585 40.0801 100</gx:coord>
  </gx:Track></Placemark></Document>
</kml>"""
        rk = parse_flight_track_file("MU5101.kml", fr24_kml, store)
        self.assertEqual(rk.detected_format, "kml")
        self.assertEqual(rk.cleaned_point_count, 3)
        self.assertGreater(rk.gaps_over_2km, 0)
        self.assertEqual(rk.origin_airport.iata if rk.origin_airport else None, "PVG")
        self.assertEqual(rk.destination_airport.iata if rk.destination_airport else None, "PEK")

        # FR24 CSV Position column
        fr24_csv = 'Timestamp,UTC,Callsign,Position,Altitude\n1,2026-01-01,CCA981,"40.0801,116.585",0\n2,2026-01-01,CCA981,"40.6398,-73.7789",0\n'
        rc = parse_flight_track_file("CA981.csv", fr24_csv, store)
        self.assertEqual(rc.detected_format, "csv")
        self.assertEqual(rc.cleaned_point_count, 2)
        self.assertEqual(rc.gaps_over_2km, 1)

        # Standard GPX
        gpx = """<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><trkseg>
    <trkpt lat="31.1434" lon="121.805"/>
    <trkpt lat="35.5494" lon="139.7798"/>
  </trkseg></trk>
</gpx>"""
        rg = parse_flight_track_file("PVG_HND.gpx", gpx, store)
        self.assertEqual(rg.detected_format, "gpx")
        self.assertEqual(rg.cleaned_point_count, 2)
        self.assertEqual(rg.destination_airport.iata if rg.destination_airport else None, "HND")

    def test_antimeridian_split_and_mixed_train_flight_export(self):
        pvg = [31.1434, 121.805]
        sfo = [37.6190, -122.3749]
        payload = {
            "name": "总行程_火车与跨洋航班",
            "format": "gpx",
            "date": "2026-12-19",
            "max_gap_meters": 1500,
            "include_timestamps": True,
            "tracks": [
                {
                    "name": "G1317 芜湖→苏州南",
                    "transport": "train",
                    "date": "2026-12-19",
                    "segments": [
                        {
                            "name": "芜湖-苏州南",
                            "coordinates": [[31.349784, 118.386002], [31.065556, 120.794940]],
                        }
                    ],
                },
                {
                    "name": "MU589 PVG→SFO",
                    "transport": "flight",
                    "date": "2026-12-19",
                    "default_speed_kmh": 850,
                    "segments": [
                        {
                            "name": "PVG-SFO",
                            "coordinates": [pvg, sfo],
                        }
                    ],
                },
            ],
        }

        with TestClient(app) as client:
            rp = client.post("/api/export/preview", json=payload)
            self.assertEqual(rp.status_code, 200)
            prev = rp.json()
            self.assertEqual(prev["track_count"], 2)
            self.assertTrue(prev["checks"]["wgs84_valid"])
            self.assertTrue(prev["checks"]["gap_under_2km"])
            self.assertTrue(prev["checks"]["timestamps_monotonic"])

            rg = client.post("/api/export", json=payload)
            self.assertEqual(rg.status_code, 200)
            groot = ET.fromstring(rg.content)
            ns = {"g": "http://www.topografix.com/GPX/1/1"}
            trks = groot.findall("g:trk", ns)
            self.assertEqual(len(trks), 2)
            self.assertEqual(trks[0].findtext("g:type", namespaces=ns), "train")
            self.assertEqual(trks[1].findtext("g:type", namespaces=ns), "flight")
            flight_segs = trks[1].findall("g:trkseg", ns)
            self.assertGreaterEqual(len(flight_segs), 2, "Trans-Pacific track must split at ±180°")
            for seg in flight_segs:
                pts = seg.findall("g:trkpt", ns)
                for i in range(len(pts)):
                    lon = float(pts[i].attrib["lon"])
                    self.assertTrue(-180.0 <= lon <= 180.0)
                    if i > 0:
                        prev_lon = float(pts[i - 1].attrib["lon"])
                        self.assertLess(abs(lon - prev_lon), 180.0, "Intra-trkseg lon jump > 180°!")

            rk = client.post("/api/export", json={**payload, "format": "kml"})
            self.assertEqual(rk.status_code, 200)
            kroot = ET.fromstring(rk.content)
            kns = {"k": "http://www.opengis.net/kml/2.2"}
            pms = kroot.findall(".//k:Placemark", kns)
            self.assertEqual(len(pms), 2)
            # Flight placemark must use MultiGeometry with >=2 LineString elements
            self.assertIsNotNone(pms[1].find("k:MultiGeometry", kns))
            line_strings = pms[1].findall(".//k:LineString", kns)
            self.assertGreaterEqual(len(line_strings), 2)
            for ls in line_strings:
                coord_text = (ls.findtext("k:coordinates", namespaces=kns) or "").strip()
                lons = [float(tok.split(",")[0]) for tok in coord_text.split()]
                for i in range(1, len(lons)):
                    self.assertLess(abs(lons[i] - lons[i - 1]), 180.0)

    def test_aviation_api_endpoints(self):
        with TestClient(app) as client:
            rh = client.get("/api/health")
            self.assertEqual(rh.status_code, 200)
            self.assertGreater(rh.json()["airports_loaded"], 8000)
            self.assertGreater(rh.json()["airlines_loaded"], 500)

            ra = client.get("/api/airports/search", params={"q": "北京大兴"})
            self.assertEqual(ra.status_code, 200)
            self.assertEqual(ra.json()[0]["iata"], "PKX")

            rf = client.post(
                "/api/route/flight",
                json={
                    "stops": [
                        {"iata": "PVG", "name": "上海浦东国际机场", "lat": 31.1434, "lon": 121.805},
                        {"iata": "SFO", "name": "旧金山国际机场", "lat": 37.6190, "lon": -122.3749},
                    ],
                    "profile": "great_circle_smooth",
                },
            )
            self.assertEqual(rf.status_code, 200)
            fbody = rf.json()
            self.assertTrue(fbody["crosses_antimeridian"])
            self.assertGreater(fbody["total_distance_m"], 9_500_000)

            rseg = client.post(
                "/api/route/flight-segment",
                json={
                    "points": [[31.1434, 121.805], [51.0, 178.0], [37.6190, -122.3749]],
                    "profile": "great_circle_smooth",
                },
            )
            self.assertEqual(rseg.status_code, 200)
            self.assertEqual(rseg.json()["status"], "smooth_curve")
            self.assertTrue(rseg.json()["crosses_antimeridian"])

            rp = client.post(
                "/api/flight/parse-track",
                json={
                    "filename": "test.gpx",
                    "content": '<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg><trkpt lat="39.5099" lon="116.4109"/><trkpt lat="30.3125" lon="104.4414"/></trkseg></trk></gpx>',
                },
            )
            self.assertEqual(rp.status_code, 200)
            self.assertEqual(rp.json()["origin_airport"]["iata"], "PKX")
            self.assertEqual(rp.json()["destination_airport"]["iata"], "TFU")


if __name__ == "__main__":
    unittest.main()
