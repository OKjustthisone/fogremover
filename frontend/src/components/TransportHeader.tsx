import React from 'react';
import { Plane, Route, Ship, Train } from 'lucide-react';
import { TransportType } from '../types';

interface TransportHeaderProps {
  transport: TransportType;
  onTransportChange: (next: TransportType) => void;
}

export const TransportHeader: React.FC<TransportHeaderProps> = ({
  transport,
  onTransportChange,
}) => {
  return (
    <div className="brand-header">
      <div className="brand-title-row">
        <span className="brand-badge" aria-hidden="true">
          <Route size={18} />
        </span>
        <div>
          <h1 id="search-panel-title" className="brand-title">
            FogRemover
          </h1>
          <p className="brand-subtitle">世界迷雾 · 铁路与航班轨迹模拟器</p>
        </div>
      </div>
      <div className="transport-tabs" role="tablist" aria-label="交通工具类型">
        <button
          type="button"
          role="tab"
          aria-selected={transport === 'train'}
          className={`transport-tab ${transport === 'train' ? 'active' : ''}`}
          onClick={() => onTransportChange('train')}
        >
          <Train size={15} />
          <span>火车</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={transport === 'flight'}
          className={`transport-tab ${transport === 'flight' ? 'active' : ''}`}
          onClick={() => onTransportChange('flight')}
        >
          <Plane size={15} />
          <span>飞机</span>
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
  );
};
