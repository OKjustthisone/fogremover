import React, { useState, useEffect, useRef } from 'react';
import {
  Train,
  Plane,
  Ship,
  Search,
  Plus,
  Trash2,
  ArrowUp,
  ArrowDown,
  ArrowLeftRight,
  MapPin,
  Loader2,
  Route,
  ListPlus,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  Clock,
} from 'lucide-react';
import { searchStations } from '../api';
import {
  BatchItemState,
  ProfilePreference,
  RouteProfile,
  StationResult,
  TrainCandidate,
  PROFILE_LABELS,
  PROFILE_PREFERENCE_LABELS,
} from '../types';

export type SearchMode = 'train' | 'batch' | 'manual';

interface TrainSearchPanelProps {
  mode: SearchMode;
  onModeChange: (mode: SearchMode) => void;
  date: string;
  onDateChange: (date: string) => void;
  profilePreference: ProfilePreference;
  onProfilePreferenceChange: (pref: ProfilePreference) => void;
  effectiveProfile: RouteProfile;
  onSearchTrain: (
    keyword: string,
    date: string,
    originStation?: string,
    destStation?: string,
  ) => void;
  onSelectCandidate: (candidate: TrainCandidate) => void;
  candidates: TrainCandidate[];
  matchedDate: string | null;
  selectedTrainNo: string | null;
  batchItems: BatchItemState[];
  batchRunning: boolean;
  onBatchImport: (rawText: string) => void;
  onRetryBatchItem: (itemId: string) => void;
  manualDraftStops: StationResult[];
  onAddManualStop: (station: StationResult) => void;
  onRemoveManualStop: (index: number) => void;
  onMoveManualStop: (index: number, delta: -1 | 1) => void;
  onBuildManualRoute: () => void;
  loading: boolean;
  statusMessage: string | null;
  noticeMessage: string | null;
  errorMessage: string | null;
}

const SAMPLE_TRAINS: Array<{
  code: string;
  label: string;
  origin?: string;
  dest?: string;
}> = [
  { code: 'G1317', label: 'G1317 合肥南→苏州南', origin: '合肥南', dest: '苏州南' },
  { code: 'G1', label: 'G1 京沪高铁' },
  { code: 'Z21', label: 'Z21 青藏铁路' },
];

const BATCH_SAMPLE = `G1 北京南 上海虹桥
G1317 合肥南 苏州南
Z21 北京西 拉萨`;

export const TrainSearchPanel: React.FC<TrainSearchPanelProps> = ({
  mode,
  onModeChange,
  date,
  onDateChange,
  profilePreference,
  onProfilePreferenceChange,
  effectiveProfile,
  onSearchTrain,
  onSelectCandidate,
  candidates,
  matchedDate,
  selectedTrainNo,
  batchItems,
  batchRunning,
  onBatchImport,
  onRetryBatchItem,
  manualDraftStops,
  onAddManualStop,
  onRemoveManualStop,
  onMoveManualStop,
  onBuildManualRoute,
  loading,
  statusMessage,
  noticeMessage,
  errorMessage,
}) => {
  const [keyword, setKeyword] = useState('G1317');
  const [originStation, setOriginStation] = useState('');
  const [destStation, setDestStation] = useState('');
  const [batchText, setBatchText] = useState('');
  const [stationQuery, setStationQuery] = useState('');
  const [stationResults, setStationResults] = useState<StationResult[]>([]);
  const [searchingStations, setSearchingStations] = useState(false);
  const [stationError, setStationError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const batchRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (mode !== 'manual') return;
    const q = stationQuery.trim();
    if (!q) {
      setStationResults([]);
      setStationError(null);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearchingStations(true);
      setStationError(null);
      try {
        const res = await searchStations(q, true);
        setStationResults(res);
      } catch (err) {
        setStationError(err instanceof Error ? err.message : '站点搜索失败');
      } finally {
        setSearchingStations(false);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [stationQuery, mode]);

  const handleTrainSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = keyword.trim().toUpperCase();
    if (!cleaned) {
      inputRef.current?.focus();
      return;
    }
    onSearchTrain(cleaned, date, originStation.trim(), destStation.trim());
  };

  const handleBatchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!batchText.trim()) {
      batchRef.current?.focus();
      return;
    }
    onBatchImport(batchText);
  };

  const handleQuickSample = (sample: (typeof SAMPLE_TRAINS)[number]) => {
    setKeyword(sample.code);
    setOriginStation(sample.origin || '');
    setDestStation(sample.dest || '');
    onModeChange('train');
    onSearchTrain(sample.code, date, sample.origin || '', sample.dest || '');
  };

  const handleSwapEndpoints = () => {
    setOriginStation(destStation);
    setDestStation(originStation);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && e.nativeEvent.isComposing) {
      e.preventDefault();
    }
  };

  return (
    <section className="panel" aria-labelledby="search-panel-title">
      <div className="brand-header">
        <div className="brand-title-row">
          <span className="brand-badge" aria-hidden="true">
            <Route size={18} />
          </span>
          <div>
            <h1 id="search-panel-title" className="brand-title">
              FogRemover
            </h1>
            <p className="brand-subtitle">世界迷雾 · 铁路轨迹模拟器</p>
          </div>
        </div>
        <div className="transport-tabs" role="tablist" aria-label="交通工具类型">
          <button
            type="button"
            role="tab"
            aria-selected="true"
            className="transport-tab active"
          >
            <Train size={15} />
            <span>火车</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected="false"
            disabled
            className="transport-tab disabled"
            title="下一阶段支持航班大圆航线与航迹清洗"
          >
            <Plane size={15} />
            <span>飞机</span>
            <span className="soon-tag">即将</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected="false"
            disabled
            className="transport-tab disabled"
            title="下一阶段支持海运/渡轮避陆航线"
          >
            <Ship size={15} />
            <span>轮船</span>
            <span className="soon-tag">即将</span>
          </button>
        </div>
      </div>

      <div className="mode-switch three" role="tablist" aria-label="构建方式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'train'}
          className={`mode-btn ${mode === 'train' ? 'active' : ''}`}
          onClick={() => onModeChange('train')}
        >
          单车次查询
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
          aria-selected={mode === 'manual'}
          className={`mode-btn ${mode === 'manual' ? 'active' : ''}`}
          onClick={() => onModeChange('manual')}
        >
          手动选站
        </button>
      </div>

      {mode === 'train' && (
        <search>
          <form onSubmit={handleTrainSubmit} className="search-form" aria-label="查询列车班次">
            <div className="form-row-split">
              <div className="field">
                <label htmlFor="train-code">列车班次</label>
                <input
                  ref={inputRef}
                  id="train-code"
                  name="keyword"
                  type="search"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="如 G1317、G1、Z21"
                  required
                  minLength={1}
                  maxLength={20}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                />
              </div>
              <div className="field">
                <label htmlFor="travel-date">乘车日期（可选）</label>
                <input
                  id="travel-date"
                  name="date"
                  type="date"
                  value={date}
                  onChange={(e) => onDateChange(e.target.value)}
                  aria-describedby="date-help"
                  required
                />
              </div>
            </div>

            <p id="date-help" className="field-hint">
              Fog of World 仅按坐标除雾，不记录行程日期；此处日期仅写入文件名与 GPX 时间戳。输入历史日期将自动匹配 12306 现行时刻表。
            </p>

            <div className="endpoint-row">
              <div className="field">
                <label htmlFor="origin-station">出发地（选填）</label>
                <input
                  id="origin-station"
                  name="origin_station"
                  type="search"
                  value={originStation}
                  onChange={(e) => setOriginStation(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="如 合肥南（留空默认始发）"
                  maxLength={30}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                />
              </div>
              <button
                type="button"
                className="icon-btn swap-btn"
                onClick={handleSwapEndpoints}
                title="互换出发地与目的地"
                aria-label="互换出发地与目的地"
              >
                <ArrowLeftRight size={14} />
              </button>
              <div className="field">
                <label htmlFor="dest-station">目的地（选填）</label>
                <input
                  id="dest-station"
                  name="dest_station"
                  type="search"
                  value={destStation}
                  onChange={(e) => setDestStation(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="如 苏州南（留空默认终到）"
                  maxLength={30}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                />
              </div>
            </div>

            <div className="sample-row" aria-label="常用示例车次">
              <span className="sample-label">快速测试：</span>
              {SAMPLE_TRAINS.map((s) => (
                <button
                  key={`${s.code}-${s.origin || ''}`}
                  type="button"
                  className="chip-btn"
                  onClick={() => handleQuickSample(s)}
                  disabled={loading || batchRunning}
                >
                  {s.label}
                </button>
              ))}
            </div>

            <div className="field">
              <label htmlFor="default-profile">铁路寻路偏好</label>
              <select
                id="default-profile"
                name="default_profile"
                value={profilePreference}
                onChange={(e) => onProfilePreferenceChange(e.target.value as ProfilePreference)}
                aria-describedby="profile-help"
              >
                {(Object.keys(PROFILE_PREFERENCE_LABELS) as ProfilePreference[]).map((p) => (
                  <option key={p} value={p}>
                    {PROFILE_PREFERENCE_LABELS[p]}
                  </option>
                ))}
              </select>
              <p id="profile-help" className="field-hint">
                切换后立即重算当前车次（无需重新点查询）；当前生效：{PROFILE_LABELS[effectiveProfile]}
              </p>
            </div>

            <button type="submit" className="btn-primary" disabled={loading || batchRunning}>
              {loading ? <Loader2 size={16} className="spin" /> : <Search size={16} />}
              <span>{loading ? '正在查询并模拟轨迹…' : '查询并加入总图'}</span>
            </button>
          </form>
        </search>
      )}

      {mode === 'batch' && (
        <form onSubmit={handleBatchSubmit} className="search-form" aria-label="批量导入列车班次">
          <div className="field">
            <label htmlFor="batch-input">
              每行输入一趟车次（可附带出发地、目的地与日期）
            </label>
            <textarea
              ref={batchRef}
              id="batch-input"
              name="batch_lines"
              className="batch-textarea"
              rows={6}
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder={`G1 北京南 上海虹桥\nG1317 合肥南 苏州南\nZ21 北京西 拉萨 2024-07-12\nG21`}
              aria-describedby="batch-help"
              required
            />
            <p id="batch-help" className="field-hint">
              支持空格、逗号或 <code>→</code> 分隔（如 <code>G1317 合肥南→苏州南</code>），空行或 <code>#</code> 开头注释自动忽略；2 路并发自动查 12306 并消除站内折返。
            </p>
          </div>

          <div className="sample-row">
            <button
              type="button"
              className="chip-btn"
              onClick={() => setBatchText(BATCH_SAMPLE)}
              disabled={batchRunning}
            >
              填入示例（3 趟）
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
            <span>{batchRunning ? '正在批量解析并寻路…' : '批量解析并加入总图'}</span>
          </button>

          {batchItems.length > 0 && (
            <ul className="batch-status-list" aria-label="批量解析进度" aria-live="polite">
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
                      {item.trainCode}
                      {item.origin || item.dest
                        ? ` ${item.origin || '始发'}→${item.dest || '终到'}`
                        : ''}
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

      {mode === 'manual' && (
        <div className="manual-builder">
          <search>
            <div className="field">
              <label htmlFor="station-search">搜索车站（5287+ 国内站 / 全球 OSM 站）</label>
              <input
                id="station-search"
                name="station_query"
                type="search"
                value={stationQuery}
                onChange={(e) => setStationQuery(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="输入站名或拼音，如 成都东、tokyo、拉萨"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="search"
              />
            </div>
          </search>

          {searchingStations && (
            <p className="hint-text" role="status" aria-live="polite">
              正在检索车站…
            </p>
          )}
          {stationError && (
            <p className="error-text" role="alert">
              {stationError}
            </p>
          )}

          {stationResults.length > 0 && (
            <ul className="station-results" aria-label="车站搜索结果">
              {stationResults.map((st) => (
                <li key={`${st.name}-${st.lat}-${st.lon}`}>
                  <button
                    type="button"
                    className="station-result-btn"
                    onClick={() => {
                      onAddManualStop(st);
                      setStationQuery('');
                      setStationResults([]);
                    }}
                  >
                    <MapPin size={14} />
                    <span className="st-res-name">{st.name}</span>
                    <span className="st-res-meta">
                      {st.source === 'photon' ? 'OSM' : st.telecode || 'WGS-84'}
                    </span>
                    <Plus size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="field">
            <label htmlFor="manual-profile">寻路偏好</label>
            <select
              id="manual-profile"
              name="manual_profile"
              value={profilePreference}
              onChange={(e) => onProfilePreferenceChange(e.target.value as ProfilePreference)}
            >
              {(Object.keys(PROFILE_PREFERENCE_LABELS) as ProfilePreference[]).map((p) => (
                <option key={p} value={p}>
                  {PROFILE_PREFERENCE_LABELS[p]}
                </option>
              ))}
            </select>
          </div>

          <div className="manual-draft-list">
            <div className="draft-header">
              <span>已选车站 ({manualDraftStops.length})</span>
              <span className="hint-inline">至少选择 2 个车站</span>
            </div>
            {manualDraftStops.length === 0 ? (
              <p className="empty-hint">搜索并点击车站加入行程，支持停运车次与国际铁路。</p>
            ) : (
              <ol className="draft-ol">
                {manualDraftStops.map((st, idx) => (
                  <li key={`${st.name}-${idx}`} className="draft-item">
                    <span className="draft-idx">{idx + 1}</span>
                    <span className="draft-name">{st.name}</span>
                    <div className="draft-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`上移 ${st.name}`}
                        disabled={idx === 0}
                        onClick={() => onMoveManualStop(idx, -1)}
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`下移 ${st.name}`}
                        disabled={idx === manualDraftStops.length - 1}
                        onClick={() => onMoveManualStop(idx, 1)}
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn danger"
                        aria-label={`移除 ${st.name}`}
                        onClick={() => onRemoveManualStop(idx)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>

          <button
            type="button"
            className="btn-primary"
            disabled={loading || batchRunning || manualDraftStops.length < 2}
            onClick={onBuildManualRoute}
          >
            {loading ? <Loader2 size={16} className="spin" /> : <Route size={16} />}
            <span>生成并加入总图</span>
          </button>
        </div>
      )}

      {candidates.length > 1 && mode === 'train' && (
        <div className="candidates-box">
          <div className="field">
            <label htmlFor="candidate-select">
              匹配到 {candidates.length} 个班次
              {matchedDate && matchedDate !== date ? `（时刻表来源 ${matchedDate}）` : ''}
            </label>
            <select
              id="candidate-select"
              name="candidate"
              value={selectedTrainNo || ''}
              onChange={(e) => {
                const found = candidates.find((c) => c.train_no === e.target.value);
                if (found) onSelectCandidate(found);
              }}
            >
              {candidates.map((c) => (
                <option key={c.train_no} value={c.train_no}>
                  {c.train_code} · {c.from_station} → {c.to_station}（{c.total_num} 站）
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
