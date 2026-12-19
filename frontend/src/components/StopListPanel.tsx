import React from 'react';
import {
  Crosshair,
  RotateCcw,
  AlertTriangle,
  CheckCircle2,
  Spline,
  Loader2,
  Maximize2,
} from 'lucide-react';
import { PROFILE_LABELS, RouteProfile, SegmentState, StopInfo } from '../types';

interface StopListPanelProps {
  stops: StopInfo[];
  segments: SegmentState[];
  boardingIndex: number;
  alightingIndex: number;
  onBoardingChange: (idx: number) => void;
  onAlightingChange: (idx: number) => void;
  onResetFullRange: () => void;
  onSegmentProfileChange: (segId: string, profile: RouteProfile) => void;
  onClearSegmentViaPoints: (segId: string) => void;
  onFocusSegment: (segId: string) => void;
  pickingStopIndex: number | null;
  onStartPickStopCoord: (stopIdx: number | null) => void;
}

export const StopListPanel: React.FC<StopListPanelProps> = ({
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
  if (stops.length === 0) {
    return null;
  }

  const activeSegments = segments.filter(
    (seg) => seg.from_index >= boardingIndex && seg.to_index <= alightingIndex,
  );
  const missingStops = stops
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.lat === null || s.lon === null);

  const isSubRange = boardingIndex > 0 || alightingIndex < stops.length - 1;
  const startStop = stops[boardingIndex];
  const endStop = stops[alightingIndex];
  const selectedStopCount = Math.max(0, alightingIndex - boardingIndex + 1);
  const expectedSegCount = Math.max(0, alightingIndex - boardingIndex);

  return (
    <section className="panel" aria-labelledby="stops-panel-title">
      <div className="panel-heading-row">
        <h2 id="stops-panel-title" className="panel-title">
          乘车区间与经停站
        </h2>
        <span className="count-pill">共 {stops.length} 站</span>
      </div>

      <div className="trip-range-card" aria-label="乘车区间选择">
        <div className="trip-range-header">
          <span className="trip-range-title">选择实际乘坐区间</span>
          {isSubRange && (
            <button
              type="button"
              className="chip-btn"
              onClick={onResetFullRange}
            >
              <Maximize2 size={11} />
              <span>恢复全线</span>
            </button>
          )}
        </div>

        <div className="form-row-split">
          <div className="field">
            <label htmlFor="boarding-select">出发地（上车站）</label>
            <select
              id="boarding-select"
              name="boarding_index"
              value={boardingIndex}
              onChange={(e) => onBoardingChange(Number(e.target.value))}
            >
              {stops.slice(0, Math.max(1, stops.length - 1)).map((s, idx) => (
                <option key={`b-${s.station_no}-${idx}`} value={idx}>
                  {idx + 1}. {s.station_name}
                  {s.start_time && s.start_time !== '----' ? ` (${s.start_time})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="alighting-select">目的地（下车站）</label>
            <select
              id="alighting-select"
              name="alighting_index"
              value={alightingIndex}
              onChange={(e) => onAlightingChange(Number(e.target.value))}
            >
              {stops.map((s, idx) => (
                <option
                  key={`a-${s.station_no}-${idx}`}
                  value={idx}
                  disabled={idx <= boardingIndex}
                >
                  {idx + 1}. {s.station_name}
                  {s.arrive_time && s.arrive_time !== '----' ? ` (${s.arrive_time})` : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        {startStop && endStop && (
          <p className="trip-range-summary mono">
            {startStop.station_name}
            {startStop.start_time !== '----' ? ` (${startStop.start_time})` : ''} →{' '}
            {endStop.station_name}
            {endStop.arrive_time !== '----' ? ` (${endStop.arrive_time})` : ''} · 共{' '}
            {selectedStopCount} 站 / {expectedSegCount} 区间
          </p>
        )}
      </div>

      {missingStops.length > 0 && (
        <div className="warning-card" role="status">
          <div className="warning-title">
            <AlertTriangle size={14} />
            <span>{missingStops.length} 个车站缺少坐标</span>
          </div>
          <div className="missing-stops-list">
            {missingStops.map(({ s, idx }) => (
              <div key={`${s.station_no}-${idx}`} className="missing-stop-item">
                <span>{s.station_name}</span>
                <button
                  type="button"
                  className={`chip-btn ${pickingStopIndex === idx ? 'active' : ''}`}
                  onClick={() => onStartPickStopCoord(pickingStopIndex === idx ? null : idx)}
                >
                  <Crosshair size={12} />
                  <span>{pickingStopIndex === idx ? '取消点选' : '在地图上点选位置'}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <ol className="stop-timeline" aria-label="完整经停时刻表">
        {stops.map((s, idx) => {
          const inTrip = idx >= boardingIndex && idx <= alightingIndex;
          const isStart = idx === boardingIndex;
          const isEnd = idx === alightingIndex;
          const hasCoord = s.lat !== null && s.lon !== null;
          return (
            <li
              key={`${s.station_no}-${idx}`}
              className={`stop-row ${inTrip ? 'in-trip' : 'muted'} ${isStart ? 'is-start' : ''} ${isEnd ? 'is-end' : ''}`}
            >
              <span className="stop-dot" aria-hidden="true" />
              <div className="stop-main">
                <span className="stop-name">
                  {s.station_name}
                  {!hasCoord && <span className="tag-warn">缺坐标</span>}
                  {s.coord_source === 'manual' && <span className="tag-manual">已微调</span>}
                </span>
                <span className="stop-times mono">
                  {s.arrive_time !== '----' ? `${s.arrive_time} 到` : '始发'}
                  {' · '}
                  {s.start_time !== '----' ? `${s.start_time} 开` : '终到'}
                  {s.day_offset > 0 ? ` (+${s.day_offset}日)` : ''}
                </span>
              </div>
              <div className="stop-quick-actions">
                <button
                  type="button"
                  className={`stop-quick-btn ${isStart ? 'start-active' : ''}`}
                  disabled={idx >= stops.length - 1}
                  onClick={() => onBoardingChange(idx)}
                  title={`设「${s.station_name}」为出发地`}
                >
                  起点
                </button>
                <button
                  type="button"
                  className={`stop-quick-btn ${isEnd ? 'end-active' : ''}`}
                  disabled={idx <= boardingIndex}
                  onClick={() => onAlightingChange(idx)}
                  title={`设「${s.station_name}」为目的地`}
                >
                  终点
                </button>
              </div>
              {hasCoord && (
                <button
                  type="button"
                  className="icon-btn"
                  title="重新在地图上点选此站位置"
                  aria-label={`点选修改 ${s.station_name} 坐标`}
                  onClick={() => onStartPickStopCoord(pickingStopIndex === idx ? null : idx)}
                >
                  <Crosshair size={13} />
                </button>
              )}
            </li>
          );
        })}
      </ol>

      {activeSegments.length > 0 && (
        <div className="segments-section">
          <div className="panel-heading-row">
            <h3 className="sub-title">活动区间 ({activeSegments.length})</h3>
            <span className="hint-inline">点地图路线可插途经点</span>
          </div>
          <ul className="segment-list">
            {activeSegments.map((seg) => (
              <li key={seg.id} className="segment-card">
                <div className="segment-top">
                  <button
                    type="button"
                    className="segment-name-btn"
                    onClick={() => onFocusSegment(seg.id)}
                    title="缩放到此区间"
                  >
                    <span>
                      {seg.from_name} → {seg.to_name}
                    </span>
                  </button>
                  <span className="mono segment-dist">
                    {(seg.distance_m / 1000).toFixed(1)} km
                  </span>
                </div>

                <div className="segment-badges">
                  {seg.routing ? (
                    <span className="status-pill loading">
                      <Loader2 size={11} className="spin" /> 重算中
                    </span>
                  ) : seg.status === 'rail_snapped' ? (
                    <span className="status-pill snapped">
                      <CheckCircle2 size={11} /> 已吸附铁轨
                    </span>
                  ) : seg.status === 'manual' ? (
                    <span className="status-pill manual">
                      <Spline size={11} /> 自由折线
                    </span>
                  ) : (
                    <span className="status-pill fallback">
                      <AlertTriangle size={11} /> 直线回退
                    </span>
                  )}

                  {seg.viaPoints.length > 0 && (
                    <span className="via-pill">{seg.viaPoints.length} 个途经点</span>
                  )}
                </div>

                {seg.warning && <p className="segment-warn">{seg.warning}</p>}

                <div className="segment-controls">
                  <select
                    aria-label={`${seg.from_name} 到 ${seg.to_name} 寻路模式`}
                    value={seg.profile}
                    onChange={(e) =>
                      onSegmentProfileChange(seg.id, e.target.value as RouteProfile)
                    }
                    className="compact-select"
                  >
                    {(Object.keys(PROFILE_LABELS) as RouteProfile[]).map((p) => (
                      <option key={p} value={p}>
                        {PROFILE_LABELS[p]}
                      </option>
                    ))}
                  </select>

                  {seg.viaPoints.length > 0 && (
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => onClearSegmentViaPoints(seg.id)}
                      title="清除此区间所有途经点"
                    >
                      <RotateCcw size={12} />
                      <span>清途经点</span>
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
