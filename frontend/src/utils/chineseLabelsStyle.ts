import type { ExpressionSpecification, StyleSpecification } from 'maplibre-gl';

const ZH_NAME: ExpressionSpecification = [
  'coalesce',
  ['get', 'name:zh-Hans'],
  ['get', 'name:zh'],
  ['get', 'name'],
];

const DARK_HALO = 'rgba(2, 6, 23, 0.88)';

/**
 * Transparent pure WGS-84 vector label & boundary style backed by OpenFreeMap (OpenMapTiles schema).
 * Renders Simplified Chinese place names, provinces, countries, rivers, and lakes over Esri Satellite
 * or Carto Dark without any GCJ-02 offset or API key.
 */
export function createChineseLabelsStyle(): StyleSpecification {
  return {
    version: 8,
    name: 'FogRemover WGS-84 Chinese Labels',
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      openmaptiles: {
        type: 'vector',
        url: 'https://tiles.openfreemap.org/planet',
      },
    },
    layers: [
      {
        id: 'boundary-province',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'boundary',
        filter: [
          'all',
          ['==', ['typeof', ['get', 'admin_level']], 'number'],
          ['>=', ['get', 'admin_level'], 3],
          ['<=', ['get', 'admin_level'], 6],
          ['!=', ['get', 'maritime'], 1],
        ],
        paint: {
          'line-color': 'rgba(255, 255, 255, 0.28)',
          'line-width': 1,
          'line-dasharray': [3, 2],
        },
      },
      {
        id: 'boundary-country',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'boundary',
        filter: [
          'all',
          ['==', ['get', 'admin_level'], 2],
          ['!=', ['get', 'maritime'], 1],
        ],
        paint: {
          'line-color': 'rgba(255, 255, 255, 0.5)',
          'line-width': 1.4,
        },
      },
      {
        id: 'waterway-label-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'waterway',
        minzoom: 8,
        filter: ['has', 'name'],
        layout: {
          'symbol-placement': 'line',
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-max-angle': 30,
        },
        paint: {
          'text-color': '#7dd3fc',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.4,
        },
      },
      {
        id: 'water-name-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'water_name',
        minzoom: 5,
        filter: ['has', 'name'],
        layout: {
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Regular'],
          'text-size': 12,
        },
        paint: {
          'text-color': '#7dd3fc',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.5,
        },
      },
      {
        id: 'place-suburb-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        minzoom: 11,
        filter: [
          'in',
          ['get', 'class'],
          ['literal', ['village', 'suburb', 'quarter', 'neighbourhood']],
        ],
        layout: {
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-max-width': 8,
        },
        paint: {
          'text-color': '#cbd5e1',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.3,
        },
      },
      {
        id: 'place-town-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        minzoom: 8,
        filter: ['==', ['get', 'class'], 'town'],
        layout: {
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 8, 11, 13, 14],
          'text-max-width': 8,
        },
        paint: {
          'text-color': '#e2e8f0',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.4,
        },
      },
      {
        id: 'place-city-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        minzoom: 4,
        filter: ['==', ['get', 'class'], 'city'],
        layout: {
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 4, 11, 8, 14, 12, 16],
          'text-max-width': 8,
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.6,
        },
      },
      {
        id: 'place-state-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        minzoom: 3,
        maxzoom: 9,
        filter: ['==', ['get', 'class'], 'state'],
        layout: {
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 3, 11, 6, 13, 8, 14],
          'text-max-width': 8,
        },
        paint: {
          'text-color': '#fde68a',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.6,
        },
      },
      {
        id: 'place-country-zh',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        minzoom: 1,
        maxzoom: 8,
        filter: ['==', ['get', 'class'], 'country'],
        layout: {
          'text-field': ZH_NAME,
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 1, 11, 4, 15, 7, 18],
          'text-max-width': 8,
        },
        paint: {
          'text-color': '#f8fafc',
          'text-halo-color': DARK_HALO,
          'text-halo-width': 1.8,
        },
      },
    ],
  };
}
