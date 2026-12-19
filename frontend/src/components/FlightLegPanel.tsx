import React from 'react';
import {
  Crosshair,
  Globe2,
  Loader2,
  Maximize2,
  Plane,
  RotateCcw,
  Spline,
} from 'lucide-react';
import {
  FLIGHT_PROFILE_LABELS,
  FlightProfile,
  SegmentState,
  StopInfo,
} from '../types';

interface FlightLegPanelProps {
  airlineName?: string | null;
  isInternational?: boolean;
  crossesAntimeridian?: boolean;
  stops: StopInfo[];
  segments: SegmentState[];
  boardingIndex: number;
  alightingIndex: number;
  onBoardingChange: (idx: number) => void;
  onAlightingChange: (idx: number) => void;
  onResetFullRange: () => void;
  onSegmentProfileChange: (segId: string, profile: FlightProfile) => void;
  onClearSegmentViaPoints: (segId: string) => void;
  onFocusSegment: (segId: string) => void;
  pickingStopIndex: number | null;
  onStartPickStopCoord: (stopIdx: number | null) => void;
}

function formatDuration(minutes: number): string {
  if (!minutes || minutes <= 0) return '—';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} 分钟`;
  return `${h} 小时 ${m} 分`;
}

export const FlightLegPanel: React.FC<FlightLegPanelProps> = ({
  airlineName,
  isInternational,
  crossesAntimeridian,
  stops,
  segments,
  boardingIndex,
  alightingIndex,
  onBoardingChange,
  onAlightingChange,
  onResetFullRange,
  onSegmentProfileChange,
  onClearSegmentViaPoints,
  onFocusSegment,
  pickingStopIndex,
  onStartPickStopCoord,
}) => {
  if (stops.length === 0) return null;

  const activeSegments = segments.filter(
    (s) => s.from_index >= boardingIndex && s.to_index <= alightingIndex,
  );
  const totalDistKm = activeSegments.reduce((acc, s) => acc + s.distance_m, 0) / 1000;
  const totalMinutes = activeSegments.reduce(
    (acc, s) => acc + (s.estimated_minutes || 0),
    0,
  );
  const isSubRange = boardingIndex > 0 || alightingIndex < stops.length - 1;
  const anyDateline =
    crossesAntimeridian || activeSegments.some((s) => s.crosses_antimeridian);

  return (
    <section className="panel" aria-labelledby="flight-leg-panel-title">
      <div className="panel-heading-row">
        <h2 id="flight-leg-panel-title" className="panel-title">
          航段与机场详情
        </h2>
        <span className="count-pill mono">{totalDistKm.toFixed(0)} km</span>
      </div>

      <div className="flight-meta-badges">
        {airlineName && (
          <span className="flight-meta-badge">
            <Plane size={11} /> {airlineName}
          </span>
        )}
        <span className={isInternational ? 'badge-intl' : 'badge-domestic'}>
          {isInternational ? '国际/跨境航班' : '国内航班'}
        </span>
        {anyDateline && (
          <span className="badge-dateline">
            <Globe2 size={11} /> 跨日界线（自动分段导出）
          </span>
        )}
        {totalMinutes > 0 && (
          <span className="flight-meta-badge mono">约 {formatDuration(totalMinutes)}</span>
        )}
      </div>

      {stops.length > 2 && (
        <div className="trip-range-card" aria-label="航段区间选择">
          <div className="trip-range-header">
            <span className="trip-range-title">选择实际乘坐航段</span>
            {isSubRange && (
              <button type="button" className="chip-btn" onClick={onResetFullRange}>
                <Maximize2 size={11} />
                <span>恢复全程</span>
              </button>
            )}
          </div>
          <div className="form-row-split">
            <div className="field">
              <label htmlFor="flight-dep-select">出发机场</label>
              <select
                id="flight-dep-select"
                value={boardingIndex}
                onChange={(e) => onBoardingChange(Number(e.target.value))}
              >
                {stops.slice(0, stops.length - 1).map((s, idx) => (
                  <option key={`fb-${idx}`} value={idx}>
                    {idx + 1}. {s.iata ? `${s.iata} ` : ''}
                    {s.station_name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="flight-arr-select">到达机场</label>
              <select
                id="flight-arr-select"
                value={alightingIndex}
                onChange={(e) => onAlightingChange(Number(e.target.value))}
              >
                {stops.map((s, idx) => (
                  <option key={`fa-${idx}`} value={idx} disabled={idx <= boardingIndex}>
                    {idx + 1}. {s.iata ? `${s.iata} ` : ''}
                    {s.station_name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      <ol className="stop-timeline" aria-label="起降与经停机场">
        {stops.map((s, idx) => {
          const inTrip = idx >= boardingIndex && idx <= alightingIndex;
          const isStart = idx === boardingIndex;
          const isEnd = idx === alightingIndex;
          return (
            <li
              key={`ap-${idx}-${s.iata || s.station_name}`}
              className={`stop-row ${inTrip ? 'in-trip' : 'muted'} ${isStart ? 'is-start' : ''} ${isEnd ? 'is-end' : ''}`}
            >
              <span className="stop-dot" aria-hidden="true" />
              <div className="stop-main">
                <span className="stop-name">
                  {s.iata && <span className="airport-iata-inline mono">{s.iata}</span>}
                  {s.station_name}
                  {s.coord_source === 'manual' && <span className="tag-manual">已微调</span>}
                </span>
                <span className="stop-times">
                  {[s.city, s.country, s.icao].filter(Boolean).join(' · ') || 'WGS-84'}
                </span>
              </div>
              {stops.length > 2 && (
                <div className="stop-quick-actions">
                  <button
                    type="button"
                    className={`stop-quick-btn ${isStart ? 'start-active' : ''}`}
                    disabled={idx >= stops.length - 1}
                    onClick={() => onBoardingChange(idx)}
                  >
                    起点
                  </button>
                  <button
                    type="button"
                    className={`stop-quick-btn ${isEnd ? 'end-active' : ''}`}
                    disabled={idx <= boardingIndex}
                    onClick={() => onAlightingChange(idx)}
                  >
                    终点
                  </button>
                </div>
              )}
              <button
                type="button"
                className="icon-btn"
                title="在地图上重新点选机场位置"
                aria-label={`点选修改 ${s.station_name} 位置`}
                onClick={() => onStartPickStopCoord(pickingStopIndex === idx ? null : idx)}
              >
                <Crosshair size={13} />
              </button>
            </li>
          );
        })}
      </ol>

      {activeSegments.length > 0 && (
        <div className="segments-section">
          <div className="panel-heading-row">
            <h3 className="sub-title">航段 ({activeSegments.length})</h3>
            <span className="hint-inline">点击航线可插入航路点微调</span>
          </div>
          <ul className="segment-list">
            {activeSegments.map((seg) => {
              const fProf: FlightProfile =
                seg.flightProfile ||
                (seg.status === 'recorded'
                  ? 'recorded'
                  : seg.status === 'great_circle'
                    ? 'great_circle'
                    : 'great_circle_smooth');
              const isRecorded = fProf === 'recorded';
              return (
                <li key={seg.id} className="segment-card">
                  <div className="segment-top">
                    <button
                      type="button"
                      className="segment-name-btn"
                      onClick={() => onFocusSegment(seg.id)}
                      title="缩放到此航段"
                    >
                      <span>
                        {seg.from_iata ? `${seg.from_iata} ` : ''}
                        {seg.from_name} → {seg.to_iata ? `${seg.to_iata} ` : ''}
                        {seg.to_name}
                      </span>
                    </button>
                    <span className="mono segment-dist">
                      {(seg.distance_m / 1000).toFixed(0)} km
                    </span>
                  </div>

                  <div className="segment-badges">
                    {seg.routing ? (
                      <span className="status-pill loading">
                        <Loader2 size={11} className="spin" /> 重算中
                      </span>
                    ) : seg.status === 'recorded' ? (
                      <span className="status-pill snapped">
                        <Plane size={11} /> 实飞航迹
                      </span>
                    ) : seg.status === 'smooth_curve' ? (
                      <span className="status-pill snapped">
                        <Spline size={11} /> 平滑航路
                      </span>
                    ) : (
                      <span className="status-pill manual">
                        <Globe2 size={11} /> 大圆航线
                      </span>
                    )}

                    {seg.estimated_minutes ? (
                      <span className="via-pill mono">
                        约 {formatDuration(seg.estimated_minutes)}
                      </span>
                    ) : null}

                    {seg.viaPoints.length > 0 && (
                      <span className="via-pill">{seg.viaPoints.length} 个航路点</span>
                    )}
                  </div>

                  {seg.warning && <p className="segment-warn">{seg.warning}</p>}

                  {!isRecorded && (
                    <div className="segment-controls">
                      <select
                        aria-label={`${seg.from_name} 到 ${seg.to_name} 航线模式`}
                        value={fProf}
                        onChange={(e) =>
                          onSegmentProfileChange(seg.id, e.target.value as FlightProfile)
                        }
                        className="compact-select"
                      >
                        <option value="great_circle_smooth">
                          {FLIGHT_PROFILE_LABELS.great_circle_smooth}
                        </option>
                        <option value="great_circle">
                          {FLIGHT_PROFILE_LABELS.great_circle}
                        </option>
                      </select>

                      {seg.viaPoints.length > 0 && (
                        <button
                          type="button"
                          className="chip-btn"
                          onClick={() => onClearSegmentViaPoints(seg.id)}
                        >
                          <RotateCcw size={12} />
                          <span>清航路点</span>
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
};
