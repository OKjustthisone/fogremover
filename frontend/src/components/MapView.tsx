import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import '@maplibre/maplibre-gl-leaflet';
import {
  Layers,
  Maximize2,
  Play,
  Pause,
  Undo2,
  Redo2,
  RotateCcw,
  Crosshair,
  Map as MapIcon,
  TrainFront,
} from 'lucide-react';
import { Coord, SegmentState, StopInfo, TransportType, TripLeg } from '../types';
import { createChineseLabelsStyle } from '../utils/chineseLabelsStyle';
import {
  buildCumulativePolyline,
  insertViaPointSorted,
  normalizeLon,
  polylineCrossesDateline,
  sampleAlongPolyline,
  shiftCoordsLon,
  unwrapPolylineCoords,
  unwrapSegmentsContinuously,
} from '../utils/geo';

type BaseLayerId = 'satellite' | 'osm' | 'dark';

interface MapViewProps {
  activeTransport: TransportType;
  legs: TripLeg[];
  activeLegId: string | null;
  stops: StopInfo[];
  segments: SegmentState[];
  boardingIndex: number;
  alightingIndex: number;
  fitVersion: number;
  fitScope: 'active' | 'all';
  focusSegmentId: string | null;
  onFocusHandled: () => void;
  onSelectLeg: (legId: string) => void;
  onFitAllLegs: () => void;
  pickingStopIndex: number | null;
  onPickStopCoord: (stopIdx: number, coord: Coord) => void;
  onInsertViaPoint: (segId: string, viaPoints: Coord[]) => void;
  onMoveViaPoint: (segId: string, viaIdx: number, coord: Coord) => void;
  onRemoveViaPoint: (segId: string, viaIdx: number) => void;
  onMoveStop: (stopIdx: number, coord: Coord) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onResetEdits: () => void;
}

const TILE_URLS = {
  satellite:
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  labels:
    'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
  rail: 'https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png',
  osm: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  dark: 'https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png',
};

function createStationIcon(kind: 'start' | 'end' | 'mid' | 'muted', label: string) {
  const showLabel = kind !== 'muted';
  return L.divIcon({
    className: 'station-marker-wrapper',
    html: `<div class="station-marker ${kind}">
      <span class="station-dot"></span>
      ${showLabel ? `<span class="station-label">${label.replace(/[<>&"']/g, '')}</span>` : ''}
    </div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });
}

function createAirportIcon(kind: 'start' | 'end' | 'mid' | 'muted', iata: string, label: string) {
  const safeIata = (iata || '').replace(/[<>&"']/g, '');
  const safeLabel = (label || '').replace(/[<>&"']/g, '');
  return L.divIcon({
    className: 'station-marker-wrapper',
    html: `<div class="airport-marker ${kind}">
      <span class="airport-badge">${safeIata || 'APT'}</span>
      ${kind !== 'muted' && safeLabel ? `<span class="station-label">${safeLabel}</span>` : ''}
    </div>`,
    iconSize: [38, 20],
    iconAnchor: [19, 10],
  });
}

function createLegEndpointIcon(color: string) {
  return L.divIcon({
    className: 'station-marker-wrapper',
    html: `<div class="leg-endpoint-dot" style="background:${color}"></div>`,
    iconSize: [10, 10],
    iconAnchor: [5, 5],
  });
}

function createViaIcon(index: number) {
  return L.divIcon({
    className: 'via-marker-wrapper',
    html: `<div class="via-marker" title="拖拽微调 · 右键删除">${index + 1}</div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10],
  });
}

function createTrainIcon(bearingDeg: number) {
  return L.divIcon({
    className: 'train-sim-wrapper',
    html: `<div class="train-sim-marker" style="transform: rotate(${bearingDeg.toFixed(1)}deg)">
      <div class="train-sim-pulse"></div>
      <div class="train-sim-arrow"></div>
    </div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

function createPlaneIcon(bearingDeg: number) {
  return L.divIcon({
    className: 'train-sim-wrapper',
    html: `<div class="train-sim-marker" style="transform: rotate(${bearingDeg.toFixed(1)}deg)">
      <div class="train-sim-pulse plane"></div>
      <svg class="plane-sim-svg" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path fill="#ffffff" d="M12 2c.7 0 1.3.6 1.3 1.4v5.8l7.4 4.4c.3.2.5.5.5.9v1.1c0 .5-.5.8-.9.6l-7-2.6v4.6l2.3 1.6c.2.2.4.4.4.7v.8c0 .4-.4.7-.8.5L12 20.6l-3.2 1.2c-.4.2-.8-.1-.8-.5v-.8c0-.3.2-.5.4-.7l2.3-1.6v-4.6l-7 2.6c-.4.2-.9-.1-.9-.6v-1.1c0-.4.2-.7.5-.9l7.4-4.4V3.4C10.7 2.6 11.3 2 12 2z"/>
      </svg>
    </div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
}

function chooseAnchorLon(coords: Coord[]): number | undefined {
  if (coords.length === 0) return undefined;
  const hasEastAsia = coords.some((c) => c[1] >= 70 && c[1] <= 150);
  if (hasEastAsia) return 115;
  return coords[0][1];
}

export const MapView: React.FC<MapViewProps> = ({
  activeTransport,
  legs,
  activeLegId,
  stops,
  segments,
  boardingIndex,
  alightingIndex,
  fitVersion,
  fitScope,
  focusSegmentId,
  onFocusHandled,
  onSelectLeg,
  onFitAllLegs,
  pickingStopIndex,
  onPickStopCoord,
  onInsertViaPoint,
  onMoveViaPoint,
  onRemoveViaPoint,
  onMoveStop,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onResetEdits,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const baseLayerRef = useRef<L.TileLayer | null>(null);
  const labelsLayerRef = useRef<L.Layer | null>(null);
  const railLayerRef = useRef<L.TileLayer | null>(null);
  const bgRouteGroupRef = useRef<L.LayerGroup | null>(null);
  const routeGroupRef = useRef<L.LayerGroup | null>(null);
  const markerGroupRef = useRef<L.LayerGroup | null>(null);
  const simMarkerRef = useRef<L.Marker | null>(null);

  const [baseLayer, setBaseLayer] = useState<BaseLayerId>('satellite');
  const [showLabels, setShowLabels] = useState(true);
  const [showRailOverlay, setShowRailOverlay] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [speedMult, setSpeedMult] = useState<number>(300);

  const callbacksRef = useRef({
    pickingStopIndex,
    onPickStopCoord,
    onInsertViaPoint,
    onMoveViaPoint,
    onRemoveViaPoint,
    onMoveStop,
    onSelectLeg,
  });
  callbacksRef.current = {
    pickingStopIndex,
    onPickStopCoord,
    onInsertViaPoint,
    onMoveViaPoint,
    onRemoveViaPoint,
    onMoveStop,
    onSelectLeg,
  };

  const activeLeg = useMemo(
    () => legs.find((l) => l.id === activeLegId) || null,
    [legs, activeLegId],
  );
  const activeLegVisible = activeLeg ? activeLeg.visible : false;
  const activeIsFlight = activeLeg?.transport === 'flight';
  const hasVisibleTrainLegs = useMemo(
    () => legs.some((l) => l.visible && l.transport === 'train'),
    [legs],
  );

  // Auto-hide railway overlay when entering flight mode with no visible trains
  const prevTransportRef = useRef<TransportType>(activeTransport);
  useEffect(() => {
    if (prevTransportRef.current !== activeTransport) {
      prevTransportRef.current = activeTransport;
      if (activeTransport === 'flight' && !hasVisibleTrainLegs) {
        setShowRailOverlay(false);
        setSpeedMult(300);
      } else if (activeTransport === 'train') {
        setShowRailOverlay(true);
        setSpeedMult(300);
      }
    }
  }, [activeTransport, hasVisibleTrainLegs]);

  const activeSegments = useMemo(
    () =>
      activeLegVisible
        ? segments.filter(
            (seg) => seg.from_index >= boardingIndex && seg.to_index <= alightingIndex,
          )
        : [],
    [activeLegVisible, segments, boardingIndex, alightingIndex],
  );

  const activeAnchorLon = useMemo(() => {
    const first = activeSegments.find((s) => s.coordinates.length > 0)?.coordinates[0];
    if (first) return first[1];
    const firstStop = stops.find((s) => s.lat !== null && s.lon !== null);
    return firstStop ? firstStop.lon ?? undefined : undefined;
  }, [activeSegments, stops]);

  const unwrappedActiveCoords = useMemo(
    () =>
      unwrapSegmentsContinuously(
        activeSegments.map((s) => s.coordinates),
        activeAnchorLon,
      ),
    [activeSegments, activeAnchorLon],
  );

  const combinedPoly = useMemo(
    () => buildCumulativePolyline(unwrappedActiveCoords),
    [unwrappedActiveCoords],
  );

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [35.5, 114.5],
      zoom: 5,
      zoomControl: false,
      preferCanvas: false,
      worldCopyJump: false,
    });

    L.control.zoom({ position: 'topleft' }).addTo(map);
    L.control.scale({ position: 'bottomleft', imperial: false }).addTo(map);

    const sat = L.tileLayer(TILE_URLS.satellite, {
      maxZoom: 19,
      attribution: 'Tiles &copy; Esri World Imagery (WGS-84)',
    }).addTo(map);
    baseLayerRef.current = sat;

    const rail = L.tileLayer(TILE_URLS.rail, {
      maxZoom: 19,
      opacity: 0.65,
      attribution: 'Rail &copy; OpenRailwayMap / OSM',
    }).addTo(map);
    railLayerRef.current = rail;

    const labelsPane = map.createPane('chineseLabelsPane');
    labelsPane.style.zIndex = '360';
    labelsPane.style.pointerEvents = 'none';

    let labels: L.Layer;
    try {
      const glOptions = {
        style: createChineseLabelsStyle(),
        pane: 'chineseLabelsPane',
        interactive: false,
        attributionControl: {
          compact: true,
          customAttribution: '中文地名 &copy; OpenFreeMap &copy; OpenStreetMap',
        },
      } as Parameters<typeof L.maplibreGL>[0];
      labels = L.maplibreGL(glOptions).addTo(map);
    } catch {
      labels = L.tileLayer(TILE_URLS.labels, {
        pane: 'chineseLabelsPane',
        maxZoom: 19,
        opacity: 0.9,
        attribution: 'Labels &copy; Esri',
      }).addTo(map);
    }
    labelsLayerRef.current = labels;

    bgRouteGroupRef.current = L.layerGroup().addTo(map);
    routeGroupRef.current = L.layerGroup().addTo(map);
    markerGroupRef.current = L.layerGroup().addTo(map);

    map.on('click', (e: L.LeafletMouseEvent) => {
      const idx = callbacksRef.current.pickingStopIndex;
      if (idx !== null) {
        callbacksRef.current.onPickStopCoord(idx, [e.latlng.lat, normalizeLon(e.latlng.lng)]);
      }
    });

    mapRef.current = map;

    const resizeObserver = new ResizeObserver(() => {
      map.invalidateSize();
    });
    resizeObserver.observe(containerRef.current);

    return () => {
      resizeObserver.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.classList.toggle('picking-mode', pickingStopIndex !== null);
  }, [pickingStopIndex]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (baseLayerRef.current) {
      map.removeLayer(baseLayerRef.current);
    }
    const layer = L.tileLayer(TILE_URLS[baseLayer], {
      maxZoom: 19,
      attribution:
        baseLayer === 'satellite'
          ? 'Tiles &copy; Esri World Imagery (WGS-84)'
          : baseLayer === 'osm'
            ? '&copy; OpenStreetMap contributors'
            : '&copy; CARTO &copy; OpenStreetMap',
    });
    layer.addTo(map);
    layer.bringToBack();
    baseLayerRef.current = layer;
  }, [baseLayer]);

  useEffect(() => {
    const map = mapRef.current;
    const labels = labelsLayerRef.current;
    if (!map || !labels) return;
    if (showLabels && !map.hasLayer(labels)) {
      labels.addTo(map);
    } else if (!showLabels && map.hasLayer(labels)) {
      map.removeLayer(labels);
    }
  }, [showLabels]);

  useEffect(() => {
    const map = mapRef.current;
    const rail = railLayerRef.current;
    if (!map || !rail) return;
    if (showRailOverlay && !map.hasLayer(rail)) {
      rail.addTo(map);
    } else if (!showRailOverlay && map.hasLayer(rail)) {
      map.removeLayer(rail);
    }
  }, [showRailOverlay]);

  // Draw non-active visible legs underneath with distinct colors & click-to-edit
  useEffect(() => {
    const bgGroup = bgRouteGroupRef.current;
    if (!bgGroup) return;
    bgGroup.clearLayers();

    legs.forEach((leg) => {
      if (!leg.visible || leg.id === activeLegId) return;
      const legSegs = leg.segments.filter(
        (s) => s.from_index >= leg.boardingIndex && s.to_index <= leg.alightingIndex,
      );
      const anchorLon = legSegs.find((s) => s.coordinates.length > 0)?.coordinates[0]?.[1];
      const unwrappedSegs = unwrapSegmentsContinuously(
        legSegs.map((s) => s.coordinates),
        anchorLon,
      );

      legSegs.forEach((seg, segIdx) => {
        const uwCoords = unwrappedSegs[segIdx];
        if (!uwCoords || uwCoords.length < 2) return;
        const crosses = polylineCrossesDateline(uwCoords);
        const variants = crosses
          ? [uwCoords, shiftCoordsLon(uwCoords, -360), shiftCoordsLon(uwCoords, 360)]
          : [uwCoords];

        variants.forEach((polyCoords) => {
          L.polyline(polyCoords, {
            color: '#020617',
            weight: 5.5,
            opacity: 0.65,
            lineJoin: 'round',
            lineCap: 'round',
            interactive: false,
          }).addTo(bgGroup);

          L.polyline(polyCoords, {
            color: leg.color,
            weight: 3,
            opacity: 0.88,
            dashArray: seg.status === 'straight_fallback' ? '6 6' : undefined,
            lineJoin: 'round',
            lineCap: 'round',
            interactive: false,
          }).addTo(bgGroup);

          const hit = L.polyline(polyCoords, {
            color: leg.color,
            weight: 12,
            opacity: 0.0,
            interactive: true,
          }).addTo(bgGroup);

          hit.bindTooltip(
            `${leg.title}（点击切换编辑此${leg.transport === 'flight' ? '航班' : '车次'}）`,
            {
              sticky: true,
              direction: 'top',
              className: 'map-tooltip',
            },
          );
          hit.on('click', (e: L.LeafletMouseEvent) => {
            L.DomEvent.stopPropagation(e);
            callbacksRef.current.onSelectLeg(leg.id);
          });
        });
      });

      const startStop = leg.stops[leg.boardingIndex];
      const endStop = leg.stops[leg.alightingIndex];
      [startStop, endStop].forEach((st) => {
        if (!st || st.lat === null || st.lon === null) return;
        const m = L.marker([st.lat, normalizeLon(st.lon)], {
          icon: createLegEndpointIcon(leg.color),
          zIndexOffset: 200,
        }).addTo(bgGroup);
        m.bindTooltip(`${leg.title} · ${st.station_name}`, {
          direction: 'top',
          className: 'map-tooltip',
        });
        m.on('click', () => callbacksRef.current.onSelectLeg(leg.id));
      });
    });
  }, [legs, activeLegId]);

  // Draw active leg polylines & interactive markers on top
  useEffect(() => {
    const routeGroup = routeGroupRef.current;
    const markerGroup = markerGroupRef.current;
    if (!routeGroup || !markerGroup) return;

    routeGroup.clearLayers();
    markerGroup.clearLayers();

    if (!activeLegVisible) return;

    const activeColor = activeLeg?.color || '#22d3ee';

    segments.forEach((seg) => {
      const isActive =
        seg.from_index >= boardingIndex && seg.to_index <= alightingIndex;
      if (isActive) return;
      if (seg.coordinates.length >= 2) {
        L.polyline(seg.coordinates, {
          color: '#64748b',
          weight: 2.5,
          opacity: 0.4,
          dashArray: '6 6',
          interactive: false,
        }).addTo(routeGroup);
      }
    });

    activeSegments.forEach((seg, segIdx) => {
      const uwCoords = unwrappedActiveCoords[segIdx];
      if (!uwCoords || uwCoords.length < 2) return;
      const isFlight = activeLeg?.transport === 'flight';
      const coreColor =
        seg.status === 'rail_snapped' ||
        seg.status === 'smooth_curve' ||
        seg.status === 'great_circle' ||
        seg.status === 'recorded'
          ? activeColor
          : seg.status === 'manual'
            ? '#fbbf24'
            : '#f87171';
      const dashArray = seg.status === 'straight_fallback' ? '8 8' : undefined;
      const crosses = polylineCrossesDateline(uwCoords);
      const variants = crosses
        ? [uwCoords, shiftCoordsLon(uwCoords, -360), shiftCoordsLon(uwCoords, 360)]
        : [uwCoords];

      variants.forEach((polyCoords) => {
        L.polyline(polyCoords, {
          color: '#020617',
          weight: seg.routing ? 9 : 8,
          opacity: 0.78,
          lineJoin: 'round',
          lineCap: 'round',
          interactive: false,
        }).addTo(routeGroup);

        L.polyline(polyCoords, {
          color: seg.routing ? '#a855f7' : coreColor,
          weight: 4,
          opacity: 0.98,
          dashArray,
          lineJoin: 'round',
          lineCap: 'round',
          interactive: false,
        }).addTo(routeGroup);

        const hitLine = L.polyline(polyCoords, {
          color: activeColor,
          weight: 16,
          opacity: 0.0,
          interactive: true,
        }).addTo(routeGroup);

        hitLine.bindTooltip(
          `${seg.from_name} → ${seg.to_name}（点击添加${isFlight ? '航路点' : '途经点'}微调）`,
          { sticky: true, direction: 'top', className: 'map-tooltip' },
        );

        hitLine.on('click', (e: L.LeafletMouseEvent) => {
          L.DomEvent.stopPropagation(e);
          const normClick: Coord = [e.latlng.lat, normalizeLon(e.latlng.lng)];
          if (callbacksRef.current.pickingStopIndex !== null) {
            callbacksRef.current.onPickStopCoord(
              callbacksRef.current.pickingStopIndex,
              normClick,
            );
            return;
          }
          const nextVias = insertViaPointSorted(
            normClick,
            seg.viaPoints,
            seg.coordinates,
          );
          callbacksRef.current.onInsertViaPoint(seg.id, nextVias);
        });
      });

      const segRefLon = uwCoords[0][1];
      seg.viaPoints.forEach((via, viaIdx) => {
        const uwVia = unwrapPolylineCoords([via], segRefLon)[0];
        const vm = L.marker(uwVia, {
          icon: createViaIcon(viaIdx),
          draggable: true,
          zIndexOffset: 600,
        }).addTo(markerGroup);

        vm.bindTooltip(`${isFlight ? '航路点' : '途经点'} #${viaIdx + 1} · 拖拽微调 / 右键删除`, {
          direction: 'top',
          offset: [0, -10],
          className: 'map-tooltip',
        });

        vm.on('dragend', () => {
          const ll = vm.getLatLng();
          callbacksRef.current.onMoveViaPoint(seg.id, viaIdx, [ll.lat, normalizeLon(ll.lng)]);
        });

        vm.on('contextmenu', (e: L.LeafletMouseEvent) => {
          L.DomEvent.stopPropagation(e);
          callbacksRef.current.onRemoveViaPoint(seg.id, viaIdx);
        });

        const popupEl = document.createElement('div');
        popupEl.className = 'marker-popup';
        const title = document.createElement('div');
        title.textContent = `${isFlight ? '航路点' : '途经点'} #${viaIdx + 1} (${seg.from_name} → ${seg.to_name})`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'popup-del-btn';
        btn.textContent = isFlight ? '删除此航路点' : '删除此途经点';
        btn.onclick = () => {
          vm.closePopup();
          callbacksRef.current.onRemoveViaPoint(seg.id, viaIdx);
        };
        popupEl.appendChild(title);
        popupEl.appendChild(btn);
        vm.bindPopup(popupEl);
      });
    });

    let prevStopLon = activeAnchorLon;
    stops.forEach((stop, idx) => {
      if (stop.lat === null || stop.lon === null) return;
      const uwStop = unwrapPolylineCoords([[stop.lat, stop.lon]], prevStopLon)[0];
      prevStopLon = uwStop[1];

      const inTrip = idx >= boardingIndex && idx <= alightingIndex;
      const kind =
        idx === boardingIndex
          ? 'start'
          : idx === alightingIndex
            ? 'end'
            : inTrip
              ? 'mid'
              : 'muted';

      const isFlight = activeLeg?.transport === 'flight';
      const icon = isFlight
        ? createAirportIcon(kind, stop.iata || '', stop.station_name)
        : createStationIcon(kind, stop.station_name);

      const marker = L.marker(uwStop, {
        icon,
        draggable: true,
        zIndexOffset: kind === 'start' || kind === 'end' ? 500 : 300,
      }).addTo(markerGroup);

      const timeDesc =
        stop.arrive_time !== '----' || stop.start_time !== '----'
          ? ` | ${stop.arrive_time} 到 · ${stop.start_time} 开`
          : '';
      const tipLabel = isFlight && stop.iata ? `${stop.iata} ${stop.station_name}` : stop.station_name;
      marker.bindTooltip(`${tipLabel}${timeDesc}（可拖拽微调位置）`, {
        direction: 'top',
        offset: [0, -8],
        className: 'map-tooltip',
      });

      marker.on('dragend', () => {
        const ll = marker.getLatLng();
        callbacksRef.current.onMoveStop(idx, [ll.lat, normalizeLon(ll.lng)]);
      });
    });
  }, [
    activeLeg,
    activeLegVisible,
    stops,
    segments,
    activeSegments,
    unwrappedActiveCoords,
    activeAnchorLon,
    boardingIndex,
    alightingIndex,
  ]);

  // Fit bounds when requested (unwrapping across antimeridian safely)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || fitVersion === 0) return;

    const pts: Coord[] = [];
    if (fitScope === 'all') {
      const rawAll: Coord[] = [];
      legs.forEach((leg) => {
        if (!leg.visible) return;
        leg.segments
          .filter((s) => s.from_index >= leg.boardingIndex && s.to_index <= leg.alightingIndex)
          .forEach((s) => rawAll.push(...s.coordinates));
      });
      const anchor = chooseAnchorLon(rawAll);
      legs.forEach((leg) => {
        if (!leg.visible) return;
        const lSegs = leg.segments.filter(
          (s) => s.from_index >= leg.boardingIndex && s.to_index <= leg.alightingIndex,
        );
        const uw = unwrapSegmentsContinuously(
          lSegs.map((s) => s.coordinates),
          anchor,
        );
        uw.forEach((segPts) => pts.push(...segPts));
      });
    } else {
      unwrappedActiveCoords.forEach((segPts) => pts.push(...segPts));
      if (pts.length === 0) {
        const rawStops = stops
          .filter((s) => s.lat !== null && s.lon !== null)
          .map((s) => [s.lat!, s.lon!] as Coord);
        pts.push(...unwrapPolylineCoords(rawStops, chooseAnchorLon(rawStops)));
      }
    }

    if (pts.length === 0) return;
    if (pts.length === 1) {
      map.setView(pts[0], 13);
      return;
    }
    map.fitBounds(L.latLngBounds(pts), { padding: [56, 56], maxZoom: 14 });
  }, [fitVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusSegmentId) return;
    const segIdx = activeSegments.findIndex((s) => s.id === focusSegmentId);
    const uw = segIdx >= 0 ? unwrappedActiveCoords[segIdx] : undefined;
    if (uw && uw.length >= 2) {
      map.fitBounds(L.latLngBounds(uw), { padding: [64, 64], maxZoom: 14 });
    } else {
      const seg = segments.find((s) => s.id === focusSegmentId);
      if (seg && seg.coordinates.length >= 2) {
        map.fitBounds(L.latLngBounds(unwrapPolylineCoords(seg.coordinates)), {
          padding: [64, 64],
          maxZoom: 14,
        });
      }
    }
    onFocusHandled();
  }, [focusSegmentId, segments, activeSegments, unwrappedActiveCoords, onFocusHandled]);

  useEffect(() => {
    if (combinedPoly.totalM <= 0) {
      setPlaying(false);
      setProgress(0);
    }
  }, [combinedPoly.totalM]);

  useEffect(() => {
    if (!playing || combinedPoly.totalM <= 0) return;
    let rafId = 0;
    let lastTs = performance.now();
    const baseKmh = activeIsFlight ? 850 : 220;
    const simMps = ((baseKmh * 1000) / 3600) * speedMult;

    const tick = (now: number) => {
      const dtSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      setProgress((prev) => {
        const next = prev + (simMps * dtSec) / combinedPoly.totalM;
        if (next >= 1) {
          setPlaying(false);
          return 1;
        }
        return next;
      });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, speedMult, combinedPoly.totalM, activeIsFlight]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const showSim = combinedPoly.totalM > 0 && (playing || progress > 0);
    if (!showSim) {
      if (simMarkerRef.current) {
        map.removeLayer(simMarkerRef.current);
        simMarkerRef.current = null;
      }
      return;
    }

    const sample = sampleAlongPolyline(combinedPoly, progress);
    if (!sample) return;
    const icon = activeIsFlight
      ? createPlaneIcon(sample.bearingDeg)
      : createTrainIcon(sample.bearingDeg);

    if (!simMarkerRef.current) {
      simMarkerRef.current = L.marker(sample.coord, {
        icon,
        zIndexOffset: 900,
        interactive: false,
      }).addTo(map);
    } else {
      simMarkerRef.current.setLatLng(sample.coord);
      simMarkerRef.current.setIcon(icon);
    }

    if (playing && !map.getBounds().pad(-0.15).contains(sample.coord)) {
      map.panTo(sample.coord, { animate: true, duration: 0.25 });
    }
  }, [combinedPoly, progress, playing, activeIsFlight]);

  const simDistKm = ((combinedPoly.totalM * progress) / 1000).toFixed(1);
  const totalDistKm = (combinedPoly.totalM / 1000).toFixed(1);

  return (
    <div className="map-stage">
      <div ref={containerRef} className="leaflet-container-el" aria-label="卫星交互路线地图" />

      {pickingStopIndex !== null && stops[pickingStopIndex] && (
        <div className="picking-banner" role="status" aria-live="polite">
          <Crosshair size={16} />
          <span>请在卫星地图上点击「{stops[pickingStopIndex].station_name}」的准确位置</span>
          <button
            type="button"
            className="chip-btn"
            onClick={() => onPickStopCoord(-1, [0, 0])}
          >
            取消
          </button>
        </div>
      )}

      <div className="map-toolbar-top-right" aria-label="地图图层控制">
        <div className="map-btn-group" role="group" aria-label="底图切换">
          <button
            type="button"
            className={`map-tool-btn ${baseLayer === 'satellite' ? 'active' : ''}`}
            onClick={() => setBaseLayer('satellite')}
          >
            <Layers size={14} />
            <span>卫星图</span>
          </button>
          <button
            type="button"
            className={`map-tool-btn ${baseLayer === 'osm' ? 'active' : ''}`}
            onClick={() => setBaseLayer('osm')}
          >
            <MapIcon size={14} />
            <span>标准图</span>
          </button>
          <button
            type="button"
            className={`map-tool-btn ${baseLayer === 'dark' ? 'active' : ''}`}
            onClick={() => setBaseLayer('dark')}
          >
            <span>暗色图</span>
          </button>
        </div>

        <div className="map-btn-group" role="group" aria-label="叠加图层">
          <button
            type="button"
            className={`map-tool-btn ${showLabels ? 'active' : ''}`}
            aria-pressed={showLabels}
            onClick={() => setShowLabels((v) => !v)}
          >
            <span>中文地名</span>
          </button>
          <button
            type="button"
            className={`map-tool-btn ${showRailOverlay ? 'active' : ''}`}
            aria-pressed={showRailOverlay}
            onClick={() => setShowRailOverlay((v) => !v)}
          >
            <TrainFront size={14} />
            <span>铁路网</span>
          </button>
          <button
            type="button"
            className="map-tool-btn"
            onClick={onFitAllLegs}
            title="适应全部可见车次视野"
          >
            <Maximize2 size={14} />
            <span>适应全图</span>
          </button>
        </div>
      </div>

      {activeSegments.length > 0 && (
        <div className="map-toolbar-bottom" aria-label="微调与模拟运行工具栏">
          <div className="edit-tip-row">
            <span className="edit-tip">
              {activeLeg ? `当前编辑：${activeLeg.title} · ` : ''}
              点击路线添加途经点 · 拖拽节点微调 · 右键删除
            </span>
            <div className="undo-group">
              <button
                type="button"
                className="icon-tool-btn"
                onClick={onUndo}
                disabled={!canUndo}
                title="撤销"
                aria-label="撤销微调"
              >
                <Undo2 size={14} />
              </button>
              <button
                type="button"
                className="icon-tool-btn"
                onClick={onRedo}
                disabled={!canRedo}
                title="重做"
                aria-label="重做微调"
              >
                <Redo2 size={14} />
              </button>
              <button
                type="button"
                className="icon-tool-btn"
                onClick={onResetEdits}
                title="重置当前车次微调"
                aria-label="重置当前车次微调"
              >
                <RotateCcw size={14} />
              </button>
            </div>
          </div>

          <div className="playback-row">
            <button
              type="button"
              className="play-btn"
              onClick={() => {
                if (progress >= 0.999) setProgress(0);
                setPlaying((p) => !p);
              }}
              aria-label={playing ? '暂停模拟' : activeIsFlight ? '模拟飞行' : '模拟运行'}
            >
              {playing ? <Pause size={14} /> : <Play size={14} />}
              <span>{playing ? '暂停' : activeIsFlight ? '模拟飞行' : '模拟运行'}</span>
            </button>

            <input
              type="range"
              min={0}
              max={1}
              step={0.001}
              value={progress}
              onChange={(e) => {
                setPlaying(false);
                setProgress(Number(e.target.value));
              }}
              aria-label="模拟运行进度"
              className="progress-slider"
            />

            <span className="mono playback-dist">
              {simDistKm} / {totalDistKm} km
            </span>

            <select
              aria-label="模拟倍速"
              value={speedMult}
              onChange={(e) => setSpeedMult(Number(e.target.value))}
              className="speed-select"
            >
              {activeIsFlight ? (
                <>
                  <option value={100}>100x</option>
                  <option value={300}>300x</option>
                  <option value={1000}>1000x</option>
                  <option value={3000}>3000x</option>
                </>
              ) : (
                <>
                  <option value={60}>60x</option>
                  <option value={300}>300x</option>
                  <option value={1000}>1000x</option>
                </>
              )}
            </select>
          </div>
        </div>
      )}
    </div>
  );
};
