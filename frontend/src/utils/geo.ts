import { Coord } from '../types';

const EARTH_RADIUS_M = 6371008.8;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

export function unwrapPolylineCoords(coords: Coord[], startAnchorLon?: number): Coord[] {
  if (coords.length === 0) return [];
  const out: Coord[] = [];
  let prevLon: number;
  if (typeof startAnchorLon === 'number') {
    let firstLon = coords[0][1];
    while (firstLon - startAnchorLon > 180) firstLon -= 360;
    while (firstLon - startAnchorLon < -180) firstLon += 360;
    out.push([coords[0][0], firstLon]);
    prevLon = firstLon;
  } else {
    out.push([coords[0][0], coords[0][1]]);
    prevLon = coords[0][1];
  }

  for (let i = 1; i < coords.length; i++) {
    let lon = coords[i][1];
    while (lon - prevLon > 180) lon -= 360;
    while (lon - prevLon < -180) lon += 360;
    out.push([coords[i][0], lon]);
    prevLon = lon;
  }
  return out;
}

export function unwrapSegmentsContinuously(
  segments: Coord[][],
  anchorLon?: number,
): Coord[][] {
  let prevLon = anchorLon;
  return segments.map((seg) => {
    const unwrapped = unwrapPolylineCoords(seg, prevLon);
    if (unwrapped.length > 0) {
      prevLon = unwrapped[unwrapped.length - 1][1];
    }
    return unwrapped;
  });
}

export function shiftCoordsLon(coords: Coord[], deltaLon: number): Coord[] {
  return coords.map((c) => [c[0], c[1] + deltaLon]);
}

export function polylineCrossesDateline(unwrapped: Coord[]): boolean {
  if (unwrapped.length === 0) return false;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const c of unwrapped) {
    if (c[1] < minLon) minLon = c[1];
    if (c[1] > maxLon) maxLon = c[1];
  }
  return minLon < -180 || maxLon > 180 || (minLon < 0 && maxLon > 0 && maxLon - minLon > 180);
}

export function haversineM(a: Coord, b: Coord): number {
  const phi1 = toRad(a[0]);
  const phi2 = toRad(b[0]);
  const dphi = toRad(b[0] - a[0]);
  const dlam = toRad(b[1] - a[1]);
  const s =
    Math.sin(dphi / 2) ** 2 +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dlam / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function polylineLengthM(coords: Coord[]): number {
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineM(coords[i - 1], coords[i]);
  }
  return total;
}

/**
 * Project point `p` onto polyline `coords` using local equirectangular approximation
 * around the point latitude so clicking segments inserts via-points in true arc-length order.
 */
export function projectPointOntoPolyline(
  p: Coord,
  coords: Coord[],
): { distanceM: number; cumulativeDistM: number } {
  if (coords.length === 0) {
    return { distanceM: Infinity, cumulativeDistM: 0 };
  }
  if (coords.length === 1) {
    return { distanceM: haversineM(p, coords[0]), cumulativeDistM: 0 };
  }

  const refLatRad = toRad(p[0]);
  const cosLat = Math.max(0.01, Math.cos(refLatRad));
  const mPerDegLat = (Math.PI / 180) * EARTH_RADIUS_M;
  const mPerDegLon = mPerDegLat * cosLat;

  const toXY = (c: Coord): [number, number] => [
    normalizeLon(c[1] - p[1]) * mPerDegLon,
    (c[0] - p[0]) * mPerDegLat,
  ];

  let bestDistM = Infinity;
  let bestCumDistM = 0;
  let runningCumM = 0;

  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const segLenM = haversineM(a, b);
    const [ax, ay] = toXY(a);
    const [bx, by] = toXY(b);
    const vx = bx - ax;
    const vy = by - ay;
    const vLenSq = vx * vx + vy * vy;

    let t = 0;
    if (vLenSq > 1e-9) {
      t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / vLenSq));
    }

    const px = ax + t * vx;
    const py = ay + t * vy;
    const d = Math.hypot(px, py);

    if (d < bestDistM) {
      bestDistM = d;
      bestCumDistM = runningCumM + t * segLenM;
    }

    runningCumM += segLenM;
  }

  return { distanceM: bestDistM, cumulativeDistM: bestCumDistM };
}

/**
 * Given existing via-points and a newly clicked point on the segment polyline,
 * return a new via-points array sorted by arc-length projection along the current polyline.
 */
export function insertViaPointSorted(
  newPoint: Coord,
  existingVias: Coord[],
  polyline: Coord[],
): Coord[] {
  const withProj = [...existingVias, newPoint].map((pt) => ({
    pt,
    cum: projectPointOntoPolyline(pt, polyline).cumulativeDistM,
  }));
  withProj.sort((a, b) => a.cum - b.cum);
  return withProj.map((x) => x.pt);
}

export interface SampledPosition {
  coord: Coord;
  bearingDeg: number;
  distanceM: number;
}

export interface CumulativePolyline {
  coords: Coord[];
  cumDistM: number[];
  totalM: number;
}

export function buildCumulativePolyline(segments: Coord[][]): CumulativePolyline {
  const coords: Coord[] = [];
  const cumDistM: number[] = [];

  for (const seg of segments) {
    for (const pt of seg) {
      if (coords.length > 0) {
        const last = coords[coords.length - 1];
        const d = haversineM(last, pt);
        if (d < 0.05) continue;
        coords.push(pt);
        cumDistM.push(cumDistM[cumDistM.length - 1] + d);
      } else {
        coords.push(pt);
        cumDistM.push(0);
      }
    }
  }

  return {
    coords,
    cumDistM,
    totalM: cumDistM.length > 0 ? cumDistM[cumDistM.length - 1] : 0,
  };
}

export function sampleAlongPolyline(
  poly: CumulativePolyline,
  fraction: number,
): SampledPosition | null {
  if (poly.coords.length === 0) return null;
  if (poly.coords.length === 1 || poly.totalM <= 0) {
    return { coord: poly.coords[0], bearingDeg: 0, distanceM: 0 };
  }

  const clamped = Math.max(0, Math.min(1, fraction));
  const targetM = clamped * poly.totalM;

  let lo = 0;
  let hi = poly.cumDistM.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (poly.cumDistM[mid] <= targetM) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const d0 = poly.cumDistM[lo];
  const d1 = poly.cumDistM[hi];
  const a = poly.coords[lo];
  const b = poly.coords[hi];
  const t = d1 > d0 ? (targetM - d0) / (d1 - d0) : 0;
  const lat = a[0] + (b[0] - a[0]) * t;
  const lon = a[1] + (b[1] - a[1]) * t;

  const dLon = toRad(b[1] - a[1]);
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const bearingDeg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;

  return {
    coord: [lat, lon],
    bearingDeg,
    distanceM: targetM,
  };
}
