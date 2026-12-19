from __future__ import annotations

from typing import Literal, Optional
from pydantic import BaseModel, Field, model_validator

Coord = tuple[float, float]  # [lat, lon] WGS-84 everywhere in this API

RouteProfile = Literal[
    "tgv_all",
    "all_tracks_1435",
    "non_tgv",
    "all_tracks",
    "tramtrain",
    "manual",
]

RouteStatus = Literal["rail_snapped", "manual", "straight_fallback"]
ExportFormat = Literal["gpx", "kml"]


class StationResult(BaseModel):
    name: str
    lat: float
    lon: float
    telecode: Optional[str] = None
    pinyin: Optional[str] = None
    source: str = "cn_stations"


class TrainCandidate(BaseModel):
    train_no: str
    train_code: str
    from_station: str
    to_station: str
    total_num: int
    date: str  # YYYYMMDD


class TrainSearchResponse(BaseModel):
    query: str
    requested_date: str  # YYYY-MM-DD
    matched_date: str  # YYYY-MM-DD
    used_current_timetable_fallback: bool = False
    notice: Optional[str] = None
    suggested_profile: RouteProfile
    candidates: list[TrainCandidate]


class StopInfo(BaseModel):
    station_no: str
    station_name: str
    arrive_time: str  # "HH:MM" or "----"
    start_time: str  # "HH:MM" or "----"
    stopover_time: str
    day_offset: int = 0
    lat: Optional[float] = None
    lon: Optional[float] = None
    telecode: Optional[str] = None
    coord_source: Literal["cn_stations", "photon", "cache", "missing", "manual"] = "missing"


class TrainStopsResponse(BaseModel):
    train_no: str
    train_code: str
    from_station: str
    to_station: str
    date: str  # YYYY-MM-DD
    suggested_profile: RouteProfile
    stops: list[StopInfo]


class SegmentRouteRequest(BaseModel):
    points: list[Coord] = Field(..., min_length=2)
    profile: RouteProfile = "all_tracks_1435"
    duration_minutes: Optional[float] = None


class SegmentRouteResponse(BaseModel):
    coordinates: list[Coord]
    distance_m: float
    profile: RouteProfile
    actual_profile: RouteProfile
    status: RouteStatus
    warning: Optional[str] = None


class TrainRouteStopInput(BaseModel):
    station_no: str
    station_name: str
    lat: Optional[float] = None
    lon: Optional[float] = None
    arrive_time: Optional[str] = None
    start_time: Optional[str] = None
    day_offset: int = 0
    locked: bool = False


class TrainRouteRequest(BaseModel):
    stops: list[TrainRouteStopInput] = Field(..., min_length=2)
    profile: RouteProfile = "all_tracks_1435"
    prev_stop: Optional[TrainRouteStopInput] = None
    next_stop: Optional[TrainRouteStopInput] = None


class TrainSegmentResult(BaseModel):
    id: str
    from_index: int
    to_index: int
    from_name: str
    to_name: str
    coordinates: list[Coord]
    distance_m: float
    profile: RouteProfile
    actual_profile: RouteProfile
    status: RouteStatus
    warning: Optional[str] = None


class TrainRouteResponse(BaseModel):
    profile: RouteProfile
    total_distance_m: float
    segments: list[TrainSegmentResult]
    snapped_stops: list[Optional[Coord]] = Field(default_factory=list)
    optimized_stop_count: int = 0
    remaining_reversal_count: int = 0


class ExportSegmentInput(BaseModel):
    name: Optional[str] = None
    coordinates: list[Coord] = Field(..., min_length=2)
    start_time: Optional[str] = None  # "HH:MM" or "----"
    start_day_offset: int = 0
    arrive_time: Optional[str] = None  # "HH:MM" or "----"
    arrive_day_offset: int = 0


class ExportTrackInput(BaseModel):
    name: str = "Train Route"
    date: Optional[str] = None
    default_speed_kmh: Optional[float] = Field(default=None, ge=10.0, le=1200.0)
    segments: list[ExportSegmentInput] = Field(..., min_length=1)


class ExportRequest(BaseModel):
    name: str = "FogRemover Train Route"
    format: ExportFormat = "gpx"
    date: str  # YYYY-MM-DD
    max_gap_meters: int = Field(default=300, ge=50, le=1800)
    include_timestamps: bool = True
    default_speed_kmh: float = Field(default=200.0, ge=10.0, le=1200.0)
    segments: list[ExportSegmentInput] = Field(default_factory=list)
    tracks: Optional[list[ExportTrackInput]] = None

    @model_validator(mode="after")
    def _validate_tracks_or_segments(self) -> "ExportRequest":
        has_tracks = bool(self.tracks and len(self.tracks) > 0)
        has_segments = bool(self.segments and len(self.segments) > 0)
        if not has_tracks and not has_segments:
            raise ValueError("必须提供 segments 或 tracks（至少 1 条有效轨迹）。")
        return self


class ExportChecks(BaseModel):
    wgs84_valid: bool
    gap_under_2km: bool
    continuous_track: bool
    timestamps_monotonic: bool


class ExportPreviewResponse(BaseModel):
    total_distance_km: float
    raw_points: int
    interpolated_points: int
    max_gap_meters: float
    estimated_bytes: int
    duration_minutes: float
    track_count: int = 1
    checks: ExportChecks
