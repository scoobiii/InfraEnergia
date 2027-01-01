import type { Feature, FeatureCollection, Point } from 'geojson';
import {
  Map as MapLibreMap,
  Marker,
  ScaleControl,
  setWorkerUrl,
  type ExpressionSpecification,
  type GeoJSONSource,
  type MapLayerMouseEvent,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { AppUser } from '../lib/authClient';
import {
  Bookmark,
  Check,
  Compass,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  Map as MapIcon,
  MapPin,
  Minus,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VoltageFilterId } from '../lib/sessionValidation';
import {
  GLOBAL_MAP_REGIONS,
  OIM_BASEMAP_OPTIONS,
  OIM_CAMADAS_HEATMAPS,
  OIM_CAMADAS_INFRASTRUCTURE,
  OIM_CAMADAS_OVERLAYS,
  OIM_CAMADAS_VALIDATION,
  buildAcVoltageFilter,
  buildOsmFeatureUrl,
  formatEthanolInspectorCard,
  resolveActiveBasemap,
  type BasemapId,
} from '../lib/mapLayerControls';
import { saveUserAsset } from '../lib/userSessionStore';
import {
  ETHANOL_COLORS,
  LOGUM_DEAL_FACTS,
  computeEthanolNetworkSummary,
  computeEthanolTrucksAvoidedPerDay,
} from '../shared/etanolDutosCatalog';
import {
  OIM_BLACK_MARBLE_URL,
  OIM_COLORS,
  OIM_LEGEND_GROUPS,
  OIM_VECTOR_SOURCES,
  OSM_RASTER_URL,
  SATELLITE_RASTER_URL,
} from '../shared/oimLayersCatalog';
import {
  SINMAPS_LAYERS,
  type OnsBalancePoint,
  type OnsEarPoint,
  type OnsReservoirProperties,
} from '../shared/onsCatalog';
import {
  aggregateSinLatestBalance,
  formatKm,
  formatKv,
  formatMw,
  formatPct,
} from '../utils/onsParsers';
import {
  computeSmartMatchScore,
  rankAndDeduplicateSearchResults,
  resolveSmartZoom,
  type SmartSearchResult,
} from '../utils/smartSearch';
import { parseUserAssetCsvToGeoJson } from '../utils/vucValidator';

interface LayerSummary {
  id: number;
  key: string;
  label: string;
  count: number;
}

interface CustomLayerState {
  name: string;
  count: number;
  skipped: number;
  truncated: boolean;
  data: FeatureCollection<Point, Record<string, string | number | null>>;
}

interface SinMapViewProps {
  layerCounts: LayerSummary[];
  balanceSeries: OnsBalancePoint[];
  latestEar: OnsEarPoint[];
  reservoirsGeoJson: FeatureCollection<Point, OnsReservoirProperties> | null;
  onRefreshSummary: () => void;
  user: AppUser | null;
  sessionLoaded?: boolean;
  initialVoltageFilter?: VoltageFilterId;
  initialLayerPrefs?: Record<string, boolean>;
  onPreferencesChange?: (
    patch: Partial<{ voltageFilter: VoltageFilterId; layerPrefs: Record<string, boolean> }>
  ) => void;
  onCustomLayerChange?: (summary: { name: string; count: number } | null) => void;
  onRequestSignIn?: () => void;
}

interface SelectedFeature {
  sourceLabel: string;
  title: string;
  subtitle: string;
  osmUrl?: string;
  properties: Record<string, unknown>;
}

const BRAZIL_CENTER: [number, number] = [-46.0, -8.0];
const BRAZIL_ZOOM = 2.6;
const BASEMAP_STYLE =
  'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';

const VOLTAGE_FILTERS = [
  { id: 'all', label: 'Todas' },
  { id: 'hvdc', label: 'HVDC' },
  { id: '500', label: '500+' },
  { id: '230', label: '230+' },
  { id: 'low', label: '<230' },
] as const;

const PLANT_TYPE_COLORS: Record<string, string> = {
  UHE: '#38bdf8',
  PCH: '#7dd3fc',
  UTE: '#fb923c',
  EOL: '#34d399',
  UFV: '#facc15',
  UTN: '#f43f5e',
};

const OIM_POWER_COLOR_EXPR: ExpressionSpecification = [
  'case',
  ['any', ['==', ['get', 'frequency'], 0], ['==', ['get', 'frequency'], '0']],
  OIM_COLORS.voltageHvdc,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 550],
  OIM_COLORS.voltage550,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 310],
  OIM_COLORS.voltage310,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 220],
  OIM_COLORS.voltage220,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 132],
  OIM_COLORS.voltage132,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 52],
  OIM_COLORS.voltage52,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 25],
  OIM_COLORS.voltage25,
  ['>=', ['coalesce', ['to-number', ['get', 'voltage']], 0], 10],
  OIM_COLORS.voltage10,
  OIM_COLORS.voltageUnknown,
];

const OIM_PETROLEUM_COLOR_EXPR: ExpressionSpecification = [
  'match',
  ['get', 'substance'],
  'gas',
  OIM_COLORS.gasHigh,
  'oil',
  OIM_COLORS.oil,
  'fuel',
  OIM_COLORS.fuel,
  'hydrogen',
  OIM_COLORS.hydrogen,
  'condensate',
  OIM_COLORS.intermediate,
  'lpg',
  OIM_COLORS.intermediate,
  OIM_COLORS.gasOther,
];

const OIM_WATER_COLOR_EXPR: ExpressionSpecification = [
  'match',
  ['get', 'substance'],
  'water',
  OIM_COLORS.waterFresh,
  'hot_water',
  OIM_COLORS.waterHot,
  'steam',
  OIM_COLORS.waterSteam,
  'wastewater',
  OIM_COLORS.wastewater,
  'sewage',
  OIM_COLORS.wastewater,
  OIM_COLORS.waterFresh,
];

const OIM_OTHER_PIPELINE_COLOR_EXPR: ExpressionSpecification = [
  'match',
  ['get', 'substance'],
  'oxygen',
  OIM_COLORS.oxygen,
  'carbon_dioxide',
  OIM_COLORS.carbonDioxide,
  'nitrogen',
  OIM_COLORS.nitrogen,
  'beer',
  OIM_COLORS.beer,
  OIM_COLORS.otherPipeline,
];

function getOimSourceUrl(id: string): string {
  const src = OIM_VECTOR_SOURCES.find((s) => s.id === id);
  return src?.tileUrlTemplate ?? '';
}

function firstCoordOfFeature(f: Feature): [number, number] | null {
  const g = f.geometry;
  if (!g) return null;
  if (g.type === 'Point') return [g.coordinates[0], g.coordinates[1]];
  if (g.type === 'LineString' && g.coordinates.length > 0) {
    const mid = g.coordinates[Math.floor(g.coordinates.length / 2)];
    return [mid[0], mid[1]];
  }
  if (g.type === 'MultiLineString' && g.coordinates[0]?.length > 0) {
    const mid = g.coordinates[0][Math.floor(g.coordinates[0].length / 2)];
    return [mid[0], mid[1]];
  }
  return null;
}

const DEFAULT_LAYER_PREFS = {
  ons0: true,
  ons1: true,
  ons2: true,
  ons3: true,
  reservoirs: true,
  oimPower: true,
  oimSolar: true,
  oimTelecom: false,
  oimPetroleum: false,
  oimWater: false,
  oimOtherPipeline: false,
  oimBlackMarble: false,
  basemapOsm: true,
  basemapSatellite: false,
  oimLabels: true,
  oimBoundaries: true,
  oimOsmosePower: false,
  oimEthanolPipelines: true,
  oimEthanolPlants: false,
  globeMode: true,
};

function safeSetVisibility(
  map: MapLibreMap,
  layerIds: string[],
  visible: boolean
) {
  const val = visible ? 'visible' : 'none';
  for (const id of layerIds) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, 'visibility', val);
    }
  }
}

function detectWebGL2Support(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    return Boolean(gl);
  } catch {
    return false;
  }
}

export function SinMapView({
  layerCounts,
  balanceSeries,
  latestEar,
  reservoirsGeoJson,
  onRefreshSummary,
  user,
  sessionLoaded,
  initialVoltageFilter,
  initialLayerPrefs,
  onPreferencesChange,
  onCustomLayerChange,
  onRequestSignIn,
}: SinMapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const searchMarkerRef = useRef<Marker | null>(null);
  const styleReadyRef = useRef(false);
  const baseLabelLayerIdsRef = useRef<string[]>([]);
  const baseBoundaryLayerIdsRef = useRef<string[]>([]);

  const [mapReady, setMapReady] = useState(false);
  const [loadingLayers, setLoadingLayers] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);

  const [panelOpen, setPanelOpen] = useState(true);
  const [oimLayersOpen, setOimLayersOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const [voltageFilter, setVoltageFilter] = useState<VoltageFilterId>(
    initialVoltageFilter ?? 'all'
  );
  const [layerPrefs, setLayerPrefs] = useState<typeof DEFAULT_LAYER_PREFS>(() => ({
    ...DEFAULT_LAYER_PREFS,
    ...(initialLayerPrefs ?? {}),
  }));

  const [selected, setSelected] = useState<SelectedFeature | null>(null);
  const [savingAsset, setSavingAsset] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Loaded local SINmaps GeoJSON features for smart client search
  const [onsCollections, setOnsCollections] = useState<
    Partial<Record<0 | 1 | 2 | 3, FeatureCollection>>
  >({});

  // Live official EtanolDutos (Infra S.A. / ANP) collections
  const [ethanolPipelines, setEthanolPipelines] = useState<FeatureCollection | null>(null);
  const [ethanolTerminals, setEthanolTerminals] = useState<FeatureCollection<Point> | null>(null);
  const [ethanolPlants, setEthanolPlants] = useState<FeatureCollection<Point> | null>(null);
  const [ethanolError, setEthanolError] = useState<string | null>(null);

  // Custom user layer state (CSV / GeoJSON)
  const [customLayer, setCustomLayer] = useState<CustomLayerState | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  // Global Smart Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [remoteHits, setRemoteHits] = useState<SmartSearchResult[]>([]);
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [providerStats, setProviderStats] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  // Firestore hydration guard so initial mount doesn't overwrite saved prefs
  const justHydratedRef = useRef(false);
  const lastSyncedPrefsRef = useRef('');

  useEffect(() => {
    if (!sessionLoaded) return;
    justHydratedRef.current = true;
    if (initialVoltageFilter) setVoltageFilter(initialVoltageFilter);
    if (initialLayerPrefs) {
      setLayerPrefs((prev) => ({ ...prev, ...initialLayerPrefs }));
    }
    lastSyncedPrefsRef.current = JSON.stringify({
      voltageFilter: initialVoltageFilter ?? voltageFilter,
      layerPrefs: { ...DEFAULT_LAYER_PREFS, ...(initialLayerPrefs ?? {}) },
    });
  }, [sessionLoaded, initialVoltageFilter, initialLayerPrefs]);

  useEffect(() => {
    if (!user || !onPreferencesChange || !sessionLoaded) return;
    if (justHydratedRef.current) {
      justHydratedRef.current = false;
      return;
    }
    const serialized = JSON.stringify({ voltageFilter, layerPrefs });
    if (serialized === lastSyncedPrefsRef.current) return;
    lastSyncedPrefsRef.current = serialized;
    onPreferencesChange({ voltageFilter, layerPrefs });
  }, [user, sessionLoaded, voltageFilter, layerPrefs, onPreferencesChange]);

  const latestSin = useMemo(
    () => aggregateSinLatestBalance(balanceSeries),
    [balanceSeries]
  );

  const weightedEarPct = useMemo(() => {
    if (!latestEar.length) return null;
    const totalMax = latestEar.reduce((s, r) => s + (r.ear_max_subsistema || 0), 0);
    if (totalMax <= 0) {
      return latestEar.reduce((s, r) => s + r.ear_verif_subsistema_percentual, 0) / latestEar.length;
    }
    return (
      latestEar.reduce(
        (s, r) => s + r.ear_verif_subsistema_percentual * (r.ear_max_subsistema || 0),
        0
      ) / totalMax
    );
  }, [latestEar]);

  const totalSinAssets = useMemo(
    () => layerCounts.reduce((sum, l) => sum + l.count, 0),
    [layerCounts]
  );

  const countByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of layerCounts) map.set(l.key, l.count);
    return map;
  }, [layerCounts]);

  // Helper to apply visibility & projection to MapLibre map
  const applyLayerState = useCallback(
    (map: MapLibreMap) => {
      if (!styleReadyRef.current) return;
      const activeBasemap = resolveActiveBasemap(layerPrefs);
      try {
        map.setProjection({ type: layerPrefs.globeMode ? 'globe' : 'mercator' });
        if (layerPrefs.globeMode && typeof map.setSky === 'function') {
          if (activeBasemap === 'osm' && !layerPrefs.oimBlackMarble) {
            map.setSky({
              'sky-color': '#60a5fa',
              'horizon-color': '#dbeafe',
              'fog-color': '#eff6ff',
              'sky-horizon-blend': 0.55,
              'horizon-fog-blend': 0.45,
            });
          } else {
            map.setSky({
              'sky-color': '#081226',
              'horizon-color': '#1d4ed8',
              'fog-color': '#0b1930',
              'sky-horizon-blend': 0.5,
              'horizon-fog-blend': 0.4,
            });
          }
        }
      } catch (err) {
        console.warn('[SinMapView] projection/sky fallback:', err);
      }

      if (map.getLayer('ons-ac-lines')) {
        map.setFilter('ons-ac-lines', buildAcVoltageFilter(voltageFilter, layerPrefs.ons2));
      }
      if (map.getLayer('ons-hvdc-lines')) {
        const showHvdc =
          layerPrefs.ons3 && (voltageFilter === 'all' || voltageFilter === 'hvdc');
        safeSetVisibility(map, ['ons-hvdc-lines'], showHvdc);
      }
      safeSetVisibility(map, ['ons-substations-layer'], layerPrefs.ons1);
      safeSetVisibility(map, ['ons-plants-layer'], layerPrefs.ons0);
      safeSetVisibility(map, ['ons-reservoirs-layer'], layerPrefs.reservoirs);

      safeSetVisibility(
        map,
        ['oim-power-line', 'oim-power-substation', 'oim-power-plant'],
        layerPrefs.oimPower
      );
      safeSetVisibility(map, ['oim-power-issues'], layerPrefs.oimOsmosePower);
      safeSetVisibility(
        map,
        ['etanoldutos-lines', 'etanoldutos-lines-branch', 'etanoldutos-terminals'],
        layerPrefs.oimEthanolPipelines
      );
      safeSetVisibility(map, ['etanoldutos-plants'], layerPrefs.oimEthanolPlants);
      safeSetVisibility(map, ['oim-solar-heatmap'], layerPrefs.oimSolar);
      safeSetVisibility(
        map,
        ['oim-telecom-line', 'oim-telecom-dc'],
        layerPrefs.oimTelecom
      );
      safeSetVisibility(
        map,
        ['oim-petroleum-line', 'oim-petroleum-site'],
        layerPrefs.oimPetroleum
      );
      safeSetVisibility(
        map,
        ['oim-water-line', 'oim-water-reservoir'],
        layerPrefs.oimWater
      );
      safeSetVisibility(map, ['oim-other-pipeline-line'], layerPrefs.oimOtherPipeline);
      safeSetVisibility(map, ['basemap-osm-layer'], activeBasemap === 'osm');
      safeSetVisibility(map, ['basemap-satellite-layer'], activeBasemap === 'satellite');
      safeSetVisibility(map, ['oim-black-marble-layer'], layerPrefs.oimBlackMarble);
      // Daylight OSM raster already includes dark-ink labels; keep Carto light-ink labels for satellite/dark/night lights
      const showVectorLabels =
        layerPrefs.oimLabels && (activeBasemap !== 'osm' || layerPrefs.oimBlackMarble);
      safeSetVisibility(map, baseLabelLayerIdsRef.current, showVectorLabels);
      safeSetVisibility(map, baseBoundaryLayerIdsRef.current, layerPrefs.oimBoundaries);
    },
    [layerPrefs, voltageFilter]
  );

  // Initialize MapLibre Globe + all 6 live OpenInfraMap vector tile sources
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    if (!detectWebGL2Support()) {
      setWebglError(
        'WebGL2 is required to display this map, but this browser/GPU environment did not provide a WebGL2 context.'
      );
      return;
    }

    setWebglError(null);
    setWorkerUrl(maplibreWorkerUrl);

    const containerEl = containerRef.current;
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container: containerEl,
        style: BASEMAP_STYLE,
        center: BRAZIL_CENTER,
        zoom: BRAZIL_ZOOM,
        pitch: 0,
        attributionControl: { compact: true },
        maxZoom: 18,
        minZoom: 1.3,
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'WebGL2 indisponível para inicializar o mapa 3D.';
      setWebglError(msg);
      return;
    }

    map.addControl(new ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left');
    mapRef.current = map;

    const handleContextLost = (evt: Event) => {
      evt.preventDefault();
      setWebglError('O contexto WebGL2 foi perdido pelo driver gráfico. Recarregue a página ou ative aceleração por hardware.');
    };
    map.getCanvas().addEventListener('webglcontextlost', handleContextLost);

    const resizeObserver = new ResizeObserver(() => {
      if (mapRef.current) mapRef.current.resize();
    });
    resizeObserver.observe(containerEl);

    let styleErrorCount = 0;
    map.on('error', (evt) => {
      const msg = evt.error?.message ?? String(evt.error ?? 'Erro desconhecido no mapa');
      // Ignore individual missing vector tiles over empty ocean zones
      if (/404|Failed to fetch.*\/map\//i.test(msg)) return;
      styleErrorCount += 1;
      console.error('[SinMapView] MapLibre error:', msg);
      if (!styleReadyRef.current && styleErrorCount === 1) {
        setLoadError(`Falha ao inicializar mapa base: ${msg}`);
      }
    });

    map.on('load', () => {
      styleReadyRef.current = true;
      map.resize();

      // Catalog base style label & boundary layers so Overlays (Rótulos / Limites) toggle independently
      const styleLayers = map.getStyle()?.layers ?? [];
      const labelIds: string[] = [];
      const boundaryIds: string[] = [];
      for (const layer of styleLayers) {
        if (layer.type === 'symbol') {
          labelIds.push(layer.id);
        }
        const sourceLayer =
          'source-layer' in layer && typeof layer['source-layer'] === 'string'
            ? layer['source-layer']
            : '';
        if (
          layer.type === 'line' &&
          /(boundary|admin|border)/i.test(`${layer.id} ${sourceLayer}`)
        ) {
          boundaryIds.push(layer.id);
        }
      }
      baseLabelLayerIdsRef.current = labelIds;
      baseBoundaryLayerIdsRef.current = boundaryIds;
      const firstOverlayId = boundaryIds[0] ?? labelIds[0];

      // Daylight OpenStreetMap raster basemap (default, non-mandatory night lights)
      map.addSource('basemap-osm', {
        type: 'raster',
        tiles: [OSM_RASTER_URL],
        tileSize: 256,
        maxzoom: 19,
        attribution: '© OpenStreetMap contributors',
      });
      map.addLayer(
        {
          id: 'basemap-osm-layer',
          type: 'raster',
          source: 'basemap-osm',
          layout: { visibility: 'visible' },
          paint: { 'raster-opacity': 1 },
        },
        firstOverlayId
      );

      // Global Satellite raster basemap (Esri World Imagery)
      map.addSource('basemap-satellite', {
        type: 'raster',
        tiles: [SATELLITE_RASTER_URL],
        tileSize: 256,
        maxzoom: 18,
        attribution: 'Esri, Maxar, Earthstar Geographics',
      });
      map.addLayer(
        {
          id: 'basemap-satellite-layer',
          type: 'raster',
          source: 'basemap-satellite',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 1 },
        },
        firstOverlayId
      );

      // Optional NASA Black Marble 2024 night lights overlay (off by default, works over any basemap)
      map.addSource('oim-black-marble', {
        type: 'raster',
        tiles: [OIM_BLACK_MARBLE_URL],
        tileSize: 256,
        maxzoom: 8,
        attribution: 'NASA Black Marble / OpenInfraMap',
      });
      map.addLayer(
        {
          id: 'oim-black-marble-layer',
          type: 'raster',
          source: 'oim-black-marble',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.88 },
        },
        firstOverlayId
      );

      // 1. OpenInfraMap Solar Heatmap (global OSM PV beyond ONS)
      map.addSource('oim-solar-src', {
        type: 'vector',
        tiles: [getOimSourceUrl('solar_heatmap')],
        minzoom: 0,
        maxzoom: 12,
      });
      map.addLayer({
        id: 'oim-solar-heatmap',
        type: 'heatmap',
        source: 'oim-solar-src',
        'source-layer': 'power_heatmap_solar',
        paint: {
          'heatmap-weight': 0.65,
          'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 1, 0.45, 6, 0.9, 10, 1.4],
          'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 1, 3, 5, 8, 9, 14, 12, 20],
          'heatmap-opacity': 0.36,
          'heatmap-color': [
            'interpolate',
            ['linear'],
            ['heatmap-density'],
            0,
            'rgba(0,0,0,0)',
            0.2,
            'rgba(217,119,6,0.16)',
            0.55,
            'rgba(245,158,11,0.44)',
            0.85,
            'rgba(251,191,36,0.68)',
            1,
            'rgba(254,240,138,0.85)',
          ],
        },
      });

      // 2. OpenInfraMap Power
      map.addSource('oim-power-src', {
        type: 'vector',
        tiles: [getOimSourceUrl('power')],
        minzoom: 2,
        maxzoom: 14,
      });
      map.addLayer({
        id: 'oim-power-line',
        type: 'line',
        source: 'oim-power-src',
        'source-layer': 'power_line',
        paint: {
          'line-color': OIM_POWER_COLOR_EXPR,
          'line-width': ['interpolate', ['linear'], ['zoom'], 2, 0.55, 8, 1.4, 14, 2.6],
          'line-opacity': 0.72,
        },
      });
      map.addLayer({
        id: 'oim-power-substation',
        type: 'circle',
        source: 'oim-power-src',
        'source-layer': 'power_substation_point',
        minzoom: 6,
        paint: {
          'circle-color': OIM_COLORS.plantFill,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 2, 13, 5],
          'circle-stroke-width': 0.8,
          'circle-stroke-color': '#0b0f17',
          'circle-opacity': 0.85,
        },
      });
      map.addLayer({
        id: 'oim-power-plant',
        type: 'circle',
        source: 'oim-power-src',
        'source-layer': 'power_plant_point',
        minzoom: 5,
        paint: {
          'circle-color': '#38bdf8',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2.2, 12, 6],
          'circle-stroke-width': 1,
          'circle-stroke-color': '#0f172a',
          'circle-opacity': 0.88,
        },
      });
      map.addLayer({
        id: 'oim-power-issues',
        type: 'circle',
        source: 'oim-power-src',
        'source-layer': 'issues',
        layout: { visibility: 'none' },
        minzoom: 4,
        paint: {
          'circle-color': '#f97316',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 3, 12, 6.5],
          'circle-stroke-width': 1.2,
          'circle-stroke-color': '#fff7ed',
          'circle-opacity': 0.92,
        },
      });

      // 3. OpenInfraMap Telecoms
      map.addSource('oim-telecom-src', {
        type: 'vector',
        tiles: [getOimSourceUrl('telecoms')],
        minzoom: 2,
        maxzoom: 14,
      });
      map.addLayer({
        id: 'oim-telecom-line',
        type: 'line',
        source: 'oim-telecom-src',
        'source-layer': 'telecoms_communication_line',
        layout: { visibility: 'none' },
        paint: {
          'line-color': OIM_COLORS.telecomLine,
          'line-width': 1.5,
          'line-opacity': 0.85,
        },
      });
      map.addLayer({
        id: 'oim-telecom-dc',
        type: 'circle',
        source: 'oim-telecom-src',
        'source-layer': 'telecoms_data_center',
        layout: { visibility: 'none' },
        paint: {
          'circle-color': OIM_COLORS.dataCenter,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2.5, 12, 6],
          'circle-stroke-width': 0.8,
          'circle-stroke-color': '#0b0f17',
        },
      });

      // 4. OpenInfraMap Petroleum & Gas
      map.addSource('oim-petroleum-src', {
        type: 'vector',
        tiles: [getOimSourceUrl('petroleum')],
        minzoom: 2,
        maxzoom: 14,
      });
      map.addLayer({
        id: 'oim-petroleum-line',
        type: 'line',
        source: 'oim-petroleum-src',
        'source-layer': 'petroleum_pipeline',
        layout: { visibility: 'none' },
        paint: {
          'line-color': OIM_PETROLEUM_COLOR_EXPR,
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.1, 10, 2.4],
          'line-opacity': 0.88,
        },
      });
      map.addLayer({
        id: 'oim-petroleum-site',
        type: 'circle',
        source: 'oim-petroleum-src',
        'source-layer': 'petroleum_site',
        layout: { visibility: 'none' },
        paint: {
          'circle-color': OIM_COLORS.oil,
          'circle-radius': 4,
          'circle-stroke-width': 0.8,
          'circle-stroke-color': '#fde68a',
        },
      });

      // 5. OpenInfraMap Water & Wastewater
      map.addSource('oim-water-src', {
        type: 'vector',
        tiles: [getOimSourceUrl('water')],
        minzoom: 3,
        maxzoom: 14,
      });
      map.addLayer({
        id: 'oim-water-line',
        type: 'line',
        source: 'oim-water-src',
        'source-layer': 'water_pipeline',
        layout: { visibility: 'none' },
        paint: {
          'line-color': OIM_WATER_COLOR_EXPR,
          'line-width': 1.4,
          'line-opacity': 0.85,
        },
      });
      map.addLayer({
        id: 'oim-water-reservoir',
        type: 'circle',
        source: 'oim-water-src',
        'source-layer': 'water_reservoir_point',
        layout: { visibility: 'none' },
        paint: {
          'circle-color': OIM_COLORS.reservoir,
          'circle-radius': 3.5,
          'circle-stroke-width': 0.7,
          'circle-stroke-color': '#0b0f17',
        },
      });

      // 6. OpenInfraMap Other Pipelines
      map.addSource('oim-other-pipeline-src', {
        type: 'vector',
        tiles: [getOimSourceUrl('other_pipeline')],
        minzoom: 3,
        maxzoom: 14,
      });
      map.addLayer({
        id: 'oim-other-pipeline-line',
        type: 'line',
        source: 'oim-other-pipeline-src',
        'source-layer': 'other_pipeline',
        layout: { visibility: 'none' },
        paint: {
          'line-color': OIM_OTHER_PIPELINE_COLOR_EXPR,
          'line-width': 1.8,
          'line-opacity': 0.9,
        },
      });

      // ONS SINmaps GeoJSON sources
      map.addSource('ons-ac', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'ons-ac-lines',
        type: 'line',
        source: 'ons-ac',
        paint: {
          'line-color': [
            'case',
            ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 550],
            OIM_COLORS.voltage550,
            ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 310],
            OIM_COLORS.voltage310,
            ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 220],
            OIM_COLORS.voltage220,
            ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 132],
            OIM_COLORS.voltage132,
            OIM_COLORS.voltage52,
          ],
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.0, 7, 2.2, 12, 3.2],
          'line-opacity': 0.92,
        },
      });

      map.addSource('ons-hvdc', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'ons-hvdc-lines',
        type: 'line',
        source: 'ons-hvdc',
        paint: {
          'line-color': OIM_COLORS.voltageHvdc,
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 2.2, 8, 3.8],
          'line-dasharray': [2, 1],
          'line-opacity': 0.98,
        },
      });

      map.addSource('ons-substations', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'ons-substations-layer',
        type: 'circle',
        source: 'ons-substations',
        paint: {
          'circle-color': '#e2e8f0',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 1.8, 8, 4.2, 12, 6.5],
          'circle-stroke-width': 1,
          'circle-stroke-color': '#0b0f17',
          'circle-opacity': 0.92,
        },
      });

      map.addSource('ons-plants', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'ons-plants-layer',
        type: 'circle',
        source: 'ons-plants',
        paint: {
          'circle-color': [
            'match',
            ['get', 'TP_USINA'],
            'UHE',
            PLANT_TYPE_COLORS.UHE,
            'PCH',
            PLANT_TYPE_COLORS.PCH,
            'UTE',
            PLANT_TYPE_COLORS.UTE,
            'EOL',
            PLANT_TYPE_COLORS.EOL,
            'UFV',
            PLANT_TYPE_COLORS.UFV,
            'UTN',
            PLANT_TYPE_COLORS.UTN,
            '#38bdf8',
          ],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2.6, 8, 5.2, 12, 8],
          'circle-stroke-width': 1.2,
          'circle-stroke-color': '#0b0f17',
        },
      });

      map.addSource('ons-reservoirs', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'ons-reservoirs-layer',
        type: 'circle',
        source: 'ons-reservoirs',
        paint: {
          'circle-color': OIM_COLORS.reservoir,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2.2, 8, 4.6],
          'circle-stroke-width': 0.8,
          'circle-stroke-color': '#bae6fd',
          'circle-opacity': 0.8,
        },
      });

      // Custom imported user layer (CSV / GeoJSON)
      map.addSource('user-custom', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'user-custom-layer',
        type: 'circle',
        source: 'user-custom',
        paint: {
          'circle-color': '#22d3ee',
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2.5, 10, 5.5],
          'circle-stroke-width': 1,
          'circle-stroke-color': '#083344',
          'circle-opacity': 0.9,
        },
      });

      // Etanoldutos (Infra S.A. / ONTL + ANP official GeoServer WFS)
      map.addSource('etanoldutos-pipelines-src', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'etanoldutos-lines',
        type: 'line',
        source: 'etanoldutos-pipelines-src',
        filter: ['!=', ['get', 'corridor_role'], 'ramal_metropolitano_sp'],
        paint: {
          'line-color': [
            'match',
            ['get', 'corridor_role'],
            'corredor_logum_osbra',
            ETHANOL_COLORS.corridorLogum,
            ETHANOL_COLORS.transpetroIntegration,
          ],
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 2.4, 7, 3.8, 12, 5.2],
          'line-opacity': 0.95,
        },
      });
      map.addLayer({
        id: 'etanoldutos-lines-branch',
        type: 'line',
        source: 'etanoldutos-pipelines-src',
        filter: ['==', ['get', 'corridor_role'], 'ramal_metropolitano_sp'],
        paint: {
          'line-color': ETHANOL_COLORS.urbanBranch,
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 2.2, 8, 3.6, 12, 4.8],
          'line-dasharray': [2, 1.4],
          'line-opacity': 0.95,
        },
      });

      map.addSource('etanoldutos-terminals-src', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'etanoldutos-terminals',
        type: 'circle',
        source: 'etanoldutos-terminals-src',
        paint: {
          'circle-color': [
            'match',
            ['get', 'terminal_role'],
            'logum_terminal',
            ETHANOL_COLORS.terminalLogum,
            'transpetro_maritimo',
            ETHANOL_COLORS.terminalMaritime,
            ETHANOL_COLORS.terminalTranspetro,
          ],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.6, 8, 6.2, 12, 8.5],
          'circle-stroke-width': 1.4,
          'circle-stroke-color': '#ecfdf5',
          'circle-opacity': 0.96,
        },
      });

      map.addSource('etanoldutos-plants-src', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'etanoldutos-plants',
        type: 'circle',
        source: 'etanoldutos-plants-src',
        layout: { visibility: 'none' },
        paint: {
          'circle-color': ETHANOL_COLORS.ethanolPlant,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2.4, 8, 4.8, 12, 7],
          'circle-stroke-width': 0.9,
          'circle-stroke-color': '#451a03',
          'circle-opacity': 0.9,
        },
      });

      const inspectableLayers = [
        'etanoldutos-terminals',
        'etanoldutos-lines',
        'etanoldutos-lines-branch',
        'etanoldutos-plants',
        'ons-hvdc-lines',
        'ons-ac-lines',
        'ons-plants-layer',
        'ons-substations-layer',
        'ons-reservoirs-layer',
        'user-custom-layer',
        'oim-power-line',
        'oim-power-substation',
        'oim-power-plant',
        'oim-power-issues',
        'oim-telecom-line',
        'oim-telecom-dc',
        'oim-petroleum-line',
        'oim-petroleum-site',
        'oim-water-line',
        'oim-water-reservoir',
        'oim-other-pipeline-line',
      ];

      map.on('click', (e: MapLayerMouseEvent) => {
        const hitLayers = inspectableLayers.filter((id) => Boolean(map.getLayer(id)));
        const features = map.queryRenderedFeatures(e.point, { layers: hitLayers });
        const top = features[0];
        if (!top) return;

        const props = (top.properties ?? {}) as Record<string, unknown>;
        const lid = top.layer.id;
        setSavedNotice(null);

        if (lid === 'ons-ac-lines' || lid === 'ons-hvdc-lines') {
          setSelected({
            sourceLabel: lid === 'ons-hvdc-lines' ? 'ONS SINmaps · HVDC' : 'ONS SINmaps · LT CA',
            title: String(props.NOM_LINHA || props.NOM_LONG || props.NOME || 'Linha de Transmissão'),
            subtitle: `${formatKv(Number(props.VN ?? 0))} · ${formatKm(Number(props.EXTENSAO ?? 0))}`,
            properties: props,
          });
          return;
        }
        if (lid === 'ons-substations-layer') {
          setSelected({
            sourceLabel: 'ONS SINmaps · Subestação',
            title: String(props.NOM_SUB || props.NOME || 'Subestação'),
            subtitle: String(props.AGE_PRINC || props.NOM_OPER || props.SIGLA_SE || ''),
            properties: props,
          });
          return;
        }
        if (lid === 'ons-plants-layer') {
          setSelected({
            sourceLabel: 'ONS SINmaps · Usina',
            title: String(props.NOM_USINA || props.NOME || 'Usina'),
            subtitle: `${String(props.TP_USINA || '')} · ${String(props.POT_TOTAL ?? '')}`,
            properties: props,
          });
          return;
        }
        if (lid === 'ons-reservoirs-layer') {
          setSelected({
            sourceLabel: 'ONS Open Data · Reservatório',
            title: String(props.nom_reservatorio || 'Reservatório'),
            subtitle: `${String(props.nom_bacia || '')} · ${String(props.id_subsistema || '')}`,
            properties: props,
          });
          return;
        }
        if (lid === 'user-custom-layer') {
          const firstVal = Object.values(props).find((v) => v !== null && v !== '');
          setSelected({
            sourceLabel: `Camada Importada · ${customLayer?.name || 'Usuário'}`,
            title: String(props.Nome || props.nome || props.name || firstVal || 'Ponto importado'),
            subtitle: `${e.lngLat.lat.toFixed(4)}, ${e.lngLat.lng.toFixed(4)}`,
            properties: props,
          });
          return;
        }

        if (
          lid === 'etanoldutos-lines' ||
          lid === 'etanoldutos-lines-branch' ||
          lid === 'etanoldutos-terminals' ||
          lid === 'etanoldutos-plants'
        ) {
          const normalizedLid =
            lid === 'etanoldutos-lines-branch' ? 'etanoldutos-lines' : lid;
          const card = formatEthanolInspectorCard(normalizedLid, props);
          setSelected({ ...card, properties: props });
          return;
        }

        if (lid === 'oim-power-issues') {
          const osmUrl = buildOsmFeatureUrl(props.osm_id ?? props.id, top.geometry.type);
          setSelected({
            sourceLabel: 'OpenInfraMap · Osmose QA',
            title: String(props.title || props.subtitle || props.item || 'Alerta de validação OSM'),
            subtitle: [
              props.class ? `Classe ${String(props.class)}` : '',
              props.level ? `Nível ${String(props.level)}` : '',
            ]
              .filter(Boolean)
              .join(' · '),
            osmUrl,
            properties: props,
          });
          return;
        }

        // OpenInfraMap vector feature live OSM tag inspection
        const osmUrl = buildOsmFeatureUrl(props.osm_id ?? props.id, top.geometry.type);
        setSelected({
          sourceLabel: `OpenInfraMap · ${lid.replace(/^oim-/, '').replace(/-/g, ' ')}`,
          title: String(props.name || props.operator || props.substance || 'Feição OpenInfraMap'),
          subtitle: [
            props.voltage ? `${props.voltage} kV` : '',
            props.source ? String(props.source) : '',
            props.substance ? String(props.substance) : '',
            props.operator ? String(props.operator) : '',
          ]
            .filter(Boolean)
            .join(' · '),
          osmUrl,
          properties: props,
        });
      });

      for (const lid of inspectableLayers) {
        map.on('mouseenter', lid, () => {
          map.getCanvas().style.cursor = 'pointer';
        });
        map.on('mouseleave', lid, () => {
          map.getCanvas().style.cursor = '';
        });
      }

      setMapReady(true);
    });

    return () => {
      resizeObserver.disconnect();
      map.getCanvas().removeEventListener('webglcontextlost', handleContextLost);
      searchMarkerRef.current?.remove();
      searchMarkerRef.current = null;
      map.remove();
      mapRef.current = null;
      styleReadyRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply projection / layer visibility changes reactively
  useEffect(() => {
    const map = mapRef.current;
    if (map && mapReady) {
      applyLayerState(map);
    }
  }, [mapReady, applyLayerState]);

  // Load ONS SINmaps GeoJSON layers once map is ready
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    let cancelled = false;

    async function loadSinmaps() {
      setLoadingLayers(true);
      setLoadError(null);
      try {
        const ids: Array<0 | 1 | 2 | 3> = [2, 3, 1, 0];
        const responses = await Promise.all(
          ids.map(async (id) => {
            const r = await fetch(`/api/sinmaps/geojson/${id}`);
            if (!r.ok) throw new Error(`Falha SINmaps camada ${id} (HTTP ${r.status})`);
            const data = (await r.json()) as FeatureCollection;
            return { id, data };
          })
        );
        if (cancelled) return;

        const nextCollections: Partial<Record<0 | 1 | 2 | 3, FeatureCollection>> = {};
        for (const item of responses) {
          nextCollections[item.id] = item.data;
          const srcId =
            item.id === 2
              ? 'ons-ac'
              : item.id === 3
                ? 'ons-hvdc'
                : item.id === 1
                  ? 'ons-substations'
                  : 'ons-plants';
          const activeMap = mapRef.current;
          const source = activeMap?.getSource(srcId) as GeoJSONSource | undefined;
          if (source) source.setData(item.data);
        }
        setOnsCollections(nextCollections);
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : 'Erro ao carregar GeoJSON do SINmaps.'
          );
        }
      } finally {
        if (!cancelled) setLoadingLayers(false);
      }
    }

    void loadSinmaps();
    return () => {
      cancelled = true;
    };
  }, [mapReady]);

  // Load live official EtanolDutos topology (Infra S.A. / ONTL + ANP GeoServer WFS)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    let cancelled = false;

    async function loadEtanolDutos() {
      setEthanolError(null);
      try {
        const [pResp, tResp, uResp] = await Promise.all([
          fetch('/api/etanoldutos/pipelines'),
          fetch('/api/etanoldutos/terminals'),
          fetch('/api/etanoldutos/plants'),
        ]);
        if (!pResp.ok) throw new Error(`Dutos Infra S.A. HTTP ${pResp.status}`);
        if (!tResp.ok) throw new Error(`Terminais ANP HTTP ${tResp.status}`);
        if (!uResp.ok) throw new Error(`Usinas ANP HTTP ${uResp.status}`);
        const [pData, tData, uData] = (await Promise.all([
          pResp.json(),
          tResp.json(),
          uResp.json(),
        ])) as [FeatureCollection, FeatureCollection<Point>, FeatureCollection<Point>];
        if (cancelled) return;

        const activeMap = mapRef.current;
        (activeMap?.getSource('etanoldutos-pipelines-src') as GeoJSONSource | undefined)?.setData(pData);
        (activeMap?.getSource('etanoldutos-terminals-src') as GeoJSONSource | undefined)?.setData(tData);
        (activeMap?.getSource('etanoldutos-plants-src') as GeoJSONSource | undefined)?.setData(uData);

        setEthanolPipelines(pData);
        setEthanolTerminals(tData);
        setEthanolPlants(uData);
      } catch (err) {
        if (!cancelled) {
          setEthanolError(
            err instanceof Error ? err.message : 'Erro ao carregar malha de etanoldutos.'
          );
        }
      }
    }

    void loadEtanolDutos();
    return () => {
      cancelled = true;
    };
  }, [mapReady]);

  const ethanolSummary = useMemo(
    () => computeEthanolNetworkSummary(ethanolPipelines, ethanolTerminals, ethanolPlants),
    [ethanolPipelines, ethanolTerminals, ethanolPlants]
  );

  // Sync reservoirs GeoJSON
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !reservoirsGeoJson) return;
    const src = map.getSource('ons-reservoirs') as GeoJSONSource | undefined;
    if (src) src.setData(reservoirsGeoJson);
  }, [mapReady, reservoirsGeoJson]);

  // Sync custom layer GeoJSON
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const src = map.getSource('user-custom') as GeoJSONSource | undefined;
    if (src) {
      src.setData(customLayer?.data ?? { type: 'FeatureCollection', features: [] });
    }
  }, [mapReady, customLayer]);

  // Local intelligent SINmaps matches (normalized, abbreviation-expanded, typo-tolerant)
  const localSinMatches = useMemo<SmartSearchResult[]>(() => {
    const q = searchQuery.trim();
    if (q.length < 2) return [];
    const results: SmartSearchResult[] = [];

    const pushFrom = (
      id: 0 | 1 | 2 | 3,
      category: SmartSearchResult['category'],
      categoryLabel: string
    ) => {
      const fc = onsCollections[id];
      if (!fc) return;
      for (const f of fc.features) {
        const p = (f.properties ?? {}) as Record<string, unknown>;
        const title = String(
          p.NOM_USINA || p.NOM_SUB || p.NOM_LINHA || p.NOM_LONG || p.NOME || ''
        ).trim();
        if (!title) continue;
        const subtitle = [
          p.TP_USINA ? String(p.TP_USINA) : '',
          p.VN ? `${p.VN} kV` : '',
          p.AGE_PRINC ? String(p.AGE_PRINC) : '',
          p.SIGLA_SE ? String(p.SIGLA_SE) : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const score = computeSmartMatchScore(q, title, subtitle, 12);
        if (score < 62) continue;
        const coords = firstCoordOfFeature(f);
        if (!coords) continue;
        results.push({
          id: `sin-${id}-${String(p.OBJECTID ?? title)}`,
          provider: 'sinmaps',
          category,
          categoryLabel,
          title,
          subtitle,
          countryCode: 'BR',
          lon: coords[0],
          lat: coords[1],
          zoom: resolveSmartZoom(category),
          score,
          voltageKv: p.VN ? Number(p.VN) || null : null,
          sourceRef: 'ONS SINmaps',
        });
      }
    };

    pushFrom(0, 'ons_plant', 'Usina SIN');
    pushFrom(1, 'ons_substation', 'Subestação SIN');
    pushFrom(2, 'ons_line', 'LT SIN');
    pushFrom(3, 'ons_line', 'HVDC SIN');
    return results.sort((a, b) => b.score - a.score).slice(0, 8);
  }, [searchQuery, onsCollections]);

  const runRemoteSmartSearch = useCallback((rawQuery: string, mode: 'autocomplete' | 'full') => {
    const q = rawQuery.trim();
    if (q.length < 2) {
      setRemoteHits([]);
      setProviderStats(null);
      setSearchBusy(false);
      return;
    }

    searchAbortRef.current?.abort();
    const ctrl = new AbortController();
    searchAbortRef.current = ctrl;
    setSearchBusy(true);

    const center = mapRef.current?.getCenter();
    const qs = new URLSearchParams({ q, limit: '16', mode });
    if (center) {
      qs.set('lat', center.lat.toFixed(4));
      qs.set('lon', center.lng.toFixed(4));
    }

    void fetch(`/api/search/smart?${qs.toString()}`, { signal: ctrl.signal })
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return (await resp.json()) as {
          mode: 'autocomplete' | 'full';
          results: SmartSearchResult[];
          providers: {
            oim: { ok: boolean; count: number };
            nominatim: { ok: boolean; count: number; skipped?: boolean };
            photon: { ok: boolean; count: number };
          };
        };
      })
      .then((data) => {
        setRemoteHits(data.results ?? []);
        const p = data.providers;
        const nomLabel = p.nominatim.skipped
          ? 'Nominatim (Enter)'
          : `Nominatim ${p.nominatim.count}`;
        setProviderStats(`OIM ${p.oim.count} · Photon ${p.photon.count} · ${nomLabel}`);
      })
      .catch((err) => {
        if ((err as Error).name !== 'AbortError') {
          setRemoteHits([]);
          setProviderStats('Busca externa indisponível no momento');
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setSearchBusy(false);
      });
  }, []);

  // Debounced autocomplete (OIM Typeahead + Photon only — complies with OSMF Nominatim policy)
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setRemoteHits([]);
      setProviderStats(null);
      setSearchBusy(false);
      return;
    }

    const timer = window.setTimeout(() => {
      runRemoteSmartSearch(q, 'autocomplete');
    }, 320);

    return () => window.clearTimeout(timer);
  }, [searchQuery, runRemoteSmartSearch]);

  const combinedSearchResults = useMemo(
    () => rankAndDeduplicateSearchResults([...localSinMatches, ...remoteHits], 14),
    [localSinMatches, remoteHits]
  );

  function focusSearchResult(item: SmartSearchResult) {
    const map = mapRef.current;
    if (!map) return;
    searchMarkerRef.current?.remove();
    const el = document.createElement('div');
    el.className = 'w-3.5 h-3.5 rounded-full bg-cyan-400 border-2 border-slate-950 shadow-lg';
    searchMarkerRef.current = new Marker({ element: el })
      .setLngLat([item.lon, item.lat])
      .addTo(map);
    map.flyTo({ center: [item.lon, item.lat], zoom: item.zoom, essential: true });
    setSearchDropdownOpen(false);
    setSelected({
      sourceLabel: `${item.categoryLabel} · ${item.sourceRef || item.provider}`,
      title: item.title,
      subtitle: `${item.subtitle || ''} (${item.lat.toFixed(4)}, ${item.lon.toFixed(4)})`,
      properties: {
        Provedor: item.provider,
        Categoria: item.categoryLabel,
        Pais: item.countryCode || '—',
        Latitude: item.lat.toFixed(5),
        Longitude: item.lon.toFixed(5),
        Relevancia: `${item.score}/100`,
      },
    });
  }

  async function handleFileImport(file: File | undefined) {
    if (!file) return;
    setImportError(null);
    try {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith('.json') || file.name.toLowerCase().endsWith('.geojson')) {
        const parsed = JSON.parse(text) as FeatureCollection<Point, Record<string, string | number | null>>;
        if (parsed.type !== 'FeatureCollection' || !Array.isArray(parsed.features)) {
          throw new Error('GeoJSON inválido: esperado FeatureCollection.');
        }
        const limited = parsed.features.slice(0, 10_000);
        const state: CustomLayerState = {
          name: file.name,
          count: limited.length,
          skipped: 0,
          truncated: parsed.features.length > 10_000,
          data: { type: 'FeatureCollection', features: limited },
        };
        setCustomLayer(state);
        onCustomLayerChange?.({ name: state.name, count: state.count });
      } else {
        const parsed = parseUserAssetCsvToGeoJson(text);
        const state: CustomLayerState = {
          name: file.name,
          count: parsed.importedCount,
          skipped: parsed.skippedCount,
          truncated: parsed.truncated,
          data: parsed.featureCollection,
        };
        setCustomLayer(state);
        onCustomLayerChange?.({ name: state.name, count: state.count });
      }
      setImportOpen(false);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Erro ao importar arquivo.');
    }
  }

  async function handleSaveSelectedAsset() {
    if (!selected) return;
    if (!user) {
      onRequestSignIn?.();
      return;
    }
    setSavingAsset(true);
    setSavedNotice(null);
    try {
      const rawV = Number(selected.properties.VN ?? selected.properties.voltage ?? NaN);
      await saveUserAsset(user.uid, {
        sourceLabel: selected.sourceLabel,
        title: selected.title,
        subtitle: selected.subtitle,
        equipmentCode: String(
          selected.properties.COD_EQP || selected.properties.SIGLA_SE || selected.properties.osm_id || ''
        ),
        voltageKv: Number.isFinite(rawV) && rawV >= 0 ? rawV : null,
      });
      setSavedNotice('Salvo na sua sessão!');
    } catch (err) {
      setSavedNotice(err instanceof Error ? err.message : 'Erro ao salvar.');
    } finally {
      setSavingAsset(false);
    }
  }

  function togglePref(key: keyof typeof DEFAULT_LAYER_PREFS) {
    setLayerPrefs((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Top KPI Ribbon */}
      <div className="grid grid-cols-2 lg:grid-cols-4 border-b border-slate-800 bg-[#0d1320] shrink-0">
        <div className="px-4 py-2.5 border-r border-slate-800">
          <div className="text-[11px] text-slate-400">Carga Instantânea (BR · SIN)</div>
          <div className="text-base font-bold font-mono tabular-nums text-white">
            {latestSin ? formatMw(latestSin.cargaTotal) : '—'}
          </div>
          <div className="text-[10px] text-slate-500 truncate">
            {latestSin ? latestSin.din_instante : 'Aguardando ONS'}
          </div>
        </div>
        <div className="px-4 py-2.5 lg:border-r border-slate-800">
          <div className="text-[11px] text-slate-400">Geração Total (BR · SIN)</div>
          <div className="text-base font-bold font-mono tabular-nums text-white">
            {latestSin ? formatMw(latestSin.gerTotal) : '—'}
          </div>
          <div className="text-[10px] text-slate-500 truncate">
            {latestSin
              ? `Hidro ${formatMw(latestSin.gerHidraulica)} · Eól ${formatMw(latestSin.gerEolica)}`
              : 'Hidro 0 MW · Eól 0 MW'}
          </div>
        </div>
        <div className="px-4 py-2.5 border-r border-slate-800 border-t lg:border-t-0">
          <div className="text-[11px] text-slate-400">EAR Ponderado (BR · SIN)</div>
          <div className="text-base font-bold font-mono tabular-nums text-sky-400">
            {weightedEarPct !== null ? formatPct(weightedEarPct) : '—'}
          </div>
          <div className="text-[10px] text-slate-500 truncate">
            {latestEar[0]?.ear_data ? `Data: ${latestEar[0].ear_data}` : 'Aguardando S3 ONS'}
          </div>
        </div>
        <div className="px-4 py-2.5 border-t lg:border-t-0 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] text-slate-400">Ativos SINmaps (BR)</div>
            <div className="text-base font-bold font-mono tabular-nums text-white">
              {totalSinAssets.toLocaleString('pt-BR')}
            </div>
            <div className="text-[10px] text-slate-500 truncate">
              {countByKey.get('linhas_ac') !== undefined
                ? ((countByKey.get('linhas_ac') ?? 0) + (countByKey.get('linhas_hvdc') ?? 0)).toLocaleString('pt-BR')
                : '—'}{' '}
              LTs · {countByKey.get('subestacoes')?.toLocaleString('pt-BR') ?? '—'} SEs ·{' '}
              {countByKey.get('usinas')?.toLocaleString('pt-BR') ?? '—'} Usinas
            </div>
          </div>
          <button
            type="button"
            onClick={onRefreshSummary}
            aria-label="Atualizar resumo do ONS"
            className="p-1.5 rounded border border-slate-700 text-slate-300 hover:bg-slate-800 shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main Map Area */}
      <div className="relative flex-1 min-h-[540px] bg-[#060a14] overflow-hidden">
        <div ref={containerRef} className="sinmap-container absolute inset-0 w-full h-full" />

        {webglError && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-[#060a14]/95 p-6">
            <div className="max-w-lg w-full rounded-lg border border-amber-700/70 bg-[#0d1320] p-6 space-y-3 shadow-2xl">
              <div className="flex items-center gap-2 text-amber-300">
                <Globe className="w-5 h-5 shrink-0" />
                <h2 className="text-sm font-semibold text-white">
                  WebGL2 indisponível neste navegador
                </h2>
              </div>
              <p className="text-xs text-slate-300 leading-relaxed font-mono break-words bg-slate-900/80 border border-slate-800 rounded p-2.5">
                {webglError}
              </p>
              <div className="text-xs text-slate-300 space-y-1.5 leading-relaxed">
                <p>
                  Todas as demais abas (<strong>Equipamentos</strong>, <strong>Carga &amp; Hidro</strong>,{' '}
                  <strong>API Explorer</strong>, <strong>Validação VUC</strong>,{' '}
                  <strong>Harness &amp; Qwen</strong> e <strong>Entrar</strong>) continuam funcionando normalmente.
                </p>
                <p className="text-slate-400">
                  Para ativar o mapa 3D no Linux/Debian:
                </p>
                <ul className="list-disc list-inside text-[11px] text-slate-400 space-y-1">
                  <li>
                    <strong>Firefox:</strong> abra <code className="font-mono text-slate-200">about:config</code>, ative{' '}
                    <code className="font-mono text-slate-200">webgl.force-enabled = true</code> (ou habilite aceleração por hardware em Configurações) e reinicie o navegador.
                  </li>
                  <li>
                    <strong>Chromium/Chrome:</strong> verifique <code className="font-mono text-slate-200">chrome://gpu</code> e ative <em>Use graphics acceleration when available</em>.
                  </li>
                </ul>
              </div>
              <div className="pt-1 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-sky-600 text-white hover:bg-sky-500 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Tentar novamente</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Floating Left Panel: Global Smart Search + Layer Switcher */}
        {panelOpen && (
          <aside className="absolute top-3 left-3 z-20 w-[320px] max-h-[calc(100%-24px)] flex flex-col rounded-lg border border-slate-700/80 bg-[#0d1320]/95 backdrop-blur-md shadow-2xl overflow-hidden">
            <div className="px-3 py-2 border-b border-slate-800 flex items-center justify-between">
              <span className="text-xs font-semibold text-white">
                Infra · OpenInfraMap Global
              </span>
              <button
                type="button"
                onClick={() => setPanelOpen(false)}
                aria-label="Recolher painel de camadas"
                className="text-slate-400 hover:text-white p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="p-3 space-y-3 overflow-y-auto text-xs">
              {/* Smart Global Search */}
              <div className="relative">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (searchQuery.trim().length >= 2) {
                      setSearchDropdownOpen(true);
                      runRemoteSmartSearch(searchQuery, 'full');
                    }
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-md border border-slate-700 bg-slate-950 focus-within:border-sky-500"
                >
                  {searchBusy ? (
                    <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin shrink-0" />
                  ) : (
                    <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                  <input
                    type="text"
                    value={searchQuery}
                    aria-label="Buscar rua, cidade, país ou ativo no SIN e OpenInfraMap"
                    onFocus={() => setSearchDropdownOpen(true)}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setSearchDropdownOpen(true);
                    }}
                    placeholder="Buscar rua, cidade ou ativo..."
                    className="w-full bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        setRemoteHits([]);
                        setProviderStats(null);
                        searchMarkerRef.current?.remove();
                      }}
                      aria-label="Limpar busca"
                      className="text-slate-500 hover:text-slate-200"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </form>

                {searchDropdownOpen && searchQuery.trim().length >= 2 && (
                  <div className="absolute left-0 right-0 mt-1 max-h-[260px] overflow-y-auto rounded-md border border-slate-700 bg-[#0b0f17] shadow-2xl z-30 divide-y divide-slate-800/70">
                    {combinedSearchResults.length === 0 ? (
                      <div className="px-3 py-2.5 text-[11px] text-slate-400">
                        {searchBusy
                          ? 'Buscando em OIM + Photon + SINmaps...'
                          : 'Nenhum resultado encontrado. Pressione Enter para consultar Nominatim.'}
                      </div>
                    ) : (
                      combinedSearchResults.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => focusSearchResult(item)}
                          className="w-full text-left px-3 py-2 hover:bg-slate-800/70 transition-colors flex items-start gap-2"
                        >
                          <MapPin className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-slate-100 truncate">
                                {item.title}
                              </span>
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 shrink-0">
                                {item.categoryLabel}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-400 truncate mt-0.5">
                              {item.subtitle || `${item.lat.toFixed(3)}, ${item.lon.toFixed(3)}`}
                            </div>
                          </div>
                        </button>
                      ))
                    )}
                    <div className="px-3 py-1.5 text-[10px] font-mono text-slate-400 bg-slate-950/90 flex items-center justify-between gap-2">
                      <span className="truncate">{providerStats || 'OIM + Photon + SINmaps'}</span>
                      <button
                        type="button"
                        onClick={() => runRemoteSmartSearch(searchQuery, 'full')}
                        className="text-sky-400 hover:text-sky-300 whitespace-nowrap shrink-0"
                      >
                        + Nominatim
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {loadingLayers && (
                <div className="text-[11px] text-sky-300 flex items-center gap-1.5">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>Carregando GeoJSON real do SINmaps...</span>
                </div>
              )}
              {loadError && (
                <div className="text-[11px] text-rose-300 bg-rose-950/50 border border-rose-800/60 rounded px-2.5 py-1.5">
                  {loadError}
                </div>
              )}

              {/* Global Regions quick jump (other countries via OpenInfraMap) */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-400">Região (dados globais OpenInfraMap)</div>
                <div className="grid grid-cols-5 gap-1">
                  {GLOBAL_MAP_REGIONS.map((region) => (
                    <button
                      key={region.id}
                      type="button"
                      onClick={() => {
                        mapRef.current?.flyTo({
                          center: region.center,
                          zoom: region.zoom,
                          duration: 900,
                        });
                      }}
                      className="px-1 py-1 text-[10px] rounded border border-slate-800 bg-slate-900/70 text-slate-300 hover:text-white hover:border-sky-500/70 transition-colors truncate"
                    >
                      {region.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* OpenInfraMap 6 global vector sources + optional night lights */}
              <div className="space-y-1.5 pt-2 border-t border-slate-800">
                <div className="text-[11px] font-semibold text-sky-300">
                  OpenInfraMap Global (todos os países)
                </div>
                {(
                  [
                    ['oimPower', 'Energia Elétrica (linhas, SEs, usinas)'],
                    ['oimSolar', 'Solar Fotovoltaica (Heatmap OSM)'],
                    ['oimTelecom', 'Telecomunicações & Data Centers'],
                    ['oimPetroleum', 'Petróleo, Gás, Combustível & H₂'],
                    ['oimWater', 'Água, Esgoto & Reservatórios'],
                    ['oimOtherPipeline', 'Outros dutos (O₂, CO₂, N₂, Cerveja)'],
                    ['oimBlackMarble', 'Luzes noturnas (Black Marble, opcional)'],
                  ] as const
                ).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex items-center gap-2 cursor-pointer text-[11px] text-slate-200 hover:text-white"
                  >
                    <input
                      type="checkbox"
                      checked={layerPrefs[key]}
                      onChange={() => togglePref(key)}
                      className="accent-sky-500"
                    />
                    <span className="truncate">{label}</span>
                  </label>
                ))}
              </div>

              {/* Voltage Filter */}
              <div className="space-y-1.5 pt-2 border-t border-slate-800">
                <div className="text-[11px] text-slate-400">Filtro por Classe de Tensão (BR · ONS)</div>
                <div className="grid grid-cols-5 gap-1">
                  {VOLTAGE_FILTERS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setVoltageFilter(f.id)}
                      className={`px-1.5 py-1 text-[11px] rounded border transition-colors ${
                        voltageFilter === f.id
                          ? 'border-sky-500 bg-sky-600/25 text-white font-medium'
                          : 'border-slate-800 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Brasil · ONS SINmaps regional layers */}
              <div className="space-y-1.5 pt-1 border-t border-slate-800">
                <div className="text-[11px] font-semibold text-slate-300">
                  Brasil · ONS SINmaps (regional ao vivo)
                </div>
                {SINMAPS_LAYERS.map((layer) => {
                  const prefKey = `ons${layer.id}` as 'ons0' | 'ons1' | 'ons2' | 'ons3';
                  const count = countByKey.get(layer.key);
                  return (
                    <label
                      key={layer.id}
                      className="flex items-center justify-between gap-2 cursor-pointer text-[11px] text-slate-200 hover:text-white"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={layerPrefs[prefKey]}
                          onChange={() => togglePref(prefKey)}
                          className="accent-sky-500"
                        />
                        <span className="truncate">{layer.label}</span>
                      </span>
                      <span className="font-mono text-slate-400 tabular-nums">
                        {count !== undefined ? count.toLocaleString('pt-BR') : '—'}
                      </span>
                    </label>
                  );
                })}
                <label className="flex items-center justify-between gap-2 cursor-pointer text-[11px] text-slate-200 hover:text-white">
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={layerPrefs.reservoirs}
                      onChange={() => togglePref('reservoirs')}
                      className="accent-sky-500"
                    />
                    <span className="truncate">Reservatórios (Open Data)</span>
                  </span>
                  <span className="font-mono text-slate-400 tabular-nums">
                    {reservoirsGeoJson ? reservoirsGeoJson.features.length : '—'}
                  </span>
                </label>
              </div>

              {/* EtanolDutos (Logum / Transpetro / ANP / Infra S.A.) */}
              <div className="space-y-1.5 pt-2 border-t border-slate-800">
                <div className="text-[11px] font-semibold text-emerald-300">
                  Etanoldutos (Logum · ANP · Infra S.A.)
                </div>
                <label className="flex items-center justify-between gap-2 cursor-pointer text-[11px] text-slate-200 hover:text-white">
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={layerPrefs.oimEthanolPipelines}
                      onChange={() => togglePref('oimEthanolPipelines')}
                      className="accent-emerald-500"
                    />
                    <span className="truncate">Dutos & Terminais</span>
                  </span>
                  <span className="font-mono text-slate-400 tabular-nums shrink-0">
                    {ethanolSummary.pipelineSegments > 0
                      ? `${ethanolSummary.pipelineLengthKm.toLocaleString('pt-BR')} km`
                      : '—'}
                  </span>
                </label>
                <label className="flex items-center justify-between gap-2 cursor-pointer text-[11px] text-slate-200 hover:text-white">
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={layerPrefs.oimEthanolPlants}
                      onChange={() => togglePref('oimEthanolPlants')}
                      className="accent-amber-500"
                    />
                    <span className="truncate">Usinas de etanol (ANP)</span>
                  </span>
                  <span className="font-mono text-slate-400 tabular-nums shrink-0">
                    {ethanolSummary.ethanolPlantCount > 0
                      ? ethanolSummary.ethanolPlantCount.toLocaleString('pt-BR')
                      : '—'}
                  </span>
                </label>
                {ethanolError ? (
                  <div className="text-[10px] text-rose-300">{ethanolError}</div>
                ) : (
                  <div className="text-[10px] text-slate-400 leading-snug bg-emerald-950/25 border border-emerald-800/40 rounded px-2 py-1.5 space-y-0.5">
                    <div>
                      Logum/Petrobras: R$ {LOGUM_DEAL_FACTS.totalPriceMillionBrl} mi (70%) ·{' '}
                      {LOGUM_DEAL_FACTS.harvest2025_2026VolumeMillionM3}M m³/ano
                    </div>
                    <div>
                      ~{computeEthanolTrucksAvoidedPerDay(LOGUM_DEAL_FACTS.harvest2025_2026VolumeMillionM3)} carretas/dia retiradas ·{' '}
                      {ethanolSummary.terminalCount} terminais ({ethanolSummary.logumTerminalCount} Logum)
                    </div>
                  </div>
                )}
              </div>

              {/* Custom layer importer trigger */}
              <div className="pt-2 border-t border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-300">
                    Ativos FV / Camada Própria
                  </span>
                  <button
                    type="button"
                    onClick={() => setImportOpen(true)}
                    className="text-[11px] text-cyan-300 hover:text-cyan-200 font-medium"
                  >
                    Adicionar
                  </button>
                </div>
                {customLayer ? (
                  <div className="flex items-center justify-between gap-2 bg-cyan-950/40 border border-cyan-800/60 rounded px-2 py-1 text-[11px] text-cyan-200">
                    <span className="truncate">
                      {customLayer.name} ({customLayer.count.toLocaleString('pt-BR')})
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setCustomLayer(null);
                        onCustomLayerChange?.(null);
                      }}
                      aria-label="Remover camada importada"
                      className="text-cyan-300 hover:text-rose-300"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ) : (
                  <p className="text-[10px] text-slate-500 leading-snug">
                    Importe extratos CSV/GeoJSON (ex.: ANEEL MMGD) além das UFVs centralizadas do ONS.
                  </p>
                )}
              </div>
            </div>
          </aside>
        )}

        {/* OpenInfraMap-style Right-Side Vertical Icon Rail */}
        <div className="absolute top-3 right-3 z-20 flex flex-col gap-1.5">
          <div className="flex flex-col rounded-md border border-slate-700/80 bg-[#0d1320]/95 backdrop-blur-md overflow-hidden shadow-lg">
            <button
              type="button"
              onClick={() => mapRef.current?.zoomIn()}
              aria-label="Aproximar zoom"
              className="p-2 text-slate-200 hover:bg-slate-800 border-b border-slate-800"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => mapRef.current?.zoomOut()}
              aria-label="Afastar zoom"
              className="p-2 text-slate-200 hover:bg-slate-800 border-b border-slate-800"
            >
              <Minus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => mapRef.current?.resetNorthPitch()}
              aria-label="Resetar norte"
              className="p-2 text-slate-200 hover:bg-slate-800"
            >
              <Compass className="w-4 h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => togglePref('globeMode')}
            aria-label={layerPrefs.globeMode ? 'Alternar para mapa 2D' : 'Alternar para globo 3D'}
            title={layerPrefs.globeMode ? 'Modo Globo 3D (clique para 2D)' : 'Modo 2D (clique para Globo 3D)'}
            className="p-2 rounded-md border border-slate-700/80 bg-[#0d1320]/95 text-sky-300 hover:bg-slate-800 shadow-lg"
          >
            {layerPrefs.globeMode ? <Globe className="w-4 h-4" /> : <MapIcon className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => {
              setLegendOpen((v) => !v);
              setOimLayersOpen(false);
            }}
            aria-label="Abrir legenda OpenInfraMap"
            title="Legenda completa OpenInfraMap"
            className={`p-2 rounded-md border shadow-lg transition-colors ${
              legendOpen
                ? 'border-sky-500 bg-sky-600/30 text-white'
                : 'border-slate-700/80 bg-[#0d1320]/95 text-slate-200 hover:bg-slate-800'
            }`}
          >
            <KeyRound className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              setOimLayersOpen((v) => !v);
              setLegendOpen(false);
            }}
            aria-label={oimLayersOpen ? 'Fechar camadas OpenInfraMap' : 'Abrir camadas OpenInfraMap'}
            aria-expanded={oimLayersOpen}
            title="Camadas OpenInfraMap"
            className={`p-2 rounded-md border shadow-lg transition-colors ${
              oimLayersOpen
                ? 'border-sky-500 bg-sky-600/30 text-white'
                : 'border-slate-700/80 bg-[#0d1320]/95 text-slate-200 hover:bg-slate-800'
            }`}
          >
            <Layers className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setPanelOpen((v) => !v)}
            aria-label={panelOpen ? 'Ocultar painel ONS SINmaps' : 'Mostrar painel ONS SINmaps'}
            title="Painel ONS SINmaps e busca"
            className={`p-2 rounded-md border shadow-lg transition-colors ${
              panelOpen
                ? 'border-sky-500/70 bg-[#0d1320]/95 text-sky-300 hover:bg-slate-800'
                : 'border-slate-700/80 bg-[#0d1320]/95 text-slate-200 hover:bg-slate-800'
            }`}
          >
            <PanelLeft className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setImportOpen(true)}
            aria-label="Adicionar camada personalizada"
            title="Importar CSV / GeoJSON"
            className="p-2 rounded-md border border-slate-700/80 bg-[#0d1320]/95 text-cyan-300 hover:bg-slate-800 shadow-lg"
          >
            <Upload className="w-4 h-4" />
          </button>
        </div>

        {/* OpenInfraMap-style Camadas Popover Drawer */}
        {oimLayersOpen && (
          <aside
            aria-label="Painel de camadas OpenInfraMap"
            className="absolute top-3 right-14 z-20 w-[256px] max-h-[calc(100%-24px)] rounded-md border border-slate-700/90 bg-[#181c24]/95 backdrop-blur-md shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="px-3.5 py-2.5 border-b border-slate-700/70 flex items-center justify-between">
              <span className="text-[13px] font-semibold text-slate-100">Camadas</span>
              <button
                type="button"
                onClick={() => setOimLayersOpen(false)}
                aria-label="Fechar painel Camadas"
                className="text-slate-400 hover:text-white p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="p-3.5 overflow-y-auto space-y-3.5 text-xs text-slate-200">
              {/* Plano de fundo */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-slate-300">Plano de fundo</div>
                {OIM_BASEMAP_OPTIONS.map((opt) => {
                  const active = resolveActiveBasemap(layerPrefs) === opt.id;
                  const selectBasemap = (id: BasemapId) => {
                    setLayerPrefs((prev) => ({
                      ...prev,
                      basemapOsm: id === 'osm',
                      basemapSatellite: id === 'satellite',
                    }));
                  };
                  return (
                    <label
                      key={opt.id}
                      title={opt.description}
                      className="flex items-center justify-between gap-2 cursor-pointer hover:text-white"
                    >
                      <span>{opt.label}</span>
                      <input
                        type="radio"
                        name="oim-basemap"
                        checked={active}
                        onChange={() => selectBasemap(opt.id)}
                        className="accent-sky-500 w-3.5 h-3.5"
                      />
                    </label>
                  );
                })}
                <label className="flex items-center justify-between gap-2 cursor-pointer hover:text-white pt-1 mt-1 border-t border-slate-700/40">
                  <span className="text-slate-300">Luzes noturnas (opcional)</span>
                  <input
                    type="checkbox"
                    checked={layerPrefs.oimBlackMarble}
                    onChange={() => togglePref('oimBlackMarble')}
                    className="accent-amber-400 w-3.5 h-3.5 rounded-sm"
                  />
                </label>
              </div>

              {/* Sobreposições */}
              <div className="space-y-1.5 pt-2.5 border-t border-slate-700/60">
                <div className="text-[11px] font-semibold text-slate-300">Sobreposições</div>
                {OIM_CAMADAS_OVERLAYS.map(({ key, label }) => (
                  <label
                    key={key}
                    className="flex items-center justify-between gap-2 cursor-pointer hover:text-white"
                  >
                    <span>{label}</span>
                    <input
                      type="checkbox"
                      checked={layerPrefs[key]}
                      onChange={() => togglePref(key)}
                      className="accent-sky-500 w-3.5 h-3.5 rounded-sm"
                    />
                  </label>
                ))}
              </div>

              {/* Mapas de calor */}
              <div className="space-y-1.5 pt-2.5 border-t border-slate-700/60">
                <div className="text-[11px] font-semibold text-slate-300">Mapas de calor</div>
                {OIM_CAMADAS_HEATMAPS.map(({ key, label }) => (
                  <label
                    key={key}
                    className="flex items-center justify-between gap-2 cursor-pointer hover:text-white"
                  >
                    <span>{label}</span>
                    <input
                      type="checkbox"
                      checked={layerPrefs[key]}
                      onChange={() => togglePref(key)}
                      className="accent-sky-500 w-3.5 h-3.5 rounded-sm"
                    />
                  </label>
                ))}
              </div>

              {/* Infraestrutura */}
              <div className="space-y-1.5 pt-2.5 border-t border-slate-700/60">
                <div className="text-[11px] font-semibold text-slate-300">Infraestrutura</div>
                {OIM_CAMADAS_INFRASTRUCTURE.map(({ key, label }) => (
                  <label
                    key={key}
                    className="flex items-center justify-between gap-2 cursor-pointer hover:text-white"
                  >
                    <span>{label}</span>
                    <input
                      type="checkbox"
                      checked={layerPrefs[key]}
                      onChange={() => togglePref(key)}
                      className={`w-3.5 h-3.5 rounded-sm ${
                        key === 'oimEthanolPipelines'
                          ? 'accent-emerald-500'
                          : key === 'oimEthanolPlants'
                            ? 'accent-amber-500'
                            : 'accent-sky-500'
                      }`}
                    />
                  </label>
                ))}
              </div>

              {/* Validação */}
              <div className="space-y-1.5 pt-2.5 border-t border-slate-700/60">
                <div className="text-[11px] font-semibold text-slate-300">Validação</div>
                {OIM_CAMADAS_VALIDATION.map(({ key, label }) => (
                  <label
                    key={key}
                    className="flex items-center justify-between gap-2 cursor-pointer hover:text-white"
                  >
                    <span>{label}</span>
                    <input
                      type="checkbox"
                      checked={layerPrefs[key]}
                      onChange={() => togglePref(key)}
                      className="accent-orange-500 w-3.5 h-3.5 rounded-sm"
                    />
                  </label>
                ))}
              </div>
            </div>
          </aside>
        )}

        {/* Full OpenInfraMap Legend Drawer */}
        {legendOpen && (
          <aside className="absolute top-3 right-14 z-20 w-[300px] max-h-[calc(100%-24px)] rounded-lg border border-slate-700/80 bg-[#0d1320]/95 backdrop-blur-md shadow-2xl flex flex-col overflow-hidden">
            <div className="px-3 py-2 border-b border-slate-800 flex items-center justify-between">
              <span className="text-xs font-semibold text-white">Legenda OpenInfraMap</span>
              <button
                type="button"
                onClick={() => setLegendOpen(false)}
                aria-label="Fechar legenda"
                className="text-slate-400 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="p-3 overflow-y-auto space-y-4 text-[11px]">
              {OIM_LEGEND_GROUPS.map((group) => (
                <div key={group.id} className="space-y-1.5">
                  <div className="font-semibold text-slate-200 border-b border-slate-800/80 pb-1">
                    {group.title}
                  </div>
                  <div className="space-y-1">
                    {group.items.map((item) => (
                      <div key={item.label} className="flex items-center gap-2 text-slate-300">
                        {item.shape === 'line' && (
                          <span
                            className="w-5 h-[3px] rounded-full shrink-0"
                            style={{ backgroundColor: item.color }}
                          />
                        )}
                        {item.shape === 'dashed' && (
                          <span
                            className="w-5 h-0 border-t-2 border-dashed shrink-0"
                            style={{ borderColor: item.color }}
                          />
                        )}
                        {item.shape === 'circle' && (
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0 ml-1 mr-1.5"
                            style={{ backgroundColor: item.color }}
                          />
                        )}
                        {item.shape === 'square' && (
                          <span
                            className="w-2.5 h-2.5 rounded-sm shrink-0 ml-1 mr-1.5"
                            style={{ backgroundColor: item.color }}
                          />
                        )}
                        {item.shape === 'swatch' && (
                          <span
                            className="w-4 h-3 rounded-sm shrink-0 border border-white/10"
                            style={{ backgroundColor: item.color }}
                          />
                        )}
                        <span className="truncate">{item.label}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </aside>
        )}

        {/* Feature Inspector Card */}
        {selected && (
          <div className="absolute bottom-4 right-14 z-20 w-[340px] max-w-[calc(100%-70px)] rounded-lg border border-slate-700 bg-[#0d1320]/95 backdrop-blur-md shadow-2xl overflow-hidden text-xs">
            <div className="px-3.5 py-2.5 border-b border-slate-800 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] font-mono text-sky-400 uppercase tracking-wide truncate">
                  {selected.sourceLabel}
                </div>
                <div className="text-sm font-semibold text-white truncate">{selected.title}</div>
                {selected.subtitle && (
                  <div className="text-[11px] text-slate-400 truncate">{selected.subtitle}</div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="Fechar inspetor"
                className="text-slate-400 hover:text-white p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="max-h-[180px] overflow-y-auto px-3.5 py-2 divide-y divide-slate-800/60">
              {Object.entries(selected.properties)
                .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
                .slice(0, 14)
                .map(([k, v]) => (
                  <div key={k} className="py-1 flex items-center justify-between gap-3 text-[11px]">
                    <span className="text-slate-400 font-mono truncate">{k}</span>
                    <span className="text-slate-100 text-right truncate max-w-[180px]">
                      {String(v)}
                    </span>
                  </div>
                ))}
            </div>
            <div className="px-3.5 py-2 border-t border-slate-800 flex items-center justify-between gap-2 bg-slate-950/60">
              <button
                type="button"
                disabled={savingAsset}
                onClick={() => void handleSaveSelectedAsset()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-sky-600 text-white hover:bg-sky-500 text-[11px] font-medium disabled:opacity-50"
              >
                {savedNotice ? <Check className="w-3 h-3" /> : <Bookmark className="w-3 h-3" />}
                <span>{savingAsset ? 'Salvando...' : savedNotice || 'Salvar ativo'}</span>
              </button>
              {selected.osmUrl && (
                <a
                  href={selected.osmUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] text-sky-400 hover:text-sky-300"
                >
                  Ver no OSM →
                </a>
              )}
            </div>
          </div>
        )}

        {/* Custom Layer Import Modal */}
        {importOpen && (
          <div className="absolute inset-0 z-30 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="w-full max-w-md rounded-lg border border-slate-700 bg-[#0d1320] p-5 space-y-4 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">
                  Adicionar Camada (CSV / GeoJSON)
                </h3>
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  aria-label="Fechar modal"
                  className="text-slate-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                Carregue extratos locais de usinas solares distribuídas (ex.: ANEEL MMGD em CSV com
                colunas <code className="font-mono text-sky-300">latitude/longitude</code>) ou
                arquivos <code className="font-mono text-sky-300">.geojson</code>. Limite de 10.000
                pontos por camada no cliente.
              </p>
              <label className="flex flex-col items-center justify-center gap-2 border-2 border-dashed border-slate-700 hover:border-cyan-500 rounded-lg p-6 cursor-pointer transition-colors">
                <Upload className="w-6 h-6 text-cyan-400" />
                <span className="text-xs text-slate-200">Selecionar arquivo .csv, .geojson ou .json</span>
                <input
                  type="file"
                  accept=".csv,.geojson,.json"
                  className="hidden"
                  onChange={(e) => void handleFileImport(e.target.files?.[0])}
                />
              </label>
              {importError && (
                <div className="text-xs text-rose-300 bg-rose-950/50 border border-rose-800/60 rounded px-3 py-2">
                  {importError}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
