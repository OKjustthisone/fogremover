export type Coord = [number, number]; // [lat, lon] WGS-84

export type RouteProfile =
  | 'tgv_all'
  | 'all_tracks_1435'
  | 'non_tgv'
  | 'all_tracks'
  | 'tramtrain'
  | 'manual';

export type ProfilePreference = 'auto' | RouteProfile;

export type RouteStatus = 'rail_snapped' | 'manual' | 'straight_fallback';
export type ExportFormat = 'gpx' | 'kml';

export interface StationResult {
  name: string;
  lat: number;
  lon: number;
  telecode: string | null;
  pinyin: string | null;
  source: string;
}

export interface TrainCandidate {
  train_no: string;
  train_code: string;
  from_station: string;
  to_station: string;
  total_num: number;
  date: string;
}

export interface TrainSearchResponse {
  query: string;
  requested_date: string;
  matched_date: string;
  used_current_timetable_fallback?: boolean;
  notice?: string | null;
  suggested_profile: RouteProfile;
  candidates: TrainCandidate[];
}

export interface StopInfo {
  station_no: string;
  station_name: string;
  arrive_time: string;
  start_time: string;
  stopover_time: string;
  day_offset: number;
  lat: number | null;
  lon: number | null;
  telecode: string | null;
  coord_source: 'cn_stations' | 'photon' | 'cache' | 'missing' | 'manual';
}

export interface TrainStopsResponse {
  train_no: string;
  train_code: string;
  from_station: string;
  to_station: string;
  date: string;
  suggested_profile: RouteProfile;
  stops: StopInfo[];
}

export interface SegmentRouteResponse {
  coordinates: Coord[];
  distance_m: number;
  profile: RouteProfile;
  actual_profile: RouteProfile;
  status: RouteStatus;
  warning: string | null;
}

export interface TrainSegmentResult {
  id: string;
  from_index: number;
  to_index: number;
  from_name: string;
  to_name: string;
  coordinates: Coord[];
  distance_m: number;
  profile: RouteProfile;
  actual_profile: RouteProfile;
  status: RouteStatus;
  warning: string | null;
}

export interface TrainRouteResponse {
  profile: RouteProfile;
  total_distance_m: number;
  segments: TrainSegmentResult[];
  snapped_stops?: Array<Coord | null>;
  optimized_stop_count?: number;
  remaining_reversal_count?: number;
}

export interface SegmentState extends TrainSegmentResult {
  viaPoints: Coord[];
  routing?: boolean;
}

export interface ExportSegmentInput {
  name?: string;
  coordinates: Coord[];
  start_time?: string;
  start_day_offset: number;
  arrive_time?: string;
  arrive_day_offset: number;
}

export interface ExportTrackInput {
  name: string;
  date?: string;
  default_speed_kmh?: number;
  segments: ExportSegmentInput[];
}

export interface ExportRequest {
  name: string;
  format: ExportFormat;
  date: string;
  max_gap_meters: number;
  include_timestamps: boolean;
  default_speed_kmh: number;
  segments?: ExportSegmentInput[];
  tracks?: ExportTrackInput[];
}

export interface ExportChecks {
  wgs84_valid: boolean;
  gap_under_2km: boolean;
  continuous_track: boolean;
  timestamps_monotonic: boolean;
}

export interface ExportPreviewResponse {
  total_distance_km: number;
  raw_points: number;
  interpolated_points: number;
  max_gap_meters: number;
  estimated_bytes: number;
  duration_minutes: number;
  track_count?: number;
  checks: ExportChecks;
}

export interface RouteSnapshot {
  stops: StopInfo[];
  segments: SegmentState[];
}

export interface TripLeg {
  id: string;
  title: string;
  trainCode: string;
  trainNo: string | null;
  date: string;
  matchedDate: string | null;
  color: string;
  visible: boolean;
  profilePreference: ProfilePreference;
  trainSuggestedProfile: RouteProfile;
  stops: StopInfo[];
  segments: SegmentState[];
  boardingIndex: number;
  alightingIndex: number;
  candidates: TrainCandidate[];
  noticeMessage: string | null;
  initialSnapshot: RouteSnapshot | null;
}

export interface BatchItemState {
  id: string;
  rawLine: string;
  trainCode: string;
  origin: string;
  dest: string;
  date: string;
  status: 'pending' | 'loading' | 'done' | 'error';
  message?: string;
  legId?: string;
}

export const LEG_COLORS: readonly string[] = [
  '#22d3ee',
  '#34d399',
  '#fbbf24',
  '#f472b6',
  '#a78bfa',
  '#fb923c',
  '#38bdf8',
  '#4ade80',
];

export const PROFILE_LABELS: Record<RouteProfile, string> = {
  all_tracks_1435: '智能标准轨（推荐，高铁/动车）',
  tgv_all: '欧洲高铁模式 (tgv_all，国内部分线路易绕行)',
  non_tgv: '普速优先 (non_tgv，Z/T/K)',
  all_tracks: '全铁路网 (all_tracks)',
  tramtrain: '市域/轻轨 (tramtrain)',
  manual: '自由折线 (manual)',
};

export const PROFILE_PREFERENCE_LABELS: Record<ProfilePreference, string> = {
  auto: '自动推荐（高铁走标准轨 / 普速走普速轨）',
  ...PROFILE_LABELS,
};
