import {
  AirportResult,
  Coord,
  ExportPreviewResponse,
  ExportRequest,
  FlightProfile,
  FlightRouteResponse,
  FlightSearchResponse,
  FlightSegmentRouteResponse,
  FlightTrackParseResponse,
  RouteProfile,
  SegmentRouteResponse,
  StationResult,
  StopInfo,
  TrainRouteResponse,
  TrainSearchResponse,
  TrainStopsResponse,
} from './types';

async function readErrorMessage(resp: Response): Promise<string> {
  try {
    const body = await resp.json();
    if (body && typeof body.detail === 'string') return body.detail;
  } catch {
    // ignore JSON parse failure
  }
  return `请求失败 (HTTP ${resp.status})`;
}

export async function searchTrains(
  keyword: string,
  date: string,
): Promise<TrainSearchResponse> {
  const params = new URLSearchParams({
    keyword: keyword.trim(),
    date,
    auto_probe_dates: 'true',
  });
  const resp = await fetch(`/api/train/search?${params}`);
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function fetchTrainStops(params: {
  train_no: string;
  train_code: string;
  from_station: string;
  to_station: string;
  date: string;
}): Promise<TrainStopsResponse> {
  const qs = new URLSearchParams(params);
  const resp = await fetch(`/api/train/stops?${qs}`);
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function searchStations(
  q: string,
  includeGlobal = true,
): Promise<StationResult[]> {
  const qs = new URLSearchParams({
    q: q.trim(),
    limit: '12',
    include_global: includeGlobal ? 'true' : 'false',
  });
  const resp = await fetch(`/api/stations/search?${qs}`);
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

function serializeRouteStop(s: StopInfo) {
  return {
    station_no: s.station_no,
    station_name: s.station_name,
    lat: s.lat,
    lon: s.lon,
    arrive_time: s.arrive_time,
    start_time: s.start_time,
    day_offset: s.day_offset,
    locked: s.coord_source === 'manual',
  };
}

export async function routeTrain(
  stops: StopInfo[],
  profile: RouteProfile,
  context?: { prevStop?: StopInfo | null; nextStop?: StopInfo | null },
): Promise<TrainRouteResponse> {
  const payload: Record<string, unknown> = {
    stops: stops.map(serializeRouteStop),
    profile,
  };
  if (context?.prevStop && context.prevStop.lat !== null && context.prevStop.lon !== null) {
    payload.prev_stop = serializeRouteStop(context.prevStop);
  }
  if (context?.nextStop && context.nextStop.lat !== null && context.nextStop.lon !== null) {
    payload.next_stop = serializeRouteStop(context.nextStop);
  }
  const resp = await fetch('/api/route/train', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function routeSegment(
  points: Coord[],
  profile: RouteProfile,
  durationMinutes?: number | null,
): Promise<SegmentRouteResponse> {
  const payload: {
    points: Coord[];
    profile: RouteProfile;
    duration_minutes?: number;
  } = { points, profile };
  if (typeof durationMinutes === 'number' && durationMinutes > 0) {
    payload.duration_minutes = durationMinutes;
  }
  const resp = await fetch('/api/route/segment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function previewExport(
  req: ExportRequest,
): Promise<ExportPreviewResponse> {
  const resp = await fetch('/api/export/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

function parseFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // fall through
    }
  }
  const plainMatch = header.match(/filename="([^"]+)"/i);
  if (plainMatch && plainMatch[1]) return plainMatch[1];
  return fallback;
}

export async function downloadTrackFile(req: ExportRequest): Promise<string> {
  const resp = await fetch('/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  const blob = await resp.blob();
  const ext = req.format === 'kml' ? 'kml' : 'gpx';
  const fallback = `${req.name || 'fogremover_track'}.${ext}`;
  const filename = parseFilenameFromDisposition(
    resp.headers.get('Content-Disposition'),
    fallback,
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  return filename;
}

// --- Aviation API ---

export async function searchAirports(
  q: string,
  limit = 15,
): Promise<AirportResult[]> {
  const qs = new URLSearchParams({
    q: q.trim(),
    limit: String(limit),
  });
  const resp = await fetch(`/api/airports/search?${qs}`);
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function searchFlight(flightNo: string): Promise<FlightSearchResponse> {
  const qs = new URLSearchParams({ flight_no: flightNo.trim() });
  const resp = await fetch(`/api/flight/search?${qs}`);
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function routeFlight(
  stops: Array<{
    iata?: string;
    icao?: string;
    name: string;
    city?: string;
    country?: string;
    lat: number;
    lon: number;
  }>,
  profile: FlightProfile = 'great_circle_smooth',
): Promise<FlightRouteResponse> {
  const resp = await fetch('/api/route/flight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stops, profile }),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function routeFlightSegment(
  points: Coord[],
  profile: FlightProfile = 'great_circle_smooth',
): Promise<FlightSegmentRouteResponse> {
  const resp = await fetch('/api/route/flight-segment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ points, profile }),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}

export async function parseFlightTrackFile(
  filename: string,
  content: string,
): Promise<FlightTrackParseResponse> {
  const resp = await fetch('/api/flight/parse-track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, content }),
  });
  if (!resp.ok) throw new Error(await readErrorMessage(resp));
  return resp.json();
}
