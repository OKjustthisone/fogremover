import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  downloadTrackFile,
  fetchTrainStops,
  parseFlightTrackFile,
  previewExport,
  routeFlight,
  routeFlightSegment,
  routeSegment,
  routeTrain,
  searchAirports,
  searchFlight,
  searchTrains,
} from './api';
import { ExportPanel } from './components/ExportPanel';
import { FlightLegPanel } from './components/FlightLegPanel';
import { FlightSearchMode, FlightSearchPanel } from './components/FlightSearchPanel';
import { MapView } from './components/MapView';
import { StopListPanel } from './components/StopListPanel';
import { SearchMode, TrainSearchPanel } from './components/TrainSearchPanel';
import { TripBasketPanel } from './components/TripBasketPanel';
import {
  AirportResult,
  BatchItemState,
  Coord,
  ExportFormat,
  ExportPreviewResponse,
  ExportRequest,
  ExportTrackInput,
  FlightBatchItemState,
  FlightCandidate,
  FlightProfile,
  LEG_COLORS,
  PROFILE_LABELS,
  ProfilePreference,
  RouteProfile,
  RouteSnapshot,
  SegmentState,
  StationResult,
  StopInfo,
  TrainCandidate,
  TransportType,
  TripLeg,
} from './types';
import { parseBatchLines } from './utils/batchParser';
import { parseFlightBatchLines } from './utils/flightBatchParser';

const STORAGE_KEY = 'fogremover_trip_legs_v1';

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function makeId(prefix = 'leg'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function stripZhan(name: string): string {
  const cleaned = name.trim();
  if (cleaned.length > 1 && cleaned.endsWith('站')) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

function matchStopIndex(stops: StopInfo[], query: string): number {
  const q = stripZhan(query);
  if (!q) return -1;
  const exact = stops.findIndex((s) => stripZhan(s.station_name) === q);
  if (exact >= 0) return exact;
  const prefix = stops.findIndex((s) => stripZhan(s.station_name).startsWith(q));
  if (prefix >= 0) return prefix;
  return stops.findIndex((s) => stripZhan(s.station_name).includes(q));
}

function parseHhmmMinutes(val: string | undefined): number | null {
  if (!val) return null;
  const s = val.trim();
  if (!s || s === '----' || s === '--:--' || s === '-') return null;
  const parts = s.split(':');
  if (parts.length !== 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return h * 60 + m;
}

function computeSegmentDurationMinutes(stopA?: StopInfo, stopB?: StopInfo): number | null {
  if (!stopA || !stopB) return null;
  const startMin = parseHhmmMinutes(stopA.start_time) ?? parseHhmmMinutes(stopA.arrive_time);
  const endMin = parseHhmmMinutes(stopB.arrive_time) ?? parseHhmmMinutes(stopB.start_time);
  if (startMin === null || endMin === null) return null;
  let diff = stopB.day_offset * 1440 + endMin - (stopA.day_offset * 1440 + startMin);
  if (diff <= 0 && Math.abs(diff) < 1440) {
    diff += 1440;
  }
  return diff > 0 ? diff : null;
}

function cloneSnapshot(stops: StopInfo[], segments: SegmentState[]): RouteSnapshot {
  return {
    stops: stops.map((s) => ({ ...s })),
    segments: segments.map((seg) => ({
      ...seg,
      coordinates: seg.coordinates.map((c) => [c[0], c[1]] as Coord),
      viaPoints: seg.viaPoints.map((c) => [c[0], c[1]] as Coord),
      routing: false,
    })),
  };
}

function applySnappedStops(
  baseStops: StopInfo[],
  indices: number[],
  snappedStops?: Array<Coord | null>,
): StopInfo[] {
  if (!snappedStops || snappedStops.length !== indices.length) {
    return baseStops;
  }
  const next = baseStops.map((s) => ({ ...s }));
  for (let k = 0; k < indices.length; k++) {
    const idx = indices[k];
    const snapped = snappedStops[k];
    const stop = next[idx];
    if (!stop || !snapped || stop.coord_source === 'manual') continue;
    next[idx] = { ...stop, lat: snapped[0], lon: snapped[1] };
  }
  return next;
}

function buildLegTitle(
  trainCode: string,
  stops: StopInfo[],
  boardingIndex: number,
  alightingIndex: number,
): string {
  const fromName = stops[boardingIndex]?.station_name || '';
  const toName = stops[alightingIndex]?.station_name || '';
  if (trainCode && fromName && toName) return `${trainCode} ${fromName}→${toName}`;
  if (fromName && toName) return `${fromName}→${toName}`;
  return trainCode || '自建铁路';
}

function buildDefaultTrackNameForLegs(legs: TripLeg[], fallbackDate: string): string {
  const visible = legs.filter(
    (l) =>
      l.visible &&
      l.segments.some(
        (s) =>
          s.from_index >= l.boardingIndex &&
          s.to_index <= l.alightingIndex &&
          s.coordinates.length >= 2,
      ),
  );
  if (visible.length === 0) return `轨迹导出 ${fallbackDate}`;
  if (visible.length === 1) {
    const l = visible[0];
    if (l.transport === 'flight') {
      const fromAp = l.stops[l.boardingIndex];
      const toAp = l.stops[l.alightingIndex];
      const fromTag = fromAp?.iata || fromAp?.station_name || '';
      const toTag = toAp?.iata || toAp?.station_name || '';
      const prefix = l.trainCode ? `${l.trainCode} ` : '';
      if (fromTag && toTag) return `${prefix}${fromTag}-${toTag} ${l.date}`.trim();
      return `${l.title} ${l.date}`.trim();
    }
    const fromName = l.stops[l.boardingIndex]?.station_name || '';
    const toName = l.stops[l.alightingIndex]?.station_name || '';
    const prefix = l.trainCode ? `${l.trainCode} ` : '';
    if (fromName && toName) return `${prefix}${fromName}-${toName} ${l.date}`.trim();
    return `${l.title} ${l.date}`.trim();
  }
  const hasTrain = visible.some((l) => l.transport === 'train');
  const hasFlight = visible.some((l) => l.transport === 'flight');
  if (hasTrain && hasFlight) return `总行程_${visible.length}程_${fallbackDate}`;
  if (hasFlight) return `航班总图_${visible.length}程_${fallbackDate}`;
  return `铁路总图_${visible.length}趟_${fallbackDate}`;
}

function airportToStopInfo(ap: AirportResult, idx: number): StopInfo {
  return {
    station_no: String(idx + 1).padStart(2, '0'),
    station_name: ap.display_name || ap.name_zh || ap.name_en || ap.iata,
    arrive_time: '----',
    start_time: '----',
    stopover_time: '----',
    day_offset: 0,
    lat: ap.lat,
    lon: ap.lon,
    telecode: null,
    coord_source: 'cn_stations',
    iata: ap.iata,
    icao: ap.icao,
    city: ap.city_zh || ap.city_en,
    country: ap.country,
  };
}

function buildFlightLegTitle(
  flightCode: string,
  stops: StopInfo[],
  boardingIndex: number,
  alightingIndex: number,
): string {
  const from = stops[boardingIndex];
  const to = stops[alightingIndex];
  const fLabel = from?.iata || from?.station_name || '';
  const tLabel = to?.iata || to?.station_name || '';
  if (flightCode && fLabel && tLabel) return `${flightCode} ${fLabel}→${tLabel}`;
  if (fLabel && tLabel) return `${fLabel}→${tLabel}`;
  return flightCode || '自建航线';
}

function isInternationalStops(stops: StopInfo[]): boolean {
  const countries = new Set(
    stops.map((s) => (s.country || '').trim().toUpperCase()).filter(Boolean),
  );
  return countries.size > 1;
}

function speedForProfile(profile: RouteProfile): number {
  if (profile === 'tgv_all' || profile === 'all_tracks_1435') return 260;
  if (profile === 'non_tgv') return 110;
  return 200;
}

function serializeLegsForStorage(legs: TripLeg[]): string {
  const stripped = legs.map((leg) => ({
    ...leg,
    initialSnapshot: null,
    segments: leg.segments.map((s) => ({ ...s, routing: false })),
  }));
  return JSON.stringify({ version: 1, legs: stripped });
}

function loadLegsFromStorage(): TripLeg[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : parsed?.legs;
    if (!Array.isArray(items)) return [];
    return items
      .filter((l): l is TripLeg => l && typeof l.id === 'string' && Array.isArray(l.stops) && Array.isArray(l.segments))
      .map((l, idx) => ({
        ...l,
        transport: l.transport === 'flight' ? 'flight' : 'train',
        color: l.color || LEG_COLORS[idx % LEG_COLORS.length],
        visible: l.visible !== false,
        segments: l.segments.map((s) => ({ ...s, routing: false })),
        initialSnapshot: cloneSnapshot(l.stops, l.segments),
      }));
  } catch {
    return [];
  }
}

export default function App() {
  const initialLegsRef = useRef<TripLeg[] | null>(null);
  if (initialLegsRef.current === null) {
    initialLegsRef.current = loadLegsFromStorage();
  }

  const [activeTransport, setActiveTransport] = useState<TransportType>(() => {
    const list = initialLegsRef.current || [];
    return list.length > 0 && list[0].transport === 'flight' ? 'flight' : 'train';
  });
  const [mode, setMode] = useState<SearchMode>('train');
  const [flightMode, setFlightMode] = useState<FlightSearchMode>('flight');
  const [flightProfile, setFlightProfile] = useState<FlightProfile>('great_circle_smooth');
  const [flightNotFound, setFlightNotFound] = useState(false);
  const [flightBatchItems, setFlightBatchItems] = useState<FlightBatchItemState[]>([]);
  const [flightBatchRunning, setFlightBatchRunning] = useState(false);

  const [date, setDate] = useState<string>(todayIso());
  const [profilePreference, setProfilePreference] = useState<ProfilePreference>('auto');

  const [legs, setLegs] = useState<TripLeg[]>(() => initialLegsRef.current || []);
  const [activeLegId, setActiveLegId] = useState<string | null>(() => {
    const list = initialLegsRef.current || [];
    return list.length > 0 ? list[0].id : null;
  });

  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [batchItems, setBatchItems] = useState<BatchItemState[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);

  const [manualDraftStops, setManualDraftStops] = useState<StationResult[]>([]);

  const [past, setPast] = useState<RouteSnapshot[]>([]);
  const [future, setFuture] = useState<RouteSnapshot[]>([]);

  const [pickingStopIndex, setPickingStopIndex] = useState<number | null>(null);
  const [fitVersion, setFitVersion] = useState(() =>
    (initialLegsRef.current?.length || 0) > 0 ? 1 : 0,
  );
  const [fitScope, setFitScope] = useState<'active' | 'all'>('all');
  const [focusSegmentId, setFocusSegmentId] = useState<string | null>(null);

  const [trackName, setTrackName] = useState('');
  const [trackNameDirty, setTrackNameDirty] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('gpx');
  const [maxGapMeters, setMaxGapMeters] = useState(300);
  const [maxGapDirty, setMaxGapDirty] = useState(false);
  const [includeTimestamps, setIncludeTimestamps] = useState(true);
  const [preview, setPreview] = useState<ExportPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastDownloadedFile, setLastDownloadedFile] = useState<string | null>(null);

  const legsRef = useRef<TripLeg[]>(legs);
  const activeLegIdRef = useRef<string | null>(activeLegId);
  const colorIdxRef = useRef<number>(initialLegsRef.current?.length || 0);
  legsRef.current = legs;
  activeLegIdRef.current = activeLegId;

  const segReqTokensRef = useRef<Map<string, number>>(new Map());

  const activeLeg = useMemo(
    () => legs.find((l) => l.id === activeLegId) || null,
    [legs, activeLegId],
  );

  const activeEffectiveProfile: RouteProfile = useMemo(() => {
    if (!activeLeg) {
      return profilePreference === 'auto' ? 'all_tracks_1435' : profilePreference;
    }
    return activeLeg.profilePreference === 'auto'
      ? activeLeg.trainSuggestedProfile
      : activeLeg.profilePreference;
  }, [activeLeg, profilePreference]);

  const displayedProfilePreference: ProfilePreference = activeLeg
    ? activeLeg.profilePreference
    : profilePreference;

  // Persist legs to localStorage (debounced)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(STORAGE_KEY, serializeLegsForStorage(legs));
      } catch {
        // Ignore storage quota errors
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [legs]);

  // Auto-tune interpolation spacing when long-haul flights are visible (unless user overrode)
  useEffect(() => {
    if (maxGapDirty) return;
    const hasLongFlight = legs.some((l) => {
      if (!l.visible || l.transport !== 'flight') return false;
      const distM = l.segments
        .filter((s) => s.from_index >= l.boardingIndex && s.to_index <= l.alightingIndex)
        .reduce((acc, s) => acc + s.distance_m, 0);
      return distM > 3_000_000;
    });
    const targetGap = hasLongFlight ? 1000 : 300;
    setMaxGapMeters((prev) => (prev === targetGap ? prev : targetGap));
  }, [legs, maxGapDirty]);

  // Keep default export filename synced unless user edited it manually
  useEffect(() => {
    if (trackNameDirty) return;
    if (legs.length === 0) {
      setTrackName('');
      return;
    }
    setTrackName(buildDefaultTrackNameForLegs(legs, date));
  }, [legs, date, trackNameDirty]);

  const nextColor = useCallback(() => {
    const c = LEG_COLORS[colorIdxRef.current % LEG_COLORS.length];
    colorIdxRef.current += 1;
    return c;
  }, []);

  const updateActiveLeg = useCallback((updater: (leg: TripLeg) => TripLeg) => {
    const id = activeLegIdRef.current;
    if (!id) return;
    setLegs((prev) => prev.map((l) => (l.id === id ? updater(l) : l)));
  }, []);

  const pushHistory = useCallback(() => {
    const id = activeLegIdRef.current;
    const leg = legsRef.current.find((l) => l.id === id);
    if (!leg) return;
    const snap = cloneSnapshot(leg.stops, leg.segments);
    setPast((prev) => [...prev.slice(-29), snap]);
    setFuture([]);
  }, []);

  // Shared core builder: fetches candidate stops, matches origin/dest, routes slice with optimization
  const buildLegFromCandidate = useCallback(
    async (opts: {
      candidate: TrainCandidate;
      timetableDateIso: string;
      userTripDateIso: string;
      profPref: ProfilePreference;
      candidates: TrainCandidate[];
      originQuery?: string;
      destQuery?: string;
      baseNotice?: string | null;
      color?: string;
      existingId?: string;
    }): Promise<{
      leg: TripLeg;
      totalKm: number;
      snappedCount: number;
      optimizedStopCount: number;
      optimizedDetourCount: number;
      remainingReversalCount: number;
    }> => {
      const stopRes = await fetchTrainStops({
        train_no: opts.candidate.train_no,
        train_code: opts.candidate.train_code,
        from_station: opts.candidate.from_station,
        to_station: opts.candidate.to_station,
        date: opts.timetableDateIso,
      });

      const notices: string[] = [];
      if (opts.baseNotice) notices.push(opts.baseNotice);

      const fullStops = stopRes.stops;
      let bIdx = 0;
      let aIdx = Math.max(0, fullStops.length - 1);

      const oq = (opts.originQuery || '').trim();
      const dq = (opts.destQuery || '').trim();
      if (oq || dq) {
        const foundB = oq ? matchStopIndex(fullStops, oq) : 0;
        const foundA = dq ? matchStopIndex(fullStops, dq) : fullStops.length - 1;
        if (oq && foundB < 0) {
          notices.push(`未在 ${stopRes.train_code} 停站中找到出发地「${oq}」，已默认显示全线。`);
        } else if (dq && foundA < 0) {
          notices.push(`未在 ${stopRes.train_code} 停站中找到目的地「${dq}」，已默认显示全线。`);
        } else if (foundB >= foundA) {
          notices.push(
            `出发地「${fullStops[foundB].station_name}」不在目的地「${fullStops[foundA].station_name}」之前，已默认显示全线。`,
          );
        } else {
          bIdx = foundB;
          aIdx = foundA;
        }
      }

      const suggested = stopRes.suggested_profile;
      const effectiveProf: RouteProfile =
        opts.profPref === 'auto' ? suggested : opts.profPref;

      const sliceStops = fullStops.slice(bIdx, aIdx + 1);
      const prevCtx = bIdx > 0 ? fullStops[bIdx - 1] : null;
      const nextCtx = aIdx < fullStops.length - 1 ? fullStops[aIdx + 1] : null;
      const routeRes = await routeTrain(sliceStops, effectiveProf, {
        prevStop: prevCtx,
        nextStop: nextCtx,
      });

      const sliceIndices = sliceStops.map((_, i) => bIdx + i);
      const syncedStops = applySnappedStops(fullStops, sliceIndices, routeRes.snapped_stops);
      const segStates: SegmentState[] = routeRes.segments.map((s) => ({
        ...s,
        from_index: s.from_index + bIdx,
        to_index: s.to_index + bIdx,
        viaPoints: [],
        routing: false,
      }));

      const leg: TripLeg = {
        id: opts.existingId || makeId('leg'),
        transport: 'train',
        title: buildLegTitle(stopRes.train_code, syncedStops, bIdx, aIdx),
        trainCode: stopRes.train_code,
        trainNo: stopRes.train_no,
        date: opts.userTripDateIso,
        matchedDate: opts.timetableDateIso,
        color: opts.color || nextColor(),
        visible: true,
        profilePreference: opts.profPref,
        trainSuggestedProfile: suggested,
        stops: syncedStops,
        segments: segStates,
        boardingIndex: bIdx,
        alightingIndex: aIdx,
        candidates: opts.candidates,
        noticeMessage: notices.length > 0 ? notices.join(' ') : null,
        initialSnapshot: cloneSnapshot(syncedStops, segStates),
      };

      const snappedCount = segStates.filter((s) => s.status === 'rail_snapped').length;
      const optimizedDetourCount = segStates.filter(
        (s) => s.warning && s.warning.includes('自动优化'),
      ).length;

      return {
        leg,
        totalKm: routeRes.total_distance_m / 1000,
        snappedCount,
        optimizedStopCount: routeRes.optimized_stop_count ?? 0,
        optimizedDetourCount,
        remainingReversalCount: routeRes.remaining_reversal_count ?? 0,
      };
    },
    [nextColor],
  );

  const handleSearchTrain = useCallback(
    async (
      keyword: string,
      reqDate: string,
      originStation?: string,
      destStation?: string,
    ) => {
      setLoading(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      setLastDownloadedFile(null);
      setStatusMessage(`正在查询 12306 车次「${keyword}」…`);
      try {
        const res = await searchTrains(keyword, reqDate);
        if (res.candidates.length === 0) {
          setStatusMessage(null);
          setErrorMessage(
            `未找到车次「${keyword}」（已自动回退探测 12306 现行时刻表）。可切换至「手动选站」。`,
          );
          return;
        }
        const built = await buildLegFromCandidate({
          candidate: res.candidates[0],
          timetableDateIso: res.matched_date,
          userTripDateIso: reqDate,
          profPref: profilePreference,
          candidates: res.candidates,
          originQuery: originStation,
          destQuery: destStation,
          baseNotice: res.notice,
        });

        setLegs((prev) => [...prev, built.leg]);
        setActiveLegId(built.leg.id);
        setPast([]);
        setFuture([]);
        setPickingStopIndex(null);
        setTrackNameDirty(false);
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setNoticeMessage(built.leg.noticeMessage);

        const optPart =
          built.optimizedStopCount > 0
            ? built.remainingReversalCount === 0
              ? `，已校准 ${built.optimizedStopCount} 处站场同轨无折返`
              : `，已校准 ${built.optimizedStopCount} 处站场股道`
            : '';
        const remPart =
          built.remainingReversalCount > 0
            ? `（仍有 ${built.remainingReversalCount} 处复杂折返，可拖动站点微调）`
            : '';
        setStatusMessage(
          `已加入总图：${built.leg.title}（${built.totalKm.toFixed(1)} km，${built.snappedCount}/${built.leg.segments.length} 区间吸附铁轨${optPart}${built.optimizedDetourCount > 0 ? `，已修复 ${built.optimizedDetourCount} 处绕行` : ''}）${remPart}`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '12306 查询失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [buildLegFromCandidate, profilePreference],
  );

  const handleSelectCandidate = useCallback(
    async (candidate: TrainCandidate) => {
      const current = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!current) return;
      setLoading(true);
      setErrorMessage(null);
      setStatusMessage(`正在切换至 ${candidate.train_code} (${candidate.from_station}→${candidate.to_station})…`);
      try {
        const built = await buildLegFromCandidate({
          candidate,
          timetableDateIso: current.matchedDate || current.date,
          userTripDateIso: current.date,
          profPref: current.profilePreference,
          candidates: current.candidates,
          baseNotice: current.noticeMessage,
          color: current.color,
          existingId: current.id,
        });
        setLegs((prev) => prev.map((l) => (l.id === current.id ? built.leg : l)));
        setPast([]);
        setFuture([]);
        setTrackNameDirty(false);
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setStatusMessage(`已更新当前车次为 ${built.leg.title}（${built.totalKm.toFixed(1)} km）`);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '切换候选班次失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [buildLegFromCandidate],
  );

  const processOneBatchItem = useCallback(
    async (item: BatchItemState): Promise<string | null> => {
      setBatchItems((prev) =>
        prev.map((x) => (x.id === item.id ? { ...x, status: 'loading', message: '查询 12306 中…' } : x)),
      );
      try {
        const res = await searchTrains(item.trainCode, item.date);
        if (res.candidates.length === 0) {
          throw new Error(`未找到车次 ${item.trainCode}`);
        }
        setBatchItems((prev) =>
          prev.map((x) => (x.id === item.id ? { ...x, message: '模拟铁路与防折返优化中…' } : x)),
        );
        const built = await buildLegFromCandidate({
          candidate: res.candidates[0],
          timetableDateIso: res.matched_date,
          userTripDateIso: item.date,
          profPref: 'auto',
          candidates: res.candidates,
          originQuery: item.origin,
          destQuery: item.dest,
          baseNotice: res.notice,
        });
        setLegs((prev) => [...prev, built.leg]);
        setBatchItems((prev) =>
          prev.map((x) =>
            x.id === item.id
              ? {
                  ...x,
                  status: 'done',
                  legId: built.leg.id,
                  message: `${built.leg.title} · ${built.totalKm.toFixed(1)} km${built.optimizedStopCount > 0 ? `（优化 ${built.optimizedStopCount} 站）` : ''}`,
                }
              : x,
          ),
        );
        return built.leg.id;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '解析失败';
        setBatchItems((prev) =>
          prev.map((x) => (x.id === item.id ? { ...x, status: 'error', message: msg } : x)),
        );
        return null;
      }
    },
    [buildLegFromCandidate],
  );

  const handleBatchImport = useCallback(
    async (rawText: string) => {
      const parsed = parseBatchLines(rawText, date);
      if (parsed.length === 0) {
        setErrorMessage('未解析出有效车次，请按行输入（如 G1 北京南 上海虹桥）。');
        return;
      }
      const items: BatchItemState[] = parsed.map((p) => ({
        id: makeId('batch'),
        rawLine: p.rawLine,
        trainCode: p.trainCode,
        origin: p.origin,
        dest: p.dest,
        date: p.date,
        status: 'pending',
      }));
      setBatchItems(items);
      setBatchRunning(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      setLastDownloadedFile(null);
      setStatusMessage(`正在批量解析 ${items.length} 趟车次（2 路并发）…`);

      let cursor = 0;
      const createdIds: string[] = [];
      const worker = async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          const id = await processOneBatchItem(items[idx]);
          if (id) createdIds.push(id);
        }
      };

      await Promise.all([worker(), worker()]);
      setBatchRunning(false);
      setTrackNameDirty(false);

      if (createdIds.length > 0) {
        if (!activeLegIdRef.current) {
          setActiveLegId(createdIds[0]);
        }
        setFitScope('all');
        setFitVersion((v) => v + 1);
      }

      const failCount = items.length - createdIds.length;
      setStatusMessage(
        `批量处理完成：成功 ${createdIds.length}/${items.length} 趟${failCount > 0 ? `，失败 ${failCount} 趟（可点击行内重试）` : ''}。`,
      );
    },
    [date, processOneBatchItem],
  );

  const handleRetryBatchItem = useCallback(
    async (itemId: string) => {
      const item = batchItems.find((x) => x.id === itemId);
      if (!item) return;
      setBatchRunning(true);
      const id = await processOneBatchItem(item);
      setBatchRunning(false);
      if (id) {
        if (!activeLegIdRef.current) setActiveLegId(id);
        setFitScope('all');
        setFitVersion((v) => v + 1);
      }
    },
    [batchItems, processOneBatchItem],
  );

  const handleAddManualStop = useCallback((station: StationResult) => {
    setManualDraftStops((prev) => [...prev, station]);
  }, []);

  const handleRemoveManualStop = useCallback((index: number) => {
    setManualDraftStops((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleMoveManualStop = useCallback((index: number, delta: -1 | 1) => {
    setManualDraftStops((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }, []);

  const handleBuildManualRoute = useCallback(async () => {
    if (manualDraftStops.length < 2) return;
    setLoading(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    setLastDownloadedFile(null);
    setStatusMessage('正在按所选车站模拟铁路轨迹…');

    try {
      const stopInfos: StopInfo[] = manualDraftStops.map((st, idx) => ({
        station_no: String(idx + 1).padStart(2, '0'),
        station_name: st.name,
        arrive_time: '----',
        start_time: '----',
        stopover_time: '----',
        day_offset: 0,
        lat: st.lat,
        lon: st.lon,
        telecode: st.telecode,
        coord_source: st.source === 'photon' ? 'photon' : 'cn_stations',
      }));

      const effProf: RouteProfile =
        profilePreference === 'auto' ? 'all_tracks_1435' : profilePreference;
      const routeRes = await routeTrain(stopInfos, effProf);
      const manualIndices = stopInfos.map((_, i) => i);
      const syncedStops = applySnappedStops(stopInfos, manualIndices, routeRes.snapped_stops);
      const segStates: SegmentState[] = routeRes.segments.map((s) => ({
        ...s,
        viaPoints: [],
        routing: false,
      }));

      const leg: TripLeg = {
        id: makeId('leg'),
        transport: 'train',
        title: buildLegTitle('', syncedStops, 0, syncedStops.length - 1),
        trainCode: '',
        trainNo: null,
        date,
        matchedDate: null,
        color: nextColor(),
        visible: true,
        profilePreference,
        trainSuggestedProfile: 'all_tracks_1435',
        stops: syncedStops,
        segments: segStates,
        boardingIndex: 0,
        alightingIndex: syncedStops.length - 1,
        candidates: [],
        noticeMessage: null,
        initialSnapshot: cloneSnapshot(syncedStops, segStates),
      };

      setLegs((prev) => [...prev, leg]);
      setActiveLegId(leg.id);
      setPast([]);
      setFuture([]);
      setPickingStopIndex(null);
      setTrackNameDirty(false);
      setFitScope('active');
      setFitVersion((v) => v + 1);

      const optCount = routeRes.optimized_stop_count ?? 0;
      const remRev = routeRes.remaining_reversal_count ?? 0;
      const optPart =
        optCount > 0
          ? remRev === 0
            ? `，已校准 ${optCount} 处站场同轨无折返`
            : `，已校准 ${optCount} 处站场股道`
          : '';
      const remPart = remRev > 0 ? `（仍有 ${remRev} 处复杂折返，可拖动站点微调）` : '';
      setStatusMessage(
        `已加入自建路线：${leg.title}（${(routeRes.total_distance_m / 1000).toFixed(1)} km${optPart}）${remPart}`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '路线生成失败');
      setStatusMessage(null);
    } finally {
      setLoading(false);
    }
  }, [manualDraftStops, profilePreference, date, nextColor]);

  const buildFlightLegFromAirports = useCallback(
    async (opts: {
      airports: AirportResult[];
      flightCode: string;
      airlineName?: string;
      date: string;
      profile: FlightProfile;
      flightCandidates?: FlightCandidate[];
      isInternational?: boolean;
      noticeMessage?: string | null;
      color?: string;
      existingId?: string;
    }): Promise<{ leg: TripLeg; totalKm: number; dateline: boolean }> => {
      const stopInfos = opts.airports.map((ap, i) => airportToStopInfo(ap, i));
      const res = await routeFlight(
        opts.airports.map((ap) => ({
          iata: ap.iata,
          icao: ap.icao,
          name: ap.display_name,
          city: ap.city_zh || ap.city_en,
          country: ap.country,
          lat: ap.lat,
          lon: ap.lon,
        })),
        opts.profile,
      );

      const segStates: SegmentState[] = res.segments.map((s) => ({
        id: s.id,
        from_index: s.from_index,
        to_index: s.to_index,
        from_name: s.from_name,
        to_name: s.to_name,
        from_iata: s.from_iata,
        to_iata: s.to_iata,
        coordinates: s.coordinates,
        distance_m: s.distance_m,
        estimated_minutes: s.estimated_minutes,
        profile: 'manual',
        actual_profile: 'manual',
        flightProfile: s.profile,
        status: s.status,
        crosses_antimeridian: s.crosses_antimeridian,
        warning: s.crosses_antimeridian
          ? '航线跨越国际日期变更线（±180°），导出时将自动切片保护。'
          : s.warning,
        viaPoints: [],
        routing: false,
      }));

      const leg: TripLeg = {
        id: opts.existingId || makeId('fleg'),
        transport: 'flight',
        title: buildFlightLegTitle(opts.flightCode, stopInfos, 0, stopInfos.length - 1),
        trainCode: opts.flightCode,
        trainNo: null,
        date: opts.date,
        matchedDate: opts.date,
        color: opts.color || nextColor(),
        visible: true,
        profilePreference: 'auto',
        trainSuggestedProfile: 'manual',
        stops: stopInfos,
        segments: segStates,
        boardingIndex: 0,
        alightingIndex: stopInfos.length - 1,
        candidates: [],
        noticeMessage: opts.noticeMessage || null,
        initialSnapshot: cloneSnapshot(stopInfos, segStates),
        airlineName: opts.airlineName || null,
        flightProfile: opts.profile,
        flightCandidates: opts.flightCandidates || [],
        isInternational: opts.isInternational ?? isInternationalStops(stopInfos),
        crossesAntimeridian: res.crosses_antimeridian,
      };

      return {
        leg,
        totalKm: res.total_distance_m / 1000,
        dateline: res.crosses_antimeridian,
      };
    },
    [nextColor],
  );

  const handleSearchFlight = useCallback(
    async (flightNo: string, reqDate: string) => {
      setLoading(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      setFlightNotFound(false);
      setLastDownloadedFile(null);
      setStatusMessage(`正在查询航班「${flightNo}」…`);
      try {
        const res = await searchFlight(flightNo);
        if (res.candidates.length === 0) {
          setStatusMessage(null);
          setFlightNotFound(true);
          setNoticeMessage(
            res.notice || `未查到航班「${flightNo}」，可切换至「起降机场」手动绘制。`,
          );
          return;
        }

        const cand = res.candidates[0];
        const built = await buildFlightLegFromAirports({
          airports: cand.stops,
          flightCode: cand.flight_code,
          airlineName: cand.airline_name || res.airline_name,
          date: reqDate,
          profile: flightProfile === 'recorded' ? 'great_circle_smooth' : flightProfile,
          flightCandidates: res.candidates,
          isInternational: cand.is_international,
          noticeMessage: res.notice,
        });

        setLegs((prev) => [...prev, built.leg]);
        setActiveLegId(built.leg.id);
        setPast([]);
        setFuture([]);
        setPickingStopIndex(null);
        setTrackNameDirty(false);
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setNoticeMessage(res.notice);
        setStatusMessage(
          `已加入总图：${built.leg.title}（${built.totalKm.toFixed(0)} km${built.dateline ? '，跨日界线已自动适配' : ''}）`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '航班查询失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [buildFlightLegFromAirports, flightProfile],
  );

  const handleSelectFlightCandidate = useCallback(
    async (candidate: FlightCandidate) => {
      const current = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!current || current.transport !== 'flight') return;
      setLoading(true);
      setErrorMessage(null);
      try {
        const built = await buildFlightLegFromAirports({
          airports: candidate.stops,
          flightCode: candidate.flight_code,
          airlineName: candidate.airline_name,
          date: current.date,
          profile: current.flightProfile || 'great_circle_smooth',
          flightCandidates: current.flightCandidates,
          isInternational: candidate.is_international,
          noticeMessage: current.noticeMessage,
          color: current.color,
          existingId: current.id,
        });
        setLegs((prev) => prev.map((l) => (l.id === current.id ? built.leg : l)));
        setPast([]);
        setFuture([]);
        setTrackNameDirty(false);
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setStatusMessage(`已切换至航路：${built.leg.title}（${built.totalKm.toFixed(0)} km）`);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '切换航路失败');
      } finally {
        setLoading(false);
      }
    },
    [buildFlightLegFromAirports],
  );

  const handleBuildAirportFlight = useCallback(
    async (
      airports: AirportResult[],
      flightCode: string,
      reqDate: string,
      profile: FlightProfile,
    ) => {
      if (airports.length < 2) return;
      setLoading(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      setFlightNotFound(false);
      setLastDownloadedFile(null);
      setStatusMessage('正在生成大圆航线…');
      try {
        const built = await buildFlightLegFromAirports({
          airports,
          flightCode,
          date: reqDate,
          profile: profile === 'recorded' ? 'great_circle_smooth' : profile,
        });
        setLegs((prev) => [...prev, built.leg]);
        setActiveLegId(built.leg.id);
        setPast([]);
        setFuture([]);
        setPickingStopIndex(null);
        setTrackNameDirty(false);
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setStatusMessage(
          `已加入航线：${built.leg.title}（${built.totalKm.toFixed(0)} km${built.dateline ? '，跨日界线已自动适配' : ''}）`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '航线生成失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [buildFlightLegFromAirports],
  );

  const processOneFlightBatchItem = useCallback(
    async (item: FlightBatchItemState): Promise<string | null> => {
      setFlightBatchItems((prev) =>
        prev.map((x) => (x.id === item.id ? { ...x, status: 'loading', message: '解析中…' } : x)),
      );
      try {
        let airports: AirportResult[] = [];
        let flightCode = item.flightCode;
        let airlineName: string | undefined;
        let cands: FlightCandidate[] = [];
        let isIntl: boolean | undefined;

        if (item.airports.length >= 2) {
          const resolved: AirportResult[] = [];
          for (const tok of item.airports) {
            const hits = await searchAirports(tok, 5);
            if (hits.length === 0) {
              throw new Error(`未找到机场「${tok}」`);
            }
            resolved.push(hits[0]);
          }
          airports = resolved;
        } else if (item.flightCode) {
          const res = await searchFlight(item.flightCode);
          if (res.candidates.length === 0) {
            throw new Error(`航路库未收录 ${item.flightCode}`);
          }
          const cand = res.candidates[0];
          airports = cand.stops;
          flightCode = cand.flight_code;
          airlineName = cand.airline_name || res.airline_name;
          cands = res.candidates;
          isIntl = cand.is_international;
        } else {
          throw new Error('请填写航班号或至少 2 个机场');
        }

        const built = await buildFlightLegFromAirports({
          airports,
          flightCode,
          airlineName,
          date: item.date,
          profile: flightProfile === 'recorded' ? 'great_circle_smooth' : flightProfile,
          flightCandidates: cands,
          isInternational: isIntl,
        });

        setLegs((prev) => [...prev, built.leg]);
        setFlightBatchItems((prev) =>
          prev.map((x) =>
            x.id === item.id
              ? {
                  ...x,
                  status: 'done',
                  legId: built.leg.id,
                  message: `${built.leg.title} · ${built.totalKm.toFixed(0)} km`,
                }
              : x,
          ),
        );
        return built.leg.id;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '解析失败';
        setFlightBatchItems((prev) =>
          prev.map((x) => (x.id === item.id ? { ...x, status: 'error', message: msg } : x)),
        );
        return null;
      }
    },
    [buildFlightLegFromAirports, flightProfile],
  );

  const handleFlightBatchImport = useCallback(
    async (rawText: string) => {
      const parsed = parseFlightBatchLines(rawText, date);
      if (parsed.length === 0) {
        setErrorMessage('未解析出有效航班或机场对，请检查输入格式。');
        return;
      }
      const items: FlightBatchItemState[] = parsed.map((p) => ({
        id: makeId('fbatch'),
        rawLine: p.rawLine,
        flightCode: p.flightCode,
        airports: p.airports,
        date: p.date,
        status: 'pending',
      }));
      setFlightBatchItems(items);
      setFlightBatchRunning(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      setLastDownloadedFile(null);
      setStatusMessage(`正在批量解析 ${items.length} 条航线（2 路并发）…`);

      let cursor = 0;
      const createdIds: string[] = [];
      const worker = async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          const id = await processOneFlightBatchItem(items[idx]);
          if (id) createdIds.push(id);
        }
      };

      await Promise.all([worker(), worker()]);
      setFlightBatchRunning(false);
      setTrackNameDirty(false);

      if (createdIds.length > 0) {
        if (!activeLegIdRef.current) setActiveLegId(createdIds[0]);
        setFitScope('all');
        setFitVersion((v) => v + 1);
      }

      const failCount = items.length - createdIds.length;
      setStatusMessage(
        `航班批量处理完成：成功 ${createdIds.length}/${items.length} 条${failCount > 0 ? `，失败 ${failCount} 条（可重试）` : ''}。`,
      );
    },
    [date, processOneFlightBatchItem],
  );

  const handleRetryFlightBatchItem = useCallback(
    async (itemId: string) => {
      const item = flightBatchItems.find((x) => x.id === itemId);
      if (!item) return;
      setFlightBatchRunning(true);
      const id = await processOneFlightBatchItem(item);
      setFlightBatchRunning(false);
      if (id) {
        if (!activeLegIdRef.current) setActiveLegId(id);
        setFitScope('all');
        setFitVersion((v) => v + 1);
      }
    },
    [flightBatchItems, processOneFlightBatchItem],
  );

  const handleImportFlightTrackFile = useCallback(
    async (file: File, reqDate: string) => {
      setLoading(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      setLastDownloadedFile(null);
      setStatusMessage(`正在解析航迹文件 ${file.name}…`);
      try {
        const text = await file.text();
        const res = await parseFlightTrackFile(file.name, text);
        const startStop: StopInfo = res.origin_airport
          ? airportToStopInfo(res.origin_airport, 0)
          : {
              station_no: '01',
              station_name: '起点',
              arrive_time: '----',
              start_time: '----',
              stopover_time: '----',
              day_offset: 0,
              lat: res.coordinates[0][0],
              lon: res.coordinates[0][1],
              telecode: null,
              coord_source: 'manual',
            };
        const endCoord = res.coordinates[res.coordinates.length - 1];
        const endStop: StopInfo = res.destination_airport
          ? airportToStopInfo(res.destination_airport, 1)
          : {
              station_no: '02',
              station_name: '终点',
              arrive_time: '----',
              start_time: '----',
              stopover_time: '----',
              day_offset: 0,
              lat: endCoord[0],
              lon: endCoord[1],
              telecode: null,
              coord_source: 'manual',
            };

        const stops = [startStop, endStop];
        const baseName = file.name.replace(/\.[^.]+$/, '');
        const seg: SegmentState = {
          id: 'fseg-rec-0',
          from_index: 0,
          to_index: 1,
          from_name: startStop.station_name,
          to_name: endStop.station_name,
          from_iata: startStop.iata,
          to_iata: endStop.iata,
          coordinates: res.coordinates,
          distance_m: res.distance_m,
          estimated_minutes: res.estimated_minutes,
          profile: 'manual',
          actual_profile: 'manual',
          flightProfile: 'recorded',
          status: 'recorded',
          crosses_antimeridian: res.crosses_antimeridian,
          warning: res.warning,
          viaPoints: [],
          routing: false,
        };

        const title =
          startStop.iata && endStop.iata
            ? `${baseName} ${startStop.iata}→${endStop.iata}`
            : baseName;

        const leg: TripLeg = {
          id: makeId('fleg'),
          transport: 'flight',
          title,
          trainCode: baseName,
          trainNo: null,
          date: reqDate,
          matchedDate: reqDate,
          color: nextColor(),
          visible: true,
          profilePreference: 'auto',
          trainSuggestedProfile: 'manual',
          stops,
          segments: [seg],
          boardingIndex: 0,
          alightingIndex: 1,
          candidates: [],
          noticeMessage: res.warning,
          initialSnapshot: cloneSnapshot(stops, [seg]),
          flightProfile: 'recorded',
          isInternational: isInternationalStops(stops),
          crossesAntimeridian: res.crosses_antimeridian,
        };

        setLegs((prev) => [...prev, leg]);
        setActiveLegId(leg.id);
        setPast([]);
        setFuture([]);
        setTrackNameDirty(false);
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setNoticeMessage(res.warning);
        setStatusMessage(
          `已导入实飞航迹（${res.detected_format.toUpperCase()}）：${res.cleaned_point_count} 点，${(res.distance_m / 1000).toFixed(0)} km`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '导入航迹失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [nextColor],
  );

  const rerouteOneSegment = useCallback(
    async (
      legId: string,
      segId: string,
      viaPoints: Coord[],
      profile: RouteProfile,
      customStops?: StopInfo[],
      flightProfileOverride?: FlightProfile,
    ) => {
      const leg = legsRef.current.find((l) => l.id === legId);
      if (!leg) return;
      const currentStops = customStops || leg.stops;
      const seg = leg.segments.find((s) => s.id === segId);
      if (!seg) return;
      const a = currentStops[seg.from_index];
      const b = currentStops[seg.to_index];
      if (!a || !b || a.lat === null || a.lon === null || b.lat === null || b.lon === null) {
        return;
      }

      const tokenKey = `${legId}::${segId}`;
      const token = (segReqTokensRef.current.get(tokenKey) || 0) + 1;
      segReqTokensRef.current.set(tokenKey, token);

      const points: Coord[] = [[a.lat, a.lon], ...viaPoints, [b.lat, b.lon]];
      const durationMinutes = computeSegmentDurationMinutes(a, b);
      setLegs((prev) =>
        prev.map((l) =>
          l.id === legId
            ? {
                ...l,
                segments: l.segments.map((s) =>
                  s.id === segId ? { ...s, viaPoints, profile, routing: true } : s,
                ),
              }
            : l,
        ),
      );

      if (leg.transport === 'flight') {
        const effFProf: FlightProfile =
          flightProfileOverride ||
          (seg.flightProfile === 'recorded' && viaPoints.length > 0
            ? 'great_circle_smooth'
            : seg.flightProfile || leg.flightProfile || 'great_circle_smooth');
        try {
          const res = await routeFlightSegment(points, effFProf);
          if (segReqTokensRef.current.get(tokenKey) !== token) return;
          setLegs((prev) =>
            prev.map((l) => {
              if (l.id !== legId) return l;
              const nextSegs = l.segments.map((s) =>
                s.id === segId
                  ? {
                      ...s,
                      viaPoints,
                      flightProfile: res.actual_profile,
                      coordinates: res.coordinates,
                      distance_m: res.distance_m,
                      estimated_minutes: res.estimated_minutes,
                      status: res.status,
                      crosses_antimeridian: res.crosses_antimeridian,
                      warning: res.warning,
                      routing: false,
                    }
                  : s,
              );
              return {
                ...l,
                segments: nextSegs,
                crossesAntimeridian: nextSegs.some((s) => s.crosses_antimeridian),
              };
            }),
          );
        } catch (err) {
          if (segReqTokensRef.current.get(tokenKey) !== token) return;
          setLegs((prev) =>
            prev.map((l) =>
              l.id === legId
                ? {
                    ...l,
                    segments: l.segments.map((s) =>
                      s.id === segId
                        ? {
                            ...s,
                            routing: false,
                            warning: err instanceof Error ? err.message : '航段重算失败',
                          }
                        : s,
                    ),
                  }
                : l,
            ),
          );
        }
        return;
      }

      try {
        const res = await routeSegment(points, profile, durationMinutes);
        if (segReqTokensRef.current.get(tokenKey) !== token) return;
        setLegs((prev) =>
          prev.map((l) =>
            l.id === legId
              ? {
                  ...l,
                  segments: l.segments.map((s) =>
                    s.id === segId
                      ? {
                          ...s,
                          viaPoints,
                          profile,
                          actual_profile: res.actual_profile,
                          coordinates: res.coordinates,
                          distance_m: res.distance_m,
                          status: res.status,
                          warning: res.warning,
                          routing: false,
                        }
                      : s,
                  ),
                }
              : l,
          ),
        );
      } catch (err) {
        if (segReqTokensRef.current.get(tokenKey) !== token) return;
        setLegs((prev) =>
          prev.map((l) =>
            l.id === legId
              ? {
                  ...l,
                  segments: l.segments.map((s) =>
                    s.id === segId
                      ? {
                          ...s,
                          routing: false,
                          status: 'straight_fallback',
                          warning: err instanceof Error ? err.message : '区间重算失败',
                        }
                      : s,
                  ),
                }
              : l,
          ),
        );
      }
    },
    [],
  );

  const handleFlightProfileChange = useCallback(
    async (nextProfile: FlightProfile) => {
      setFlightProfile(nextProfile);
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!leg || leg.transport !== 'flight') return;
      const editable = leg.segments.filter(
        (s) =>
          s.flightProfile !== 'recorded' &&
          s.from_index >= leg.boardingIndex &&
          s.to_index <= leg.alightingIndex,
      );
      if (editable.length === 0) return;
      pushHistory();
      updateActiveLeg((l) => ({ ...l, flightProfile: nextProfile }));
      await Promise.all(
        editable.map((seg) =>
          rerouteOneSegment(leg.id, seg.id, seg.viaPoints, seg.profile, undefined, nextProfile),
        ),
      );
    },
    [pushHistory, updateActiveLeg, rerouteOneSegment],
  );

  const handleFlightSegmentProfileChange = useCallback(
    (segId: string, profile: FlightProfile) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      const seg = leg?.segments.find((s) => s.id === segId);
      if (!leg || !seg || leg.transport !== 'flight') return;
      pushHistory();
      rerouteOneSegment(leg.id, segId, seg.viaPoints, seg.profile, undefined, profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const ensureSegmentsForRange = useCallback(
    async (legId: string, nextB: number, nextA: number) => {
      const leg = legsRef.current.find((l) => l.id === legId);
      if (!leg || nextA <= nextB || leg.stops.length < 2) return;

      const existingKeys = new Set(leg.segments.map((s) => `${s.from_index}-${s.to_index}`));
      const validPairs: Array<{ idxA: number; idxB: number }> = [];
      let lastValidIdx: number | null = null;
      for (let i = nextB; i <= nextA; i++) {
        const st = leg.stops[i];
        if (!st || st.lat === null || st.lon === null) continue;
        if (lastValidIdx !== null) {
          if (!existingKeys.has(`${lastValidIdx}-${i}`)) {
            validPairs.push({ idxA: lastValidIdx, idxB: i });
          }
        }
        lastValidIdx = i;
      }

      if (validPairs.length === 0) {
        setFitScope('active');
        setFitVersion((v) => v + 1);
        return;
      }

      const runs: Array<number[]> = [];
      for (const pair of validPairs) {
        const lastRun = runs[runs.length - 1];
        if (lastRun && lastRun[lastRun.length - 1] === pair.idxA) {
          lastRun.push(pair.idxB);
        } else {
          runs.push([pair.idxA, pair.idxB]);
        }
      }

      const effProf: RouteProfile =
        leg.profilePreference === 'auto' ? leg.trainSuggestedProfile : leg.profilePreference;

      setLoading(true);
      setStatusMessage(`正在按需补全 ${validPairs.length} 个新选区间的铁路轨迹…`);
      try {
        const added: SegmentState[] = [];
        let updatedStops = leg.stops;
        const anchoredIndices = new Set<number>();
        leg.segments.forEach((s) => {
          anchoredIndices.add(s.from_index);
          anchoredIndices.add(s.to_index);
        });

        for (const runIndices of runs) {
          const runStops = runIndices.map((idx) =>
            anchoredIndices.has(idx)
              ? { ...updatedStops[idx], coord_source: 'manual' as const }
              : updatedStops[idx],
          );
          const firstIdx = runIndices[0];
          const lastIdx = runIndices[runIndices.length - 1];
          const prevCtx = firstIdx > 0 ? updatedStops[firstIdx - 1] : null;
          const nextCtx = lastIdx < updatedStops.length - 1 ? updatedStops[lastIdx + 1] : null;
          const res = await routeTrain(runStops, effProf, {
            prevStop: prevCtx,
            nextStop: nextCtx,
          });

          if (res.snapped_stops && res.snapped_stops.length === runIndices.length) {
            const safeIndices: number[] = [];
            const safeCoords: Array<Coord | null> = [];
            runIndices.forEach((idx, k) => {
              if (!anchoredIndices.has(idx)) {
                safeIndices.push(idx);
                safeCoords.push(res.snapped_stops![k]);
              }
            });
            updatedStops = applySnappedStops(updatedStops, safeIndices, safeCoords);
          }

          res.segments.forEach((seg) => {
            added.push({
              ...seg,
              from_index: runIndices[seg.from_index],
              to_index: runIndices[seg.to_index],
              viaPoints: [],
              routing: false,
            });
          });
        }

        setLegs((prev) =>
          prev.map((l) => {
            if (l.id !== legId) return l;
            const mergedMap = new Map<string, SegmentState>();
            l.segments.forEach((s) => mergedMap.set(`${s.from_index}-${s.to_index}`, s));
            added.forEach((s) => {
              const key = `${s.from_index}-${s.to_index}`;
              if (!mergedMap.has(key)) mergedMap.set(key, s);
            });
            return {
              ...l,
              stops: updatedStops,
              segments: Array.from(mergedMap.values()).sort(
                (a, b) => a.from_index - b.from_index || a.to_index - b.to_index,
              ),
            };
          }),
        );
        setFitScope('active');
        setFitVersion((v) => v + 1);
        setStatusMessage(
          `已更新乘车区间：${updatedStops[nextB]?.station_name} → ${updatedStops[nextA]?.station_name}`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '补全区间轨迹失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const handleProfilePreferenceChange = useCallback(
    async (nextPref: ProfilePreference) => {
      setProfilePreference(nextPref);
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!leg) return;

      const nextEffective: RouteProfile =
        nextPref === 'auto' ? leg.trainSuggestedProfile : nextPref;

      const currentActive = leg.segments.filter(
        (seg) => seg.from_index >= leg.boardingIndex && seg.to_index <= leg.alightingIndex,
      );
      updateActiveLeg((l) => ({ ...l, profilePreference: nextPref }));
      if (currentActive.length === 0) return;

      pushHistory();
      setStatusMessage(`正在将 ${leg.title} 切换为「${PROFILE_LABELS[nextEffective]}」…`);
      await Promise.all(
        currentActive.map((seg) =>
          rerouteOneSegment(leg.id, seg.id, seg.viaPoints, nextEffective),
        ),
      );
      setStatusMessage(`已将 ${leg.title} 切换为「${PROFILE_LABELS[nextEffective]}」`);
    },
    [updateActiveLeg, pushHistory, rerouteOneSegment],
  );

  const handleInsertViaPoint = useCallback(
    (segId: string, viaPoints: Coord[]) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      const seg = leg?.segments.find((s) => s.id === segId);
      if (!leg || !seg) return;
      pushHistory();
      rerouteOneSegment(leg.id, segId, viaPoints, seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleMoveViaPoint = useCallback(
    (segId: string, viaIdx: number, coord: Coord) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      const seg = leg?.segments.find((s) => s.id === segId);
      if (!leg || !seg) return;
      pushHistory();
      const nextVias = seg.viaPoints.map((v, i) => (i === viaIdx ? coord : v));
      rerouteOneSegment(leg.id, segId, nextVias, seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleRemoveViaPoint = useCallback(
    (segId: string, viaIdx: number) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      const seg = leg?.segments.find((s) => s.id === segId);
      if (!leg || !seg) return;
      pushHistory();
      const nextVias = seg.viaPoints.filter((_, i) => i !== viaIdx);
      rerouteOneSegment(leg.id, segId, nextVias, seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleSegmentProfileChange = useCallback(
    (segId: string, profile: RouteProfile) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      const seg = leg?.segments.find((s) => s.id === segId);
      if (!leg || !seg) return;
      pushHistory();
      rerouteOneSegment(leg.id, segId, seg.viaPoints, profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleClearSegmentViaPoints = useCallback(
    (segId: string) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      const seg = leg?.segments.find((s) => s.id === segId);
      if (!leg || !seg || seg.viaPoints.length === 0) return;
      pushHistory();
      rerouteOneSegment(leg.id, segId, [], seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const applyNewStopCoordinate = useCallback(
    async (stopIdx: number, coord: Coord) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!leg) return;
      pushHistory();
      const nextStops = leg.stops.map((s, idx) =>
        idx === stopIdx
          ? { ...s, lat: coord[0], lon: coord[1], coord_source: 'manual' as const }
          : s,
      );
      updateActiveLeg((l) => ({ ...l, stops: nextStops }));
      setPickingStopIndex(null);

      const affected = leg.segments.filter(
        (seg) => seg.from_index === stopIdx || seg.to_index === stopIdx,
      );
      if (affected.length > 0) {
        await Promise.all(
          affected.map((seg) =>
            rerouteOneSegment(leg.id, seg.id, seg.viaPoints, seg.profile, nextStops),
          ),
        );
      } else {
        try {
          const sliceStops = nextStops.slice(leg.boardingIndex, leg.alightingIndex + 1);
          const prevCtx = leg.boardingIndex > 0 ? nextStops[leg.boardingIndex - 1] : null;
          const nextCtx =
            leg.alightingIndex < nextStops.length - 1 ? nextStops[leg.alightingIndex + 1] : null;
          const effProf: RouteProfile =
            leg.profilePreference === 'auto' ? leg.trainSuggestedProfile : leg.profilePreference;
          const routeRes = await routeTrain(sliceStops, effProf, {
            prevStop: prevCtx,
            nextStop: nextCtx,
          });
          const sliceIndices = sliceStops.map((_, i) => leg.boardingIndex + i);
          const syncedStops = applySnappedStops(nextStops, sliceIndices, routeRes.snapped_stops);
          updateActiveLeg((l) => ({
            ...l,
            stops: syncedStops,
            segments: routeRes.segments.map((s) => ({
              ...s,
              from_index: s.from_index + leg.boardingIndex,
              to_index: s.to_index + leg.boardingIndex,
              viaPoints: [],
              routing: false,
            })),
          }));
        } catch (err) {
          setErrorMessage(err instanceof Error ? err.message : '重新连通铁路失败');
        }
      }
    },
    [pushHistory, updateActiveLeg, rerouteOneSegment],
  );

  const handlePickStopCoord = useCallback(
    (stopIdx: number, coord: Coord) => {
      if (stopIdx < 0) {
        setPickingStopIndex(null);
        return;
      }
      applyNewStopCoordinate(stopIdx, coord);
    },
    [applyNewStopCoordinate],
  );

  const handleMoveStop = useCallback(
    (stopIdx: number, coord: Coord) => {
      applyNewStopCoordinate(stopIdx, coord);
    },
    [applyNewStopCoordinate],
  );

  const handleUndo = useCallback(() => {
    const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
    if (!leg) return;
    setPast((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      const currentSnap = cloneSnapshot(leg.stops, leg.segments);
      setFuture((f) => [...f, currentSnap]);
      updateActiveLeg((l) => ({ ...l, stops: target.stops, segments: target.segments }));
      return prev.slice(0, -1);
    });
  }, [updateActiveLeg]);

  const handleRedo = useCallback(() => {
    const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
    if (!leg) return;
    setFuture((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      const currentSnap = cloneSnapshot(leg.stops, leg.segments);
      setPast((p) => [...p, currentSnap]);
      updateActiveLeg((l) => ({ ...l, stops: target.stops, segments: target.segments }));
      return prev.slice(0, -1);
    });
  }, [updateActiveLeg]);

  const handleResetEdits = useCallback(() => {
    const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
    if (!leg || !leg.initialSnapshot) return;
    pushHistory();
    const restored = cloneSnapshot(leg.initialSnapshot.stops, leg.initialSnapshot.segments);
    updateActiveLeg((l) => ({ ...l, stops: restored.stops, segments: restored.segments }));
    setFitScope('active');
    setFitVersion((v) => v + 1);
  }, [pushHistory, updateActiveLeg]);

  const handleBoardingChange = useCallback(
    (idx: number) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!leg) return;
      const nextAlight =
        idx >= leg.alightingIndex ? Math.min(leg.stops.length - 1, idx + 1) : leg.alightingIndex;
      updateActiveLeg((l) => ({
        ...l,
        boardingIndex: idx,
        alightingIndex: nextAlight,
        title:
          l.transport === 'flight'
            ? buildFlightLegTitle(l.trainCode, l.stops, idx, nextAlight)
            : buildLegTitle(l.trainCode, l.stops, idx, nextAlight),
      }));
      if (leg.transport === 'train') {
        ensureSegmentsForRange(leg.id, idx, nextAlight);
      } else {
        setFitScope('active');
        setFitVersion((v) => v + 1);
      }
    },
    [updateActiveLeg, ensureSegmentsForRange],
  );

  const handleAlightingChange = useCallback(
    (idx: number) => {
      const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
      if (!leg || idx <= leg.boardingIndex) return;
      updateActiveLeg((l) => ({
        ...l,
        alightingIndex: idx,
        title:
          l.transport === 'flight'
            ? buildFlightLegTitle(l.trainCode, l.stops, l.boardingIndex, idx)
            : buildLegTitle(l.trainCode, l.stops, l.boardingIndex, idx),
      }));
      if (leg.transport === 'train') {
        ensureSegmentsForRange(leg.id, leg.boardingIndex, idx);
      } else {
        setFitScope('active');
        setFitVersion((v) => v + 1);
      }
    },
    [updateActiveLeg, ensureSegmentsForRange],
  );

  const handleResetFullRange = useCallback(() => {
    const leg = legsRef.current.find((l) => l.id === activeLegIdRef.current);
    if (!leg) return;
    const lastIdx = Math.max(0, leg.stops.length - 1);
    updateActiveLeg((l) => ({
      ...l,
      boardingIndex: 0,
      alightingIndex: lastIdx,
      title:
        l.transport === 'flight'
          ? buildFlightLegTitle(l.trainCode, l.stops, 0, lastIdx)
          : buildLegTitle(l.trainCode, l.stops, 0, lastIdx),
    }));
    if (leg.transport === 'train') {
      ensureSegmentsForRange(leg.id, 0, lastIdx);
    } else {
      setFitScope('active');
      setFitVersion((v) => v + 1);
    }
  }, [updateActiveLeg, ensureSegmentsForRange]);

  const handleDateChange = useCallback(
    (nextDate: string) => {
      setDate(nextDate);
      if (activeLegIdRef.current) {
        updateActiveLeg((l) => ({ ...l, date: nextDate }));
      }
    },
    [updateActiveLeg],
  );

  const handleSelectLeg = useCallback((legId: string) => {
    const target = legsRef.current.find((l) => l.id === legId);
    if (!target) return;
    setActiveLegId(legId);
    setActiveTransport(target.transport);
    setPast([]);
    setFuture([]);
    setPickingStopIndex(null);
    setNoticeMessage(target.noticeMessage);
    setFitScope('active');
    setFitVersion((v) => v + 1);
  }, []);

  const handleToggleLegVisible = useCallback((legId: string) => {
    setLegs((prev) => prev.map((l) => (l.id === legId ? { ...l, visible: !l.visible } : l)));
  }, []);

  const handleRemoveLeg = useCallback((legId: string) => {
    setLegs((prev) => {
      const remaining = prev.filter((l) => l.id !== legId);
      if (activeLegIdRef.current === legId) {
        setActiveLegId(remaining.length > 0 ? remaining[0].id : null);
        setPast([]);
        setFuture([]);
        setPickingStopIndex(null);
      }
      return remaining;
    });
  }, []);

  const handleClearAllLegs = useCallback(() => {
    setLegs([]);
    setActiveLegId(null);
    setPast([]);
    setFuture([]);
    setPickingStopIndex(null);
    setPreview(null);
    setTrackNameDirty(false);
    setLastDownloadedFile(null);
    setStatusMessage('已清空全部行程。');
  }, []);

  const handleFitAllLegs = useCallback(() => {
    setFitScope('all');
    setFitVersion((v) => v + 1);
  }, []);

  const handleExportDraftJson = useCallback(() => {
    const content = serializeLegsForStorage(legsRef.current);
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fogremover_draft_${todayIso()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    setStatusMessage('已导出行程草稿 JSON（可在下次导入恢复全部微调）。');
  }, []);

  const handleImportDraftJson = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        const items = Array.isArray(parsed) ? parsed : parsed?.legs;
        if (!Array.isArray(items) || items.length === 0) {
          throw new Error('草稿文件中没有有效行程。');
        }
        const restored: TripLeg[] = items
          .filter((l: unknown): l is TripLeg => {
            if (!l || typeof l !== 'object') return false;
            const obj = l as Record<string, unknown>;
            return typeof obj.id === 'string' && Array.isArray(obj.stops) && Array.isArray(obj.segments);
          })
          .map((l, idx) => ({
            ...l,
            id: makeId('leg'),
            transport: l.transport === 'flight' ? 'flight' : 'train',
            color: l.color || LEG_COLORS[idx % LEG_COLORS.length],
            visible: l.visible !== false,
            segments: l.segments.map((s) => ({ ...s, routing: false })),
            initialSnapshot: cloneSnapshot(l.stops, l.segments),
          }));
        if (restored.length === 0) throw new Error('草稿格式不正确。');
        setLegs(restored);
        setActiveLegId(restored[0].id);
        setPast([]);
        setFuture([]);
        setTrackNameDirty(false);
        setFitScope('all');
        setFitVersion((v) => v + 1);
        setErrorMessage(null);
        setStatusMessage(`已从草稿导入 ${restored.length} 趟行程。`);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '导入草稿 JSON 失败');
      }
    };
    reader.readAsText(file, 'utf-8');
  }, []);

  const visibleExportTracks = useMemo<ExportTrackInput[]>(() => {
    const tracks: ExportTrackInput[] = [];
    for (const leg of legs) {
      if (!leg.visible) continue;
      const validSegs = leg.segments.filter(
        (s) =>
          s.from_index >= leg.boardingIndex &&
          s.to_index <= leg.alightingIndex &&
          s.coordinates.length >= 2,
      );
      if (validSegs.length === 0) continue;
      const effProf: RouteProfile =
        leg.profilePreference === 'auto' ? leg.trainSuggestedProfile : leg.profilePreference;
      tracks.push({
        name: leg.title,
        date: leg.date,
        transport: leg.transport,
        default_speed_kmh: leg.transport === 'flight' ? 850 : speedForProfile(effProf),
        segments: validSegs.map((seg) => {
          const fromStop = leg.stops[seg.from_index];
          const toStop = leg.stops[seg.to_index];
          return {
            name: `${seg.from_name}-${seg.to_name}`,
            coordinates: seg.coordinates,
            start_time: fromStop?.start_time,
            start_day_offset: fromStop?.day_offset ?? 0,
            arrive_time: toStop?.arrive_time,
            arrive_day_offset: toStop?.day_offset ?? 0,
          };
        }),
      });
    }
    return tracks;
  }, [legs]);

  const buildExportRequest = useCallback((): ExportRequest | null => {
    if (visibleExportTracks.length === 0) return null;
    const defaultName = buildDefaultTrackNameForLegs(legs, date);
    return {
      name: trackName.trim() || defaultName,
      format: exportFormat,
      date,
      max_gap_meters: maxGapMeters,
      include_timestamps: includeTimestamps,
      default_speed_kmh: speedForProfile(activeEffectiveProfile),
      tracks: visibleExportTracks,
    };
  }, [
    visibleExportTracks,
    legs,
    date,
    trackName,
    exportFormat,
    maxGapMeters,
    includeTimestamps,
    activeEffectiveProfile,
  ]);

  useEffect(() => {
    const req = buildExportRequest();
    if (!req) {
      setPreview(null);
      return;
    }
    const timer = window.setTimeout(async () => {
      setPreviewLoading(true);
      try {
        const res = await previewExport(req);
        setPreview(res);
      } catch {
        // Ignore transient preview errors while dragging
      } finally {
        setPreviewLoading(false);
      }
    }, 240);
    return () => window.clearTimeout(timer);
  }, [buildExportRequest]);

  const handleExport = useCallback(async () => {
    const req = buildExportRequest();
    if (!req) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const filename = await downloadTrackFile(req);
      setLastDownloadedFile(filename);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '生成轨迹文件失败');
    } finally {
      setExporting(false);
    }
  }, [buildExportRequest]);

  return (
    <main className="app-shell">
      <aside className="sidebar" aria-label="路线查询与导出控制面板">
        {activeTransport === 'train' ? (
          <TrainSearchPanel
            activeTransport={activeTransport}
            onTransportChange={setActiveTransport}
            mode={mode}
            onModeChange={setMode}
            date={activeLeg ? activeLeg.date : date}
            onDateChange={handleDateChange}
            profilePreference={displayedProfilePreference}
            onProfilePreferenceChange={handleProfilePreferenceChange}
            effectiveProfile={activeEffectiveProfile}
            onSearchTrain={handleSearchTrain}
            onSelectCandidate={handleSelectCandidate}
            candidates={activeLeg?.transport === 'train' ? activeLeg.candidates : []}
            matchedDate={activeLeg?.matchedDate || null}
            selectedTrainNo={activeLeg?.trainNo || null}
            batchItems={batchItems}
            batchRunning={batchRunning}
            onBatchImport={handleBatchImport}
            onRetryBatchItem={handleRetryBatchItem}
            manualDraftStops={manualDraftStops}
            onAddManualStop={handleAddManualStop}
            onRemoveManualStop={handleRemoveManualStop}
            onMoveManualStop={handleMoveManualStop}
            onBuildManualRoute={handleBuildManualRoute}
            loading={loading}
            statusMessage={statusMessage}
            noticeMessage={noticeMessage}
            errorMessage={errorMessage}
          />
        ) : (
          <FlightSearchPanel
            activeTransport={activeTransport}
            onTransportChange={setActiveTransport}
            mode={flightMode}
            onModeChange={setFlightMode}
            date={activeLeg ? activeLeg.date : date}
            onDateChange={handleDateChange}
            flightProfile={flightProfile}
            onFlightProfileChange={handleFlightProfileChange}
            onSearchFlight={handleSearchFlight}
            onSelectCandidate={handleSelectFlightCandidate}
            candidates={activeLeg?.transport === 'flight' ? activeLeg.flightCandidates || [] : []}
            onBuildAirportFlight={handleBuildAirportFlight}
            batchItems={flightBatchItems}
            batchRunning={flightBatchRunning}
            onBatchImport={handleFlightBatchImport}
            onRetryBatchItem={handleRetryFlightBatchItem}
            onImportTrackFile={handleImportFlightTrackFile}
            loading={loading}
            statusMessage={statusMessage}
            noticeMessage={noticeMessage}
            errorMessage={errorMessage}
            showFallbackAirportButton={flightNotFound}
          />
        )}

        <TripBasketPanel
          legs={legs}
          activeLegId={activeLegId}
          onSelectLeg={handleSelectLeg}
          onToggleVisible={handleToggleLegVisible}
          onRemoveLeg={handleRemoveLeg}
          onClearAll={handleClearAllLegs}
          onFitAll={handleFitAllLegs}
          onExportDraftJson={handleExportDraftJson}
          onImportDraftJson={handleImportDraftJson}
        />

        {activeLeg && activeLeg.transport === 'train' && (
          <StopListPanel
            stops={activeLeg.stops}
            segments={activeLeg.segments}
            boardingIndex={activeLeg.boardingIndex}
            alightingIndex={activeLeg.alightingIndex}
            onBoardingChange={handleBoardingChange}
            onAlightingChange={handleAlightingChange}
            onResetFullRange={handleResetFullRange}
            onSegmentProfileChange={handleSegmentProfileChange}
            onClearSegmentViaPoints={handleClearSegmentViaPoints}
            onFocusSegment={setFocusSegmentId}
            pickingStopIndex={pickingStopIndex}
            onStartPickStopCoord={setPickingStopIndex}
          />
        )}

        {activeLeg && activeLeg.transport === 'flight' && (
          <FlightLegPanel
            airlineName={activeLeg.airlineName}
            isInternational={activeLeg.isInternational}
            crossesAntimeridian={activeLeg.crossesAntimeridian}
            stops={activeLeg.stops}
            segments={activeLeg.segments}
            boardingIndex={activeLeg.boardingIndex}
            alightingIndex={activeLeg.alightingIndex}
            onBoardingChange={handleBoardingChange}
            onAlightingChange={handleAlightingChange}
            onResetFullRange={handleResetFullRange}
            onSegmentProfileChange={handleFlightSegmentProfileChange}
            onClearSegmentViaPoints={handleClearSegmentViaPoints}
            onFocusSegment={setFocusSegmentId}
            pickingStopIndex={pickingStopIndex}
            onStartPickStopCoord={setPickingStopIndex}
          />
        )}

        <ExportPanel
          visibleLegCount={visibleExportTracks.length}
          trackName={trackName}
          onTrackNameChange={(name) => {
            setTrackName(name);
            setTrackNameDirty(true);
          }}
          format={exportFormat}
          onFormatChange={setExportFormat}
          maxGapMeters={maxGapMeters}
          onMaxGapChange={(gap) => {
            setMaxGapMeters(gap);
            setMaxGapDirty(true);
          }}
          includeTimestamps={includeTimestamps}
          onIncludeTimestampsChange={setIncludeTimestamps}
          preview={preview}
          previewLoading={previewLoading}
          exporting={exporting}
          hasActiveRoute={visibleExportTracks.length > 0}
          onExport={handleExport}
          lastDownloadedFile={lastDownloadedFile}
        />
      </aside>

      <section className="map-region" aria-label="卫星地图模拟区域">
        <MapView
          activeTransport={activeTransport}
          legs={legs}
          activeLegId={activeLegId}
          stops={activeLeg?.stops || []}
          segments={activeLeg?.segments || []}
          boardingIndex={activeLeg?.boardingIndex ?? 0}
          alightingIndex={activeLeg?.alightingIndex ?? 0}
          fitVersion={fitVersion}
          fitScope={fitScope}
          focusSegmentId={focusSegmentId}
          onFocusHandled={() => setFocusSegmentId(null)}
          onSelectLeg={handleSelectLeg}
          onFitAllLegs={handleFitAllLegs}
          pickingStopIndex={pickingStopIndex}
          onPickStopCoord={handlePickStopCoord}
          onInsertViaPoint={handleInsertViaPoint}
          onMoveViaPoint={handleMoveViaPoint}
          onRemoveViaPoint={handleRemoveViaPoint}
          onMoveStop={handleMoveStop}
          canUndo={past.length > 0}
          canRedo={future.length > 0}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onResetEdits={handleResetEdits}
        />
      </section>
    </main>
  );
}
