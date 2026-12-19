import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  downloadTrackFile,
  fetchTrainStops,
  previewExport,
  routeSegment,
  routeTrain,
  searchTrains,
} from './api';
import { ExportPanel } from './components/ExportPanel';
import { MapView } from './components/MapView';
import { StopListPanel } from './components/StopListPanel';
import { SearchMode, TrainSearchPanel } from './components/TrainSearchPanel';
import {
  Coord,
  ExportFormat,
  ExportPreviewResponse,
  ExportRequest,
  PROFILE_LABELS,
  ProfilePreference,
  RouteProfile,
  RouteSnapshot,
  SegmentState,
  StationResult,
  StopInfo,
  TrainCandidate,
} from './types';

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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
  // 1. Exact
  const exact = stops.findIndex((s) => stripZhan(s.station_name) === q);
  if (exact >= 0) return exact;
  // 2. Prefix
  const prefix = stops.findIndex((s) => stripZhan(s.station_name).startsWith(q));
  if (prefix >= 0) return prefix;
  // 3. Substring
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
  let diff = (stopB.day_offset * 1440 + endMin) - (stopA.day_offset * 1440 + startMin);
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

function buildDefaultTrackName(
  trainCode: string,
  stops: StopInfo[],
  boardingIndex: number,
  alightingIndex: number,
  date: string,
): string {
  const fromName = stops[boardingIndex]?.station_name || '';
  const toName = stops[alightingIndex]?.station_name || '';
  const prefix = trainCode ? `${trainCode} ` : '';
  if (fromName && toName) {
    return `${prefix}${fromName}-${toName} ${date}`.trim();
  }
  return `铁路轨迹 ${date}`;
}

export default function App() {
  const [mode, setMode] = useState<SearchMode>('train');
  const [date, setDate] = useState<string>(todayIso());
  const [profilePreference, setProfilePreference] = useState<ProfilePreference>('auto');
  const [trainSuggestedProfile, setTrainSuggestedProfile] = useState<RouteProfile>('all_tracks_1435');
  const effectiveProfile: RouteProfile =
    profilePreference === 'auto' ? trainSuggestedProfile : profilePreference;

  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [candidates, setCandidates] = useState<TrainCandidate[]>([]);
  const [matchedDate, setMatchedDate] = useState<string | null>(null);
  const [selectedTrainCode, setSelectedTrainCode] = useState<string>('');
  const [selectedTrainNo, setSelectedTrainNo] = useState<string | null>(null);
  const [pendingOriginQuery, setPendingOriginQuery] = useState<string>('');
  const [pendingDestQuery, setPendingDestQuery] = useState<string>('');

  const [manualDraftStops, setManualDraftStops] = useState<StationResult[]>([]);

  const [stops, setStops] = useState<StopInfo[]>([]);
  const [segments, setSegments] = useState<SegmentState[]>([]);
  const [initialSnapshot, setInitialSnapshot] = useState<RouteSnapshot | null>(null);
  const [past, setPast] = useState<RouteSnapshot[]>([]);
  const [future, setFuture] = useState<RouteSnapshot[]>([]);

  const [boardingIndex, setBoardingIndex] = useState(0);
  const [alightingIndex, setAlightingIndex] = useState(0);
  const [pickingStopIndex, setPickingStopIndex] = useState<number | null>(null);

  const [fitVersion, setFitVersion] = useState(0);
  const [focusSegmentId, setFocusSegmentId] = useState<string | null>(null);

  const [trackName, setTrackName] = useState('');
  const [exportFormat, setExportFormat] = useState<ExportFormat>('gpx');
  const [maxGapMeters, setMaxGapMeters] = useState(300);
  const [includeTimestamps, setIncludeTimestamps] = useState(true);
  const [preview, setPreview] = useState<ExportPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastDownloadedFile, setLastDownloadedFile] = useState<string | null>(null);

  // Refs for latest state inside async callbacks
  const stopsRef = useRef<StopInfo[]>(stops);
  const segmentsRef = useRef<SegmentState[]>(segments);
  stopsRef.current = stops;
  segmentsRef.current = segments;

  // Monotonic token per segment to prevent stale async reroutes from overwriting newer edits
  const segReqTokensRef = useRef<Map<string, number>>(new Map());

  const pushHistory = useCallback(() => {
    const snap = cloneSnapshot(stopsRef.current, segmentsRef.current);
    setPast((prev) => [...prev.slice(-29), snap]);
    setFuture([]);
  }, []);

  const rebuildExportName = useCallback(
    (code: string, stopList: StopInfo[], bIdx: number, aIdx: number, d: string) => {
      setTrackName(buildDefaultTrackName(code, stopList, bIdx, aIdx, d));
    },
    [],
  );

  const loadCandidateStopsAndRoute = useCallback(
    async (
      candidate: TrainCandidate,
      timetableDateIso: string,
      userTripDateIso: string,
      preferredProfile?: RouteProfile,
      originQuery?: string,
      destQuery?: string,
      baseNotice?: string | null,
    ) => {
      setSelectedTrainNo(candidate.train_no);
      setSelectedTrainCode(candidate.train_code);
      setLoading(true);
      setErrorMessage(null);
      setLastDownloadedFile(null);
      setStatusMessage(`正在获取 ${candidate.train_code} 经停站与铁路轨迹…`);

      try {
        const stopRes = await fetchTrainStops({
          train_no: candidate.train_no,
          train_code: candidate.train_code,
          from_station: candidate.from_station,
          to_station: candidate.to_station,
          date: timetableDateIso,
        });

        const notices: string[] = [];
        if (baseNotice) notices.push(baseNotice);

        const fullStops = stopRes.stops;
        let bIdx = 0;
        let aIdx = Math.max(0, fullStops.length - 1);

        const oq = (originQuery || '').trim();
        const dq = (destQuery || '').trim();
        if (oq || dq) {
          const foundB = oq ? matchStopIndex(fullStops, oq) : 0;
          const foundA = dq ? matchStopIndex(fullStops, dq) : fullStops.length - 1;
          if (oq && foundB < 0) {
            notices.push(`未在 ${stopRes.train_code} 停站中找到出发地「${oq}」，已默认显示全线，请在下方重新选择。`);
          } else if (dq && foundA < 0) {
            notices.push(`未在 ${stopRes.train_code} 停站中找到目的地「${dq}」，已默认显示全线，请在下方重新选择。`);
          } else if (foundB >= foundA) {
            notices.push(`出发地「${fullStops[foundB].station_name}」不在目的地「${fullStops[foundA].station_name}」之前，已默认显示全线。`);
          } else {
            bIdx = foundB;
            aIdx = foundA;
          }
        }

        const suggested = stopRes.suggested_profile;
        setTrainSuggestedProfile(suggested);
        const prof: RouteProfile =
          preferredProfile ||
          (profilePreference === 'auto' ? suggested : profilePreference);
        setStops(fullStops);
        setBoardingIndex(bIdx);
        setAlightingIndex(aIdx);
        setPickingStopIndex(null);

        const sliceStops = fullStops.slice(bIdx, aIdx + 1);
        const prevCtx = bIdx > 0 ? fullStops[bIdx - 1] : null;
        const nextCtx = aIdx < fullStops.length - 1 ? fullStops[aIdx + 1] : null;
        const routeRes = await routeTrain(sliceStops, prof, {
          prevStop: prevCtx,
          nextStop: nextCtx,
        });
        const sliceIndices = sliceStops.map((_, i) => bIdx + i);
        const syncedStops = applySnappedStops(fullStops, sliceIndices, routeRes.snapped_stops);
        setStops(syncedStops);

        const segStates: SegmentState[] = routeRes.segments.map((s) => ({
          ...s,
          from_index: s.from_index + bIdx,
          to_index: s.to_index + bIdx,
          viaPoints: [],
          routing: false,
        }));
        setSegments(segStates);
        setInitialSnapshot(cloneSnapshot(syncedStops, segStates));
        setPast([]);
        setFuture([]);
        rebuildExportName(stopRes.train_code, syncedStops, bIdx, aIdx, userTripDateIso);
        setFitVersion((v) => v + 1);
        setNoticeMessage(notices.length > 0 ? notices.join(' ') : null);

        const missingCount = sliceStops.filter((s) => s.lat === null || s.lon === null).length;
        const snappedCount = segStates.filter((s) => s.status === 'rail_snapped').length;
        const optimizedStopCount = routeRes.optimized_stop_count ?? 0;
        const optimizedDetourCount = segStates.filter(
          (s) => s.warning && s.warning.includes('自动优化'),
        ).length;
        const rangeLabel =
          syncedStops[bIdx] && syncedStops[aIdx]
            ? `${syncedStops[bIdx].station_name}→${syncedStops[aIdx].station_name}`
            : '';
        setStatusMessage(
          `已模拟 ${stopRes.train_code}${rangeLabel ? ` (${rangeLabel})` : ''}：${(routeRes.total_distance_m / 1000).toFixed(1)} km，${snappedCount}/${segStates.length} 区间吸附铁轨${optimizedStopCount > 0 ? `，已优化 ${optimizedStopCount} 处站场股道位置以消除折返` : ''}${optimizedDetourCount > 0 ? `，已自动修复 ${optimizedDetourCount} 处绕行` : ''}${missingCount > 0 ? `，${missingCount} 站缺坐标` : ''}`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '加载经停站或路由失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [rebuildExportName, profilePreference],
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
      setStatusMessage(`正在查询 12306 车次「${keyword}」…`);
      setLastDownloadedFile(null);
      setPendingOriginQuery(originStation || '');
      setPendingDestQuery(destStation || '');
      try {
        const res = await searchTrains(keyword, reqDate);
        setMatchedDate(res.matched_date);
        setCandidates(res.candidates);
        if (res.candidates.length === 0) {
          setStatusMessage(null);
          setErrorMessage(`未找到车次「${keyword}」（已自动回退探测 12306 现行时刻表）。可切换至「手动选站建线」。`);
          setLoading(false);
          return;
        }
        const first = res.candidates[0];
        setTrainSuggestedProfile(res.suggested_profile);
        const chosenProfile: RouteProfile =
          profilePreference === 'auto' ? res.suggested_profile : profilePreference;
        await loadCandidateStopsAndRoute(
          first,
          res.matched_date,
          reqDate,
          chosenProfile,
          originStation,
          destStation,
          res.notice,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '12306 查询失败');
        setStatusMessage(null);
        setLoading(false);
      }
    },
    [loadCandidateStopsAndRoute, profilePreference],
  );

  const handleSelectCandidate = useCallback(
    (candidate: TrainCandidate) => {
      loadCandidateStopsAndRoute(
        candidate,
        matchedDate || date,
        date,
        undefined,
        pendingOriginQuery,
        pendingDestQuery,
        noticeMessage,
      );
    },
    [loadCandidateStopsAndRoute, matchedDate, date, pendingOriginQuery, pendingDestQuery, noticeMessage],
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

      setSelectedTrainCode('');
      setSelectedTrainNo(null);
      setCandidates([]);
      setStops(stopInfos);
      setBoardingIndex(0);
      setAlightingIndex(stopInfos.length - 1);
      setPickingStopIndex(null);

      const routeRes = await routeTrain(stopInfos, effectiveProfile);
      const manualIndices = stopInfos.map((_, i) => i);
      const syncedStops = applySnappedStops(stopInfos, manualIndices, routeRes.snapped_stops);
      setStops(syncedStops);
      const segStates: SegmentState[] = routeRes.segments.map((s) => ({
        ...s,
        viaPoints: [],
        routing: false,
      }));
      setSegments(segStates);
      setInitialSnapshot(cloneSnapshot(syncedStops, segStates));
      setPast([]);
      setFuture([]);
      rebuildExportName('', syncedStops, 0, syncedStops.length - 1, date);
      setFitVersion((v) => v + 1);
      const optCount = routeRes.optimized_stop_count ?? 0;
      setStatusMessage(
        `已生成自建铁路路线（${(routeRes.total_distance_m / 1000).toFixed(1)} km${optCount > 0 ? `，已优化 ${optCount} 处站场股道位置以消除折返` : ''}）`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '路线生成失败');
      setStatusMessage(null);
    } finally {
      setLoading(false);
    }
  }, [manualDraftStops, effectiveProfile, date, rebuildExportName]);

  const rerouteOneSegment = useCallback(
    async (
      segId: string,
      viaPoints: Coord[],
      profile: RouteProfile,
      customStops?: StopInfo[],
    ) => {
      const currentStops = customStops || stopsRef.current;
      const seg = segmentsRef.current.find((s) => s.id === segId);
      if (!seg) return;
      const a = currentStops[seg.from_index];
      const b = currentStops[seg.to_index];
      if (!a || !b || a.lat === null || a.lon === null || b.lat === null || b.lon === null) {
        return;
      }

      const token = (segReqTokensRef.current.get(segId) || 0) + 1;
      segReqTokensRef.current.set(segId, token);

      const points: Coord[] = [[a.lat, a.lon], ...viaPoints, [b.lat, b.lon]];
      const durationMinutes = computeSegmentDurationMinutes(a, b);
      setSegments((prev) =>
        prev.map((s) =>
          s.id === segId
            ? { ...s, viaPoints, profile, routing: true }
            : s,
        ),
      );

      try {
        const res = await routeSegment(points, profile, durationMinutes);
        if (segReqTokensRef.current.get(segId) !== token) return;
        setSegments((prev) =>
          prev.map((s) =>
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
        );
      } catch (err) {
        if (segReqTokensRef.current.get(segId) !== token) return;
        setSegments((prev) =>
          prev.map((s) =>
            s.id === segId
              ? {
                  ...s,
                  routing: false,
                  status: 'straight_fallback',
                  warning: err instanceof Error ? err.message : '区间重算失败',
                }
              : s,
          ),
        );
      }
    },
    [],
  );

  // Route only missing adjacent stop pairs inside [nextB, nextA], preserving existing edits
  const ensureSegmentsForRange = useCallback(
    async (nextB: number, nextA: number) => {
      const currentStops = stopsRef.current;
      const currentSegs = segmentsRef.current;
      if (nextA <= nextB || currentStops.length < 2) return;

      const existingKeys = new Set(currentSegs.map((s) => `${s.from_index}-${s.to_index}`));
      const validPairs: Array<{ idxA: number; idxB: number }> = [];
      let lastValidIdx: number | null = null;
      for (let i = nextB; i <= nextA; i++) {
        const st = currentStops[i];
        if (!st || st.lat === null || st.lon === null) continue;
        if (lastValidIdx !== null) {
          if (!existingKeys.has(`${lastValidIdx}-${i}`)) {
            validPairs.push({ idxA: lastValidIdx, idxB: i });
          }
        }
        lastValidIdx = i;
      }

      if (validPairs.length === 0) {
        setFitVersion((v) => v + 1);
        return;
      }

      // Group consecutive pairs into contiguous stop runs to route cleanly via routeTrain
      const runs: Array<number[]> = [];
      for (const pair of validPairs) {
        const lastRun = runs[runs.length - 1];
        if (lastRun && lastRun[lastRun.length - 1] === pair.idxA) {
          lastRun.push(pair.idxB);
        } else {
          runs.push([pair.idxA, pair.idxB]);
        }
      }

      setLoading(true);
      setStatusMessage(`正在按需补全 ${validPairs.length} 个新选区间的铁路轨迹…`);
      try {
        const added: SegmentState[] = [];
        let updatedStops = currentStops;
        for (const runIndices of runs) {
          const anchoredIndices = new Set<number>();
          currentSegs.forEach((s) => {
            anchoredIndices.add(s.from_index);
            anchoredIndices.add(s.to_index);
          });
          const runStops = runIndices.map((idx) =>
            anchoredIndices.has(idx)
              ? { ...updatedStops[idx], coord_source: 'manual' as const }
              : updatedStops[idx],
          );
          const firstIdx = runIndices[0];
          const lastIdx = runIndices[runIndices.length - 1];
          const prevCtx = firstIdx > 0 ? updatedStops[firstIdx - 1] : null;
          const nextCtx = lastIdx < updatedStops.length - 1 ? updatedStops[lastIdx + 1] : null;
          const res = await routeTrain(runStops, effectiveProfile, {
            prevStop: prevCtx,
            nextStop: nextCtx,
          });
          // Only sync coordinates for newly added stops that aren't already anchored by an existing segment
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
        setStops(updatedStops);
        setSegments((prev) => {
          const mergedMap = new Map<string, SegmentState>();
          prev.forEach((s) => mergedMap.set(`${s.from_index}-${s.to_index}`, s));
          added.forEach((s) => {
            const key = `${s.from_index}-${s.to_index}`;
            if (!mergedMap.has(key)) mergedMap.set(key, s);
          });
          return Array.from(mergedMap.values()).sort(
            (a, b) => a.from_index - b.from_index || a.to_index - b.to_index,
          );
        });
        setFitVersion((v) => v + 1);
        setStatusMessage(
          `已更新乘车区间：${currentStops[nextB]?.station_name} → ${currentStops[nextA]?.station_name}`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '补全区间轨迹失败');
        setStatusMessage(null);
      } finally {
        setLoading(false);
      }
    },
    [effectiveProfile],
  );

  const handleInsertViaPoint = useCallback(
    (segId: string, viaPoints: Coord[]) => {
      const seg = segmentsRef.current.find((s) => s.id === segId);
      if (!seg) return;
      pushHistory();
      rerouteOneSegment(segId, viaPoints, seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleMoveViaPoint = useCallback(
    (segId: string, viaIdx: number, coord: Coord) => {
      const seg = segmentsRef.current.find((s) => s.id === segId);
      if (!seg) return;
      pushHistory();
      const nextVias = seg.viaPoints.map((v, i) => (i === viaIdx ? coord : v));
      rerouteOneSegment(segId, nextVias, seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleRemoveViaPoint = useCallback(
    (segId: string, viaIdx: number) => {
      const seg = segmentsRef.current.find((s) => s.id === segId);
      if (!seg) return;
      pushHistory();
      const nextVias = seg.viaPoints.filter((_, i) => i !== viaIdx);
      rerouteOneSegment(segId, nextVias, seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleProfilePreferenceChange = useCallback(
    async (nextPref: ProfilePreference) => {
      setProfilePreference(nextPref);
      const nextEffective: RouteProfile =
        nextPref === 'auto' ? trainSuggestedProfile : nextPref;

      const currentActive = segmentsRef.current.filter(
        (seg) => seg.from_index >= boardingIndex && seg.to_index <= alightingIndex,
      );
      if (currentActive.length === 0) return;

      pushHistory();
      setStatusMessage(`正在将当前路线切换为「${PROFILE_LABELS[nextEffective]}」…`);
      await Promise.all(
        currentActive.map((seg) =>
          rerouteOneSegment(seg.id, seg.viaPoints, nextEffective),
        ),
      );
      setStatusMessage(`已将当前路线切换为「${PROFILE_LABELS[nextEffective]}」`);
    },
    [trainSuggestedProfile, boardingIndex, alightingIndex, pushHistory, rerouteOneSegment],
  );

  const handleSegmentProfileChange = useCallback(
    (segId: string, profile: RouteProfile) => {
      const seg = segmentsRef.current.find((s) => s.id === segId);
      if (!seg) return;
      pushHistory();
      rerouteOneSegment(segId, seg.viaPoints, profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const handleClearSegmentViaPoints = useCallback(
    (segId: string) => {
      const seg = segmentsRef.current.find((s) => s.id === segId);
      if (!seg || seg.viaPoints.length === 0) return;
      pushHistory();
      rerouteOneSegment(segId, [], seg.profile);
    },
    [pushHistory, rerouteOneSegment],
  );

  const applyNewStopCoordinate = useCallback(
    async (stopIdx: number, coord: Coord) => {
      pushHistory();
      const nextStops = stopsRef.current.map((s, idx) =>
        idx === stopIdx
          ? { ...s, lat: coord[0], lon: coord[1], coord_source: 'manual' as const }
          : s,
      );
      setStops(nextStops);
      setPickingStopIndex(null);

      const affected = segmentsRef.current.filter(
        (seg) => seg.from_index === stopIdx || seg.to_index === stopIdx,
      );
      if (affected.length > 0) {
        await Promise.all(
          affected.map((seg) =>
            rerouteOneSegment(seg.id, seg.viaPoints, seg.profile, nextStops),
          ),
        );
      } else {
        try {
          const sliceStops = nextStops.slice(boardingIndex, alightingIndex + 1);
          const prevCtx = boardingIndex > 0 ? nextStops[boardingIndex - 1] : null;
          const nextCtx = alightingIndex < nextStops.length - 1 ? nextStops[alightingIndex + 1] : null;
          const routeRes = await routeTrain(sliceStops, effectiveProfile, {
            prevStop: prevCtx,
            nextStop: nextCtx,
          });
          const sliceIndices = sliceStops.map((_, i) => boardingIndex + i);
          setStops(applySnappedStops(nextStops, sliceIndices, routeRes.snapped_stops));
          setSegments(
            routeRes.segments.map((s) => ({
              ...s,
              from_index: s.from_index + boardingIndex,
              to_index: s.to_index + boardingIndex,
              viaPoints: [],
              routing: false,
            })),
          );
        } catch (err) {
          setErrorMessage(err instanceof Error ? err.message : '重新连通铁路失败');
        }
      }
    },
    [pushHistory, rerouteOneSegment, effectiveProfile, boardingIndex, alightingIndex],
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
    setPast((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      const currentSnap = cloneSnapshot(stopsRef.current, segmentsRef.current);
      setFuture((f) => [...f, currentSnap]);
      setStops(target.stops);
      setSegments(target.segments);
      return prev.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setFuture((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      const currentSnap = cloneSnapshot(stopsRef.current, segmentsRef.current);
      setPast((p) => [...p, currentSnap]);
      setStops(target.stops);
      setSegments(target.segments);
      return prev.slice(0, -1);
    });
  }, []);

  const handleResetEdits = useCallback(() => {
    if (!initialSnapshot) return;
    pushHistory();
    const restored = cloneSnapshot(initialSnapshot.stops, initialSnapshot.segments);
    setStops(restored.stops);
    setSegments(restored.segments);
    setFitVersion((v) => v + 1);
  }, [initialSnapshot, pushHistory]);

  const activeSegments = useMemo(
    () =>
      segments.filter(
        (seg) => seg.from_index >= boardingIndex && seg.to_index <= alightingIndex,
      ),
    [segments, boardingIndex, alightingIndex],
  );

  const buildExportRequest = useCallback((): ExportRequest | null => {
    const validSegs = activeSegments.filter((s) => s.coordinates.length >= 2);
    if (validSegs.length === 0) return null;
    return {
      name:
        trackName.trim() ||
        buildDefaultTrackName(selectedTrainCode, stops, boardingIndex, alightingIndex, date),
      format: exportFormat,
      date,
      max_gap_meters: maxGapMeters,
      include_timestamps: includeTimestamps,
      default_speed_kmh:
        effectiveProfile === 'tgv_all' || effectiveProfile === 'all_tracks_1435'
          ? 260
          : effectiveProfile === 'non_tgv'
            ? 110
            : 200,
      segments: validSegs.map((seg) => {
        const fromStop = stops[seg.from_index];
        const toStop = stops[seg.to_index];
        return {
          name: `${seg.from_name}-${seg.to_name}`,
          coordinates: seg.coordinates,
          start_time: fromStop?.start_time,
          start_day_offset: fromStop?.day_offset ?? 0,
          arrive_time: toStop?.arrive_time,
          arrive_day_offset: toStop?.day_offset ?? 0,
        };
      }),
    };
  }, [
    activeSegments,
    trackName,
    selectedTrainCode,
    stops,
    boardingIndex,
    alightingIndex,
    date,
    exportFormat,
    maxGapMeters,
    includeTimestamps,
    effectiveProfile,
  ]);

  // Debounced live export preview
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

  const handleBoardingChange = useCallback(
    (idx: number) => {
      const nextAlight =
        idx >= alightingIndex ? Math.min(stopsRef.current.length - 1, idx + 1) : alightingIndex;
      setBoardingIndex(idx);
      if (nextAlight !== alightingIndex) setAlightingIndex(nextAlight);
      rebuildExportName(selectedTrainCode, stopsRef.current, idx, nextAlight, date);
      ensureSegmentsForRange(idx, nextAlight);
    },
    [alightingIndex, selectedTrainCode, date, rebuildExportName, ensureSegmentsForRange],
  );

  const handleAlightingChange = useCallback(
    (idx: number) => {
      if (idx <= boardingIndex) return;
      setAlightingIndex(idx);
      rebuildExportName(selectedTrainCode, stopsRef.current, boardingIndex, idx, date);
      ensureSegmentsForRange(boardingIndex, idx);
    },
    [boardingIndex, selectedTrainCode, date, rebuildExportName, ensureSegmentsForRange],
  );

  const handleResetFullRange = useCallback(() => {
    const lastIdx = Math.max(0, stopsRef.current.length - 1);
    setBoardingIndex(0);
    setAlightingIndex(lastIdx);
    rebuildExportName(selectedTrainCode, stopsRef.current, 0, lastIdx, date);
    ensureSegmentsForRange(0, lastIdx);
  }, [selectedTrainCode, date, rebuildExportName, ensureSegmentsForRange]);

  const handleDateChange = useCallback(
    (nextDate: string) => {
      setDate(nextDate);
      if (stopsRef.current.length >= 2) {
        rebuildExportName(
          selectedTrainCode,
          stopsRef.current,
          boardingIndex,
          alightingIndex,
          nextDate,
        );
      }
    },
    [selectedTrainCode, boardingIndex, alightingIndex, rebuildExportName],
  );

  return (
    <main className="app-shell">
      <aside className="sidebar" aria-label="路线查询与导出控制面板">
        <TrainSearchPanel
          mode={mode}
          onModeChange={setMode}
          date={date}
          onDateChange={handleDateChange}
          profilePreference={profilePreference}
          onProfilePreferenceChange={handleProfilePreferenceChange}
          effectiveProfile={effectiveProfile}
          onSearchTrain={handleSearchTrain}
          onSelectCandidate={handleSelectCandidate}
          candidates={candidates}
          matchedDate={matchedDate}
          selectedTrainNo={selectedTrainNo}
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

        <StopListPanel
          stops={stops}
          segments={segments}
          boardingIndex={boardingIndex}
          alightingIndex={alightingIndex}
          onBoardingChange={handleBoardingChange}
          onAlightingChange={handleAlightingChange}
          onResetFullRange={handleResetFullRange}
          onSegmentProfileChange={handleSegmentProfileChange}
          onClearSegmentViaPoints={handleClearSegmentViaPoints}
          onFocusSegment={setFocusSegmentId}
          pickingStopIndex={pickingStopIndex}
          onStartPickStopCoord={setPickingStopIndex}
        />

        <ExportPanel
          trackName={trackName}
          onTrackNameChange={setTrackName}
          format={exportFormat}
          onFormatChange={setExportFormat}
          maxGapMeters={maxGapMeters}
          onMaxGapChange={setMaxGapMeters}
          includeTimestamps={includeTimestamps}
          onIncludeTimestampsChange={setIncludeTimestamps}
          preview={preview}
          previewLoading={previewLoading}
          exporting={exporting}
          hasActiveRoute={activeSegments.some((s) => s.coordinates.length >= 2)}
          onExport={handleExport}
          lastDownloadedFile={lastDownloadedFile}
        />
      </aside>

      <section className="map-region" aria-label="卫星地图模拟区域">
        <MapView
          stops={stops}
          segments={segments}
          boardingIndex={boardingIndex}
          alightingIndex={alightingIndex}
          fitVersion={fitVersion}
          focusSegmentId={focusSegmentId}
          onFocusHandled={() => setFocusSegmentId(null)}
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
