import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  Clock,
  ListPlus,
  Loader2,
  Plane,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { searchAirports } from '../api';
import {
  AirportResult,
  FLIGHT_PROFILE_LABELS,
  FlightBatchItemState,
  FlightCandidate,
  FlightProfile,
  TransportType,
} from '../types';
import { TransportHeader } from './TransportHeader';

export type FlightSearchMode = 'flight' | 'airports' | 'batch' | 'track';

interface FlightSearchPanelProps {
  activeTransport: TransportType;
  onTransportChange: (next: TransportType) => void;
  mode: FlightSearchMode;
  onModeChange: (mode: FlightSearchMode) => void;
  date: string;
  onDateChange: (date: string) => void;
  flightProfile: FlightProfile;
  onFlightProfileChange: (profile: FlightProfile) => void;
  onSearchFlight: (flightNo: string, date: string) => void;
  onSelectCandidate: (candidate: FlightCandidate) => void;
  candidates: FlightCandidate[];
  onBuildAirportFlight: (
    airports: AirportResult[],
    flightCode: string,
    date: string,
    profile: FlightProfile,
  ) => void;
  batchItems: FlightBatchItemState[];
  batchRunning: boolean;
  onBatchImport: (rawText: string) => void;
  onRetryBatchItem: (itemId: string) => void;
  onImportTrackFile: (file: File, date: string) => void;
  loading: boolean;
  statusMessage: string | null;
  noticeMessage: string | null;
  errorMessage: string | null;
  showFallbackAirportButton: boolean;
}

const SAMPLE_FLIGHTS = [
  { code: 'CA981', label: 'CA981 北京→纽约' },
  { code: 'MU5101', label: 'MU5101 上海→北京' },
  { code: 'JL876', label: 'JL876 上海→东京' },
  { code: 'QF1', label: 'QF1 悉尼→新加坡→伦敦' },
];

const FLIGHT_BATCH_SAMPLE = `CA981 PEK JFK
MU5101 SHA PEK
PVG→NRT
PEK→DXB→LHR
北京大兴 成都天府`;

interface AirportAutocompleteProps {
  id: string;
  label: string;
  placeholder: string;
  selected: AirportResult | null;
  onSelect: (ap: AirportResult | null) => void;
}

const AirportAutocomplete: React.FC<AirportAutocompleteProps> = ({
  id,
  label,
  placeholder,
  selected,
  onSelect,
}) => {
  const [query, setQuery] = useState(
    selected ? `${selected.iata} ${selected.display_name}` : '',
  );
  const [results, setResults] = useState<AirportResult[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selected) {
      setQuery(`${selected.iata} ${selected.display_name}`);
    } else if (!open) {
      setQuery('');
    }
  }, [selected, open]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed || (selected && trimmed === `${selected.iata} ${selected.display_name}`)) {
      setResults([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await searchAirports(trimmed, 12);
        setResults(res);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [query, open, selected]);

  return (
    <div className="field airport-picker" ref={containerRef}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="search"
        value={query}
        placeholder={placeholder}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          if (selected) onSelect(null);
        }}
      />
      {open && (searching || results.length > 0) && (
        <ul className="airport-dropdown" role="listbox" aria-label={`${label}候选项`}>
          {searching && <li className="airport-dropdown-empty">检索全球机场中…</li>}
          {!searching &&
            results.map((ap) => (
              <li key={ap.iata}>
                <button
                  type="button"
                  className="airport-option-btn"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelect(ap);
                    setQuery(`${ap.iata} ${ap.display_name}`);
                    setOpen(false);
                    setResults([]);
                  }}
                >
                  <span className="airport-iata-pill mono">{ap.iata}</span>
                  <span className="airport-opt-main">
                    <span className="airport-opt-name">{ap.display_name}</span>
                    <span className="airport-opt-sub">
                      {ap.city_zh || ap.city_en}
                      {ap.country ? ` · ${ap.country}` : ''}
                      {ap.icao ? ` · ${ap.icao}` : ''}
                    </span>
                  </span>
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
};

export const FlightSearchPanel: React.FC<FlightSearchPanelProps> = ({
  activeTransport,
  onTransportChange,
  mode,
  onModeChange,
  date,
  onDateChange,
  flightProfile,
  onFlightProfileChange,
  onSearchFlight,
  onSelectCandidate,
  candidates,
  onBuildAirportFlight,
  batchItems,
  batchRunning,
  onBatchImport,
  onRetryBatchItem,
  onImportTrackFile,
  loading,
  statusMessage,
  noticeMessage,
  errorMessage,
  showFallbackAirportButton,
}) => {
  const [flightNo, setFlightNo] = useState('CA981');
  const [depAirport, setDepAirport] = useState<AirportResult | null>(null);
  const [arrAirport, setArrAirport] = useState<AirportResult | null>(null);
  const [stopovers, setStopovers] = useState<AirportResult[]>([]);
  const [stopoverPick, setStopoverPick] = useState<AirportResult | null>(null);
  const [manualFlightTag, setManualFlightTag] = useState('');
  const [batchText, setBatchText] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  const flightInputRef = useRef<HTMLInputElement>(null);
  const batchRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFlightSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = flightNo.trim().toUpperCase();
    if (!cleaned) {
      flightInputRef.current?.focus();
      return;
    }
    onSearchFlight(cleaned, date);
  };

  const handleAirportRouteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!depAirport || !arrAirport) return;
    const seq = [depAirport, ...stopovers, arrAirport];
    onBuildAirportFlight(seq, manualFlightTag.trim().toUpperCase(), date, flightProfile);
  };

  const handleBatchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!batchText.trim()) {
      batchRef.current?.focus();
      return;
    }
    onBatchImport(batchText);
  };

  const handleTrackSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      fileInputRef.current?.click();
      return;
    }
    onImportTrackFile(selectedFile, date);
  };

  const handleSwapEndpoints = () => {
    const tmp = depAirport;
    setDepAirport(arrAirport);
    setArrAirport(tmp);
  };

  const moveStopover = (idx: number, delta: -1 | 1) => {
    setStopovers((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  return (
    <section className="panel" aria-labelledby="search-panel-title">
      <TransportHeader transport={activeTransport} onTransportChange={onTransportChange} />

      <div className="mode-switch four" role="tablist" aria-label="航线构建方式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'flight'}
          className={`mode-btn ${mode === 'flight' ? 'active' : ''}`}
          onClick={() => onModeChange('flight')}
        >
          航班号查询
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'airports'}
          className={`mode-btn ${mode === 'airports' ? 'active' : ''}`}
          onClick={() => onModeChange('airports')}
        >
          起降机场
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'batch'}
          className={`mode-btn ${mode === 'batch' ? 'active' : ''}`}
          onClick={() => onModeChange('batch')}
        >
          批量导入
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'track'}
          className={`mode-btn ${mode === 'track' ? 'active' : ''}`}
          onClick={() => onModeChange('track')}
        >
          导入航迹
        </button>
      </div>

      {mode === 'flight' && (
        <search>
          <form onSubmit={handleFlightSubmit} className="search-form" aria-label="按航班号查询">
            <div className="form-row-split">
              <div className="field">
                <label htmlFor="flight-code">航班号（IATA / ICAO）</label>
                <input
                  ref={flightInputRef}
                  id="flight-code"
                  name="flight_no"
                  type="search"
                  value={flightNo}
                  onChange={(e) => setFlightNo(e.target.value)}
                  placeholder="如 CA981、MU5101、QF1"
                  required
                  maxLength={20}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
              <div className="field">
                <label htmlFor="flight-date">乘机日期（可选）</label>
                <input
                  id="flight-date"
                  name="flight_date"
                  type="date"
                  value={date}
                  onChange={(e) => onDateChange(e.target.value)}
                  required
                />
              </div>
            </div>

            <p className="field-hint">
              支持国内与国际航班（自动转换 IATA→ICAO 呼号查询 ADSBDB/HexDB）。日期仅写入文件名与 GPX 时间戳，Fog of World 仅按坐标除雾。
            </p>

            <div className="sample-row" aria-label="示例航班">
              <span className="sample-label">快速测试：</span>
              {SAMPLE_FLIGHTS.map((s) => (
                <button
                  key={s.code}
                  type="button"
                  className="chip-btn"
                  disabled={loading || batchRunning}
                  onClick={() => {
                    setFlightNo(s.code);
                    onSearchFlight(s.code, date);
                  }}
                >
                  {s.label}
                </button>
              ))}
            </div>

            <div className="field">
              <label htmlFor="flight-profile">航线几何模式</label>
              <select
                id="flight-profile"
                value={flightProfile}
                onChange={(e) => onFlightProfileChange(e.target.value as FlightProfile)}
              >
                <option value="great_circle_smooth">
                  {FLIGHT_PROFILE_LABELS.great_circle_smooth}
                </option>
                <option value="great_circle">{FLIGHT_PROFILE_LABELS.great_circle}</option>
              </select>
            </div>

            <button type="submit" className="btn-primary" disabled={loading || batchRunning}>
              {loading ? <Loader2 size={16} className="spin" /> : <Search size={16} />}
              <span>{loading ? '正在检索航路并绘制大圆弧…' : '查询并加入总图'}</span>
            </button>

            {showFallbackAirportButton && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onModeChange('airports')}
              >
                <Plane size={14} />
                <span>未收录？切换至「起降机场」手动选择</span>
              </button>
            )}
          </form>
        </search>
      )}

      {mode === 'airports' && (
        <form onSubmit={handleAirportRouteSubmit} className="search-form" aria-label="按起降机场创建航线">
          <div className="endpoint-row">
            <AirportAutocomplete
              id="dep-airport"
              label="出发机场（中文/城市/三字码）"
              placeholder="如 北京大兴、PEK、东京"
              selected={depAirport}
              onSelect={setDepAirport}
            />
            <button
              type="button"
              className="icon-btn swap-btn"
              onClick={handleSwapEndpoints}
              title="互换起降机场"
              aria-label="互换起降机场"
            >
              <ArrowLeftRight size={14} />
            </button>
            <AirportAutocomplete
              id="arr-airport"
              label="到达机场"
              placeholder="如 旧金山、SFO、LHR"
              selected={arrAirport}
              onSelect={setArrAirport}
            />
          </div>

          <AirportAutocomplete
            id="stopover-airport"
            label="添加经停 / 中转机场（选填）"
            placeholder="选择后自动插入到中间，如 DXB、SIN"
            selected={stopoverPick}
            onSelect={(ap) => {
              if (ap) {
                setStopovers((prev) => [...prev, ap]);
              }
              setStopoverPick(null);
            }}
          />

          {stopovers.length > 0 && (
            <div className="manual-draft-list">
              <div className="draft-header">
                <span>经停 / 中转 ({stopovers.length})</span>
              </div>
              <ol className="draft-ol">
                {stopovers.map((ap, idx) => (
                  <li key={`${ap.iata}-${idx}`} className="draft-item">
                    <span className="draft-idx">{idx + 1}</span>
                    <span className="draft-name">
                      <span className="airport-iata-inline mono">{ap.iata}</span> {ap.display_name}
                    </span>
                    <div className="draft-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`上移 ${ap.display_name}`}
                        disabled={idx === 0}
                        onClick={() => moveStopover(idx, -1)}
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`下移 ${ap.display_name}`}
                        disabled={idx === stopovers.length - 1}
                        onClick={() => moveStopover(idx, 1)}
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn danger"
                        aria-label={`移除 ${ap.display_name}`}
                        onClick={() => setStopovers((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <div className="form-row-split">
            <div className="field">
              <label htmlFor="manual-flight-tag">航班号标签（选填）</label>
              <input
                id="manual-flight-tag"
                type="text"
                value={manualFlightTag}
                onChange={(e) => setManualFlightTag(e.target.value)}
                placeholder="如 MU587"
                maxLength={20}
              />
            </div>
            <div className="field">
              <label htmlFor="airport-flight-date">乘机日期</label>
              <input
                id="airport-flight-date"
                type="date"
                value={date}
                onChange={(e) => onDateChange(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="airport-flight-profile">航线几何模式</label>
            <select
              id="airport-flight-profile"
              value={flightProfile}
              onChange={(e) => onFlightProfileChange(e.target.value as FlightProfile)}
            >
              <option value="great_circle_smooth">
                {FLIGHT_PROFILE_LABELS.great_circle_smooth}
              </option>
              <option value="great_circle">{FLIGHT_PROFILE_LABELS.great_circle}</option>
            </select>
          </div>

          <button
            type="submit"
            className="btn-primary"
            disabled={loading || batchRunning || !depAirport || !arrAirport}
          >
            {loading ? <Loader2 size={16} className="spin" /> : <Plus size={16} />}
            <span>生成航线并加入总图</span>
          </button>
        </form>
      )}

      {mode === 'batch' && (
        <form onSubmit={handleBatchSubmit} className="search-form" aria-label="批量导入航班">
          <div className="field">
            <label htmlFor="flight-batch-input">
              每行一条：航班号，或「航班号 起飞 降落」，或机场序列
            </label>
            <textarea
              ref={batchRef}
              id="flight-batch-input"
              className="batch-textarea"
              rows={6}
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder={`CA981 PEK JFK\nMU5101 SHA PEK\nPVG→NRT\nPEK→DXB→LHR\n北京大兴 成都天府`}
              required
            />
            <p className="field-hint">
              支持三字码、中文机场名/城市名、<code>→</code> 或空格分隔及可选日期，2 路并发解析。
            </p>
          </div>

          <div className="sample-row">
            <button
              type="button"
              className="chip-btn"
              onClick={() => setBatchText(FLIGHT_BATCH_SAMPLE)}
              disabled={batchRunning}
            >
              填入示例（5 条）
            </button>
            {batchText && (
              <button
                type="button"
                className="chip-btn"
                onClick={() => setBatchText('')}
                disabled={batchRunning}
              >
                清空文本
              </button>
            )}
          </div>

          <button type="submit" className="btn-primary" disabled={batchRunning || loading}>
            {batchRunning ? <Loader2 size={16} className="spin" /> : <ListPlus size={16} />}
            <span>{batchRunning ? '正在批量解析航线…' : '批量解析并加入总图'}</span>
          </button>

          {batchItems.length > 0 && (
            <ul className="batch-status-list" aria-label="航班批量进度" aria-live="polite">
              {batchItems.map((item) => (
                <li key={item.id} className={`batch-item ${item.status}`}>
                  <span className="batch-icon" aria-hidden="true">
                    {item.status === 'pending' && <Clock size={13} />}
                    {item.status === 'loading' && <Loader2 size={13} className="spin" />}
                    {item.status === 'done' && <CheckCircle2 size={13} />}
                    {item.status === 'error' && <AlertCircle size={13} />}
                  </span>
                  <div className="batch-main">
                    <span className="batch-code mono">
                      {item.flightCode ? `${item.flightCode} ` : ''}
                      {item.airports.length > 0 ? item.airports.join('→') : ''}
                    </span>
                    {item.message && <span className="batch-msg">{item.message}</span>}
                  </div>
                  {item.status === 'error' && (
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => onRetryBatchItem(item.id)}
                      disabled={batchRunning}
                    >
                      <RotateCcw size={11} />
                      <span>重试</span>
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </form>
      )}

      {mode === 'track' && (
        <form onSubmit={handleTrackSubmit} className="search-form" aria-label="导入实飞航迹文件">
          <div className="field">
            <label htmlFor="flight-track-date">乘机日期</label>
            <input
              id="flight-track-date"
              type="date"
              value={date}
              onChange={(e) => onDateChange(e.target.value)}
              required
            />
          </div>

          <button
            type="button"
            className="track-dropzone"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={18} />
            <span>
              {selectedFile
                ? `已选择：${selectedFile.name}`
                : '点击选择 FlightRadar24 / FlightAware / 航旅纵横导出的 KML、GPX 或 CSV'}
            </span>
            <span className="hint-inline">
              自动兼容 &lt;gx:Track&gt;、&lt;LineString&gt;、&lt;trkpt&gt; 及 CSV Position 列，自动补齐跨洋断档
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".kml,.gpx,.csv,application/gpx+xml,application/vnd.google-earth.kml+xml,text/csv"
            className="visually-hidden"
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              setSelectedFile(f);
            }}
          />

          <button
            type="submit"
            className="btn-primary"
            disabled={loading || !selectedFile}
          >
            {loading ? <Loader2 size={16} className="spin" /> : <Plane size={16} />}
            <span>{loading ? '正在解析并清洗航迹…' : '解析并加入总图'}</span>
          </button>
        </form>
      )}

      {candidates.length > 1 && mode === 'flight' && (
        <div className="candidates-box">
          <div className="field">
            <label htmlFor="flight-candidate-select">
              匹配到 {candidates.length} 条航路方案
            </label>
            <select
              id="flight-candidate-select"
              defaultValue="0"
              onChange={(e) => {
                const idx = Number(e.target.value);
                if (candidates[idx]) onSelectCandidate(candidates[idx]);
              }}
            >
              {candidates.map((c, idx) => (
                <option key={`${c.flight_code}-${c.source}-${idx}`} value={idx}>
                  {c.flight_code} · {c.stops.map((s) => s.iata).join(' → ')}（{c.source}）
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {noticeMessage && (
        <p className="notice-banner" role="status" aria-live="polite">
          {noticeMessage}
        </p>
      )}
      {statusMessage && (
        <p className="status-banner" role="status" aria-live="polite">
          {statusMessage}
        </p>
      )}
      {errorMessage && (
        <p className="error-banner" role="alert">
          {errorMessage}
        </p>
      )}
    </section>
  );
};
