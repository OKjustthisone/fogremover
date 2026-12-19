from __future__ import annotations

from contextlib import asynccontextmanager
import logging
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from app.models import (
    AirportResult,
    ExportPreviewResponse,
    ExportRequest,
    FlightRouteRequest,
    FlightRouteResponse,
    FlightSearchResponse,
    FlightSegmentRouteRequest,
    FlightSegmentRouteResponse,
    FlightTrackParseRequest,
    FlightTrackParseResponse,
    SegmentRouteRequest,
    SegmentRouteResponse,
    StationResult,
    TrainRouteRequest,
    TrainRouteResponse,
    TrainSearchResponse,
    TrainStopsResponse,
)
from app.services.airports import AirportStore
from app.services.flight_lookup import FlightLookupService
from app.services.flight_router import (
    parse_flight_track_file,
    route_flight,
    route_flight_segment,
)
from app.services.rail_router import RailRouterService
from app.services.stations import StationStore
from app.services.track_export import (
    build_content_disposition,
    build_interpolated_tracks,
    render_gpx_multi,
    render_kml_multi,
)
from app.services.train_12306 import Train12306Service

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger(__name__)

FRONTEND_DIST = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"

station_store = StationStore()
train_service = Train12306Service(station_store)
rail_router = RailRouterService()
airport_store = AirportStore()
flight_lookup = FlightLookupService(airport_store)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await station_store.initialize()
    await train_service.initialize()
    await rail_router.initialize()
    await airport_store.initialize()
    await flight_lookup.initialize()
    try:
        yield
    finally:
        await flight_lookup.close()
        await rail_router.close()
        await train_service.close()
        await station_store.close()


app = FastAPI(
    title="FogRemover API",
    description="Local train route lookup, OSM railway snapping, and Fog of World GPX/KML exporter.",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:8787",
        "http://127.0.0.1:8787",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)


@app.get("/api/health")
async def health():
    return {
        "status": "ok",
        "stations_loaded": len(station_store.coords),
        "telecodes_loaded": len(station_store.name_to_telecode),
        "cached_coords": len(station_store.cache),
        "airports_loaded": len(airport_store.airports),
        "airlines_loaded": len(airport_store.airlines),
    }


@app.get("/api/airports/search", response_model=list[AirportResult])
async def search_airports(
    q: str = Query(..., min_length=1, max_length=64),
    limit: int = Query(default=15, ge=1, le=30),
):
    return airport_store.search_airports(q, limit=limit)


@app.get("/api/flight/search", response_model=FlightSearchResponse)
async def search_flight(
    flight_no: str = Query(..., min_length=1, max_length=20),
):
    return await flight_lookup.search_flight(flight_no)


@app.post("/api/route/flight", response_model=FlightRouteResponse)
async def api_route_flight(req: FlightRouteRequest):
    return route_flight(req.stops, profile=req.profile)


@app.post("/api/route/flight-segment", response_model=FlightSegmentRouteResponse)
async def api_route_flight_segment(req: FlightSegmentRouteRequest):
    coords, dist_m, est_min, status, dateline = route_flight_segment(
        req.points, profile=req.profile
    )
    warning = "航线跨越国际日期变更线（±180°），导出时将自动分段避免环绕地球。" if dateline else None
    return FlightSegmentRouteResponse(
        coordinates=coords,
        distance_m=dist_m,
        estimated_minutes=est_min,
        profile=req.profile,
        actual_profile=req.profile,
        status=status,
        crosses_antimeridian=dateline,
        warning=warning,
    )


@app.post("/api/flight/parse-track", response_model=FlightTrackParseResponse)
async def api_parse_flight_track(req: FlightTrackParseRequest):
    try:
        return parse_flight_track_file(req.filename, req.content, airport_store)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Failed to parse flight track file")
        raise HTTPException(status_code=400, detail=f"航迹文件解析失败: {exc}") from exc


@app.get("/api/stations/search", response_model=list[StationResult])
async def search_stations(
    q: str = Query(..., min_length=1, max_length=64),
    limit: int = Query(default=12, ge=1, le=30),
    include_global: bool = Query(default=False),
):
    return await station_store.search_stations(q, limit=limit, include_global=include_global)


@app.get("/api/train/search", response_model=TrainSearchResponse)
async def search_train(
    keyword: str = Query(..., min_length=1, max_length=20),
    date: Optional[str] = Query(default=None),
    auto_probe_dates: bool = Query(default=True),
):
    try:
        return await train_service.search_trains(keyword, date_str=date, auto_probe_dates=auto_probe_dates)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"日期格式无效: {exc}") from exc
    except Exception as exc:
        logger.exception("12306 train search failed")
        raise HTTPException(status_code=502, detail=f"12306 车次查询失败: {exc}") from exc


@app.get("/api/train/stops", response_model=TrainStopsResponse)
async def get_train_stops(
    train_no: str = Query(..., min_length=1, max_length=40),
    from_station: str = Query(default=""),
    to_station: str = Query(default=""),
    date: Optional[str] = Query(default=None),
    train_code: str = Query(default=""),
):
    try:
        return await train_service.get_train_stops(
            train_no=train_no,
            from_station=from_station,
            to_station=to_station,
            date_str=date,
            train_code=train_code,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"参数无效: {exc}") from exc
    except Exception as exc:
        logger.exception("12306 stops lookup failed")
        raise HTTPException(status_code=502, detail=f"12306 经停站查询失败: {exc}") from exc


@app.post("/api/route/segment", response_model=SegmentRouteResponse)
async def route_segment(req: SegmentRouteRequest):
    return await rail_router.route_segment(
        req.points,
        profile=req.profile,
        duration_minutes=req.duration_minutes,
    )


@app.post("/api/route/train", response_model=TrainRouteResponse)
async def route_train(req: TrainRouteRequest):
    return await rail_router.route_train(
        req.stops,
        profile=req.profile,
        prev_stop=req.prev_stop,
        next_stop=req.next_stop,
    )


@app.post("/api/export/preview", response_model=ExportPreviewResponse)
async def export_preview(req: ExportRequest):
    _, preview = build_interpolated_tracks(req)
    return preview


@app.post("/api/export")
async def export_track(req: ExportRequest):
    tracks, preview = build_interpolated_tracks(req)
    if not tracks or sum(len(t.points) for t in tracks) < 2:
        raise HTTPException(status_code=400, detail="至少需要 2 个有效坐标点才能导出轨迹。")

    if req.format == "gpx":
        content = render_gpx_multi(req.name, tracks, include_timestamps=req.include_timestamps)
        media_type = "application/gpx+xml; charset=utf-8"
        ext = "gpx"
    else:
        content = render_kml_multi(req.name, tracks)
        media_type = "application/vnd.google-earth.kml+xml; charset=utf-8"
        ext = "kml"

    headers = {
        "Content-Disposition": build_content_disposition(req.name, ext),
        "X-FogRemover-Points": str(preview.interpolated_points),
        "X-FogRemover-Distance-Km": str(preview.total_distance_km),
        "X-FogRemover-Max-Gap-M": str(preview.max_gap_meters),
        "X-FogRemover-Tracks": str(preview.track_count),
    }
    return Response(content=content.encode("utf-8"), media_type=media_type, headers=headers)


if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/", include_in_schema=False)
    async def serve_index():
        return FileResponse(str(FRONTEND_DIST / "index.html"))

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")
        candidate = (FRONTEND_DIST / full_path).resolve()
        if candidate.is_file() and str(candidate).startswith(str(FRONTEND_DIST.resolve())):
            return FileResponse(str(candidate))
        return FileResponse(str(FRONTEND_DIST / "index.html"))
