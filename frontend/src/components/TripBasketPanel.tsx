import React, { useRef } from 'react';
import {
  Maximize2,
  Trash2,
  Download,
  Upload,
  Train,
  Plane,
} from 'lucide-react';
import { TripLeg } from '../types';

interface TripBasketPanelProps {
  legs: TripLeg[];
  activeLegId: string | null;
  onSelectLeg: (legId: string) => void;
  onToggleVisible: (legId: string) => void;
  onRemoveLeg: (legId: string) => void;
  onClearAll: () => void;
  onFitAll: () => void;
  onExportDraftJson: () => void;
  onImportDraftJson: (file: File) => void;
}

function legActiveDistanceKm(leg: TripLeg): number {
  const sumM = leg.segments
    .filter((s) => s.from_index >= leg.boardingIndex && s.to_index <= leg.alightingIndex)
    .reduce((acc, s) => acc + s.distance_m, 0);
  return sumM / 1000;
}

export const TripBasketPanel: React.FC<TripBasketPanelProps> = ({
  legs,
  activeLegId,
  onSelectLeg,
  onToggleVisible,
  onRemoveLeg,
  onClearAll,
  onFitAll,
  onExportDraftJson,
  onImportDraftJson,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (legs.length === 0) {
    return null;
  }

  const visibleLegs = legs.filter((l) => l.visible);
  const totalKm = visibleLegs.reduce((acc, l) => acc + legActiveDistanceKm(l), 0);

  return (
    <section className="panel" aria-labelledby="basket-panel-title">
      <div className="panel-heading-row">
        <h2 id="basket-panel-title" className="panel-title">
          总行程列表 ({visibleLegs.length}/{legs.length} 程)
        </h2>
        <span className="count-pill">{totalKm.toFixed(1)} km</span>
      </div>

      <div className="basket-actions-top">
        <button type="button" className="chip-btn" onClick={onFitAll}>
          <Maximize2 size={12} />
          <span>适应全图</span>
        </button>
        <button
          type="button"
          className="chip-btn"
          onClick={onClearAll}
          title="清空全部行程"
        >
          <Trash2 size={12} />
          <span>清空</span>
        </button>
      </div>

      <ul className="basket-list" aria-label="已添加的车次行程">
        {legs.map((leg) => {
          const isActive = leg.id === activeLegId;
          const distKm = legActiveDistanceKm(leg);
          return (
            <li
              key={leg.id}
              className={`basket-row ${isActive ? 'active' : ''} ${leg.visible ? '' : 'hidden-leg'}`}
            >
              <input
                type="checkbox"
                className="basket-check"
                checked={leg.visible}
                aria-label={`在总图和导出中包含 ${leg.title}`}
                onChange={() => onToggleVisible(leg.id)}
              />
              <span
                className="basket-color-dot"
                style={{ backgroundColor: leg.color }}
                aria-hidden="true"
              />
              <span className="basket-transport-icon" aria-hidden="true">
                {leg.transport === 'flight' ? <Plane size={12} /> : <Train size={12} />}
              </span>
              <button
                type="button"
                className="basket-main-btn"
                onClick={() => onSelectLeg(leg.id)}
                title={leg.transport === 'flight' ? '点击在地图上编辑此航班' : '点击在地图上编辑此车次'}
              >
                <span className="basket-title-line">
                  <span className="basket-leg-title">{leg.title}</span>
                  {isActive && <span className="editing-pill">编辑中</span>}
                </span>
                <span className="basket-meta mono">
                  {distKm.toFixed(1)} km · {leg.date}
                </span>
              </button>
              <button
                type="button"
                className="icon-btn danger"
                aria-label={`删除 ${leg.title}`}
                onClick={() => onRemoveLeg(leg.id)}
              >
                <Trash2 size={13} />
              </button>
            </li>
          );
        })}
      </ul>

      <div className="basket-draft-row">
        <button type="button" className="chip-btn" onClick={onExportDraftJson}>
          <Download size={12} />
          <span>导出草稿 JSON</span>
        </button>
        <button
          type="button"
          className="chip-btn"
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={12} />
          <span>导入草稿 JSON</span>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="visually-hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onImportDraftJson(file);
            e.target.value = '';
          }}
        />
      </div>
    </section>
  );
};
