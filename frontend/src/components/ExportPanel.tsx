import React, { useRef } from 'react';
import {
  CheckCircle2,
  Download,
  HelpCircle,
  Loader2,
  AlertTriangle,
  X,
} from 'lucide-react';
import { ExportFormat, ExportPreviewResponse } from '../types';

interface ExportPanelProps {
  visibleLegCount: number;
  trackName: string;
  onTrackNameChange: (name: string) => void;
  format: ExportFormat;
  onFormatChange: (fmt: ExportFormat) => void;
  maxGapMeters: number;
  onMaxGapChange: (gap: number) => void;
  includeTimestamps: boolean;
  onIncludeTimestampsChange: (val: boolean) => void;
  preview: ExportPreviewResponse | null;
  previewLoading: boolean;
  exporting: boolean;
  hasActiveRoute: boolean;
  onExport: () => void;
  lastDownloadedFile: string | null;
}

const GAP_OPTIONS = [100, 300, 500, 1000, 1500];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const ExportPanel: React.FC<ExportPanelProps> = ({
  visibleLegCount,
  trackName,
  onTrackNameChange,
  format,
  onFormatChange,
  maxGapMeters,
  onMaxGapChange,
  includeTimestamps,
  onIncludeTimestampsChange,
  preview,
  previewLoading,
  exporting,
  hasActiveRoute,
  onExport,
  lastDownloadedFile,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);

  if (!hasActiveRoute) {
    return null;
  }

  const allOk =
    preview &&
    preview.checks.wgs84_valid &&
    preview.checks.gap_under_2km &&
    preview.checks.continuous_track &&
    preview.checks.timestamps_monotonic;

  const isMulti = visibleLegCount > 1;
  const isLargeFile = Boolean(preview && preview.estimated_bytes > 15 * 1024 * 1024);

  return (
    <section className="panel" aria-labelledby="export-panel-title">
      <div className="panel-heading-row">
        <h2 id="export-panel-title" className="panel-title">
          确认并导出至世界迷雾
        </h2>
        {allOk && (
          <span className="fow-ready-badge">
            <CheckCircle2 size={12} /> FoW 就绪
          </span>
        )}
      </div>

      {isMulti && (
        <p className="merge-pill-banner">
          合并导出 <strong>{visibleLegCount}</strong> 程（单文件多轨迹，各行程独立不连线）
        </p>
      )}

      {preview && (
        <div className="telemetry-grid" aria-label="轨迹统计">
          <div className="telemetry-card">
            <span className="telemetry-label">{isMulti ? '总程数 / 总里程' : '总里程'}</span>
            <span className="telemetry-val mono">
              {isMulti ? `${preview.track_count ?? visibleLegCount} 程 · ` : ''}
              {preview.total_distance_km.toFixed(1)} km
            </span>
          </div>
          <div className="telemetry-card">
            <span className="telemetry-label">插值点数</span>
            <span className="telemetry-val mono">
              {preview.raw_points} → {preview.interpolated_points}
            </span>
          </div>
          <div className="telemetry-card">
            <span className="telemetry-label">实际最大间距</span>
            <span className="telemetry-val mono">{preview.max_gap_meters.toFixed(0)} m</span>
          </div>
          <div className="telemetry-card">
            <span className="telemetry-label">预计文件大小</span>
            <span className="telemetry-val mono">{formatBytes(preview.estimated_bytes)}</span>
          </div>
        </div>
      )}

      {isLargeFile && (
        <p className="notice-banner" role="status">
          当前导出文件超过 15 MB，建议将插值间距调大到 <strong>500m</strong> 或 <strong>1000m</strong>（仍远低于 FoW 的 2 km 限制），iOS 导入更流畅。
        </p>
      )}

      {preview && (
        <ul className="check-list" aria-label="Fog of World 兼容性检查">
          <li className={preview.checks.wgs84_valid ? 'ok' : 'bad'}>
            {preview.checks.wgs84_valid ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
            <span>WGS-84 标准坐标系（无国内火星偏移）</span>
          </li>
          <li className={preview.checks.gap_under_2km ? 'ok' : 'bad'}>
            {preview.checks.gap_under_2km ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
            <span>最大相邻点间距 &lt; 2 km（防止 FoW 丢弃线段）</span>
          </li>
          <li className={preview.checks.continuous_track ? 'ok' : 'bad'}>
            {preview.checks.continuous_track ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
            <span>
              {isMulti
                ? '独立多轨迹结构（每程独立 <trk>，跨日界线自动切片，不跨行程连线）'
                : '连续轨迹结构（GPX trkseg / KML LineString，跨 ±180° 自动分段）'}
            </span>
          </li>
        </ul>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onExport();
        }}
        className="export-form"
        aria-label="轨迹导出设置"
      >
        <div className="field">
          <label htmlFor="track-name">轨迹名称 / 文件名</label>
          <input
            id="track-name"
            name="track_name"
            type="text"
            value={trackName}
            onChange={(e) => onTrackNameChange(e.target.value)}
            required
            maxLength={120}
          />
        </div>

        <fieldset className="radio-fieldset">
          <legend>导出格式</legend>
          <div className="radio-row">
            <label className={`radio-pill ${format === 'gpx' ? 'active' : ''}`}>
              <input
                type="radio"
                name="export_format"
                value="gpx"
                checked={format === 'gpx'}
                onChange={() => onFormatChange('gpx')}
              />
              <span>GPX 1.1（推荐）</span>
            </label>
            <label className={`radio-pill ${format === 'kml' ? 'active' : ''}`}>
              <input
                type="radio"
                name="export_format"
                value="kml"
                checked={format === 'kml'}
                onChange={() => onFormatChange('kml')}
              />
              <span>KML 2.2</span>
            </label>
          </div>
        </fieldset>

        <fieldset className="radio-fieldset">
          <legend>插值点最大间距</legend>
          <div className="radio-row wrap">
            {GAP_OPTIONS.map((gap) => (
              <label
                key={gap}
                className={`radio-pill ${maxGapMeters === gap ? 'active' : ''}`}
              >
                <input
                  type="radio"
                  name="max_gap_meters"
                  value={gap}
                  checked={maxGapMeters === gap}
                  onChange={() => onMaxGapChange(gap)}
                />
                <span>{gap}m</span>
              </label>
            ))}
          </div>
        </fieldset>

        {format === 'gpx' && (
          <label className="checkbox-row">
            <input
              type="checkbox"
              name="include_timestamps"
              checked={includeTimestamps}
              onChange={(e) => onIncludeTimestampsChange(e.target.checked)}
            />
            <span>
              包含单调递增 UTC 时间戳
              <span className="hint-inline">
                （航班默认按 ~850 km/h 推算；若 FoW 对超长航线敏感可取消勾选）
              </span>
            </span>
          </label>
        )}

        <button
          type="submit"
          className="btn-export"
          disabled={exporting || previewLoading}
        >
          {exporting ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
          <span>
            {exporting
              ? '正在生成文件…'
              : isMulti
                ? `确认并合并导出 ${visibleLegCount} 程轨迹`
                : '确认并生成轨迹文件'}
          </span>
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={() => dialogRef.current?.showModal()}
        >
          <HelpCircle size={15} />
          <span>查看 iOS 世界迷雾导入步骤</span>
        </button>
      </form>

      {lastDownloadedFile && (
        <p className="status-banner" role="status" aria-live="polite">
          已生成并下载：{lastDownloadedFile}
        </p>
      )}

      <dialog ref={dialogRef} className="guide-dialog" aria-labelledby="guide-dialog-title">
        <div className="dialog-header">
          <h3 id="guide-dialog-title">导入至 iOS Fog of World（世界迷雾）</h3>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭导入指南"
            onClick={() => dialogRef.current?.close()}
          >
            <X size={18} />
          </button>
        </div>
        <ol className="guide-steps">
          <li>
            <strong>导入前先备份：</strong>打开世界迷雾 → 设置 → 同步，将当前地图同步到 Dropbox /
            OneDrive（或确认 iCloud 已同步完成），防止误导入难以回退。
          </li>
          <li>
            <strong>传输轨迹文件：</strong>将下载的 <code>.gpx</code> 或 <code>.kml</code> 文件通过{' '}
            <strong>AirDrop</strong> 发送到 iPhone「文件」，或放到{' '}
            <code>iCloud Drive/Fog of World/Import/</code>（或已绑定的 Dropbox 导入目录）。
          </li>
          <li>
            <strong>跨太平洋/日界线航班已自动保护：</strong>跨越 ±180° 的国际航线会自动在日期变更线拆分为多段 <code>&lt;trkseg&gt;</code> / <code>&lt;MultiGeometry&gt;</code>，防止世界迷雾反向绕地球连线。
          </li>
          <li>
            <strong>一次导入全部行程：</strong>多行程合并文件内包含独立的多个 <code>&lt;trk&gt;</code>（并标注 train/flight 类型），世界迷雾会逐条除雾且不会在行程间拉出直线。
          </li>
          <li>
            <strong>无需改名加 @GCJ02：</strong>本工具全程使用纯 <strong>WGS-84</strong>{' '}
            坐标与卫星图，请直接保持原文件名导入，切勿手动添加 <code>@GCJ02</code>。
          </li>
        </ol>
        <div className="dialog-footer">
          <button
            type="button"
            className="btn-primary"
            onClick={() => dialogRef.current?.close()}
          >
            知道了
          </button>
        </div>
      </dialog>
    </section>
  );
};
