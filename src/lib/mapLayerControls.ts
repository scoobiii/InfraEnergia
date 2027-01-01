import type { FilterSpecification } from 'maplibre-gl';
import type { VoltageFilterId } from './sessionValidation';

export type RightDrawerMode = 'none' | 'camadas' | 'legenda';

export interface LayerControlItem<K extends string = string> {
  key: K;
  label: string;
}

export const OIM_CAMADAS_OVERLAYS = [
  { key: 'oimLabels', label: 'Rótulos' },
  { key: 'oimBoundaries', label: 'Limites' },
] as const;

export const OIM_CAMADAS_HEATMAPS = [
  { key: 'oimSolar', label: 'Geração solar' },
] as const;

export const OIM_CAMADAS_INFRASTRUCTURE = [
  { key: 'oimPower', label: 'Energia elétrica' },
  { key: 'oimEthanolPipelines', label: 'Etanoldutos (Logum)' },
  { key: 'oimEthanolPlants', label: 'Usinas de etanol (ANP)' },
  { key: 'oimTelecom', label: 'Telecomunicações' },
  { key: 'oimPetroleum', label: 'Petróleo e gás natural' },
  { key: 'oimOtherPipeline', label: 'Outros dutos' },
  { key: 'oimWater', label: 'Água' },
] as const;

export const OIM_CAMADAS_VALIDATION = [
  { key: 'oimOsmosePower', label: 'Osmose (Energia elétrica)' },
] as const;

export function toggleRightDrawer(
  current: RightDrawerMode,
  target: Exclude<RightDrawerMode, 'none'>
): RightDrawerMode {
  return current === target ? 'none' : target;
}

export function buildAcVoltageFilter(
  voltageFilter: VoltageFilterId,
  visible: boolean
): FilterSpecification {
  if (!visible) return ['==', ['get', 'OBJECTID'], -1];
  switch (voltageFilter) {
    case 'hvdc':
      return ['==', ['get', 'OBJECTID'], -1];
    case '500':
      return ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 500];
    case '230':
      return [
        'all',
        ['>=', ['coalesce', ['to-number', ['get', 'VN']], 0], 230],
        ['<', ['coalesce', ['to-number', ['get', 'VN']], 0], 500],
      ];
    case 'low':
      return ['<', ['coalesce', ['to-number', ['get', 'VN']], 0], 230];
    default:
      return ['all'];
  }
}

export function buildOsmFeatureUrl(
  osmIdRaw: unknown,
  geometryType: string | undefined
): string | undefined {
  if (osmIdRaw === null || osmIdRaw === undefined || osmIdRaw === '') {
    return undefined;
  }
  const num = Number(osmIdRaw);
  if (!Number.isFinite(num) || num === 0) {
    return undefined;
  }
  const osmType = geometryType === 'Point' ? 'node' : 'way';
  return `https://www.openstreetmap.org/${osmType}/${Math.abs(Math.trunc(num))}`;
}

export interface InspectorCardData {
  sourceLabel: string;
  title: string;
  subtitle: string;
  osmUrl?: string;
}

export function formatEthanolInspectorCard(
  layerId: 'etanoldutos-lines' | 'etanoldutos-terminals' | 'etanoldutos-plants',
  props: Record<string, unknown>
): InspectorCardData {
  if (layerId === 'etanoldutos-lines') {
    const role = String(props.corridor_role ?? '');
    const roleLabel =
      role === 'corredor_logum_osbra'
        ? 'Corredor Logum / OSBRA'
        : role === 'ramal_metropolitano_sp'
          ? 'Ramal Metropolitano SP'
          : 'Integração Transpetro';
    const km = Number(props.length_km ?? 0);
    const owner = String(props.nmpropriet || 'Transpetro / Logum (faixa integrada)');
    return {
      sourceLabel: `Etanoldutos · ${roleLabel}`,
      title: String(props.nmoleoduto || 'Duto Integrado'),
      subtitle: `${owner} · ${km > 0 ? `${km.toLocaleString('pt-BR')} km (est.)` : 'Infra S.A. / ONTL'}`,
    };
  }

  if (layerId === 'etanoldutos-terminals') {
    const role = String(props.terminal_role ?? '');
    const roleLabel =
      role === 'logum_terminal'
        ? 'Terminal Logum (ANP)'
        : role === 'transpetro_maritimo'
          ? 'Terminal Marítimo (ANP)'
          : 'Terminal Terrestre (ANP)';
    const cap = Number(props.CAP_M3 ?? 0);
    const mun = String(props.MUNICIPIO ?? '');
    const uf = String(props.ESTADO ?? '');
    return {
      sourceLabel: roleLabel,
      title: String(props.TERMINAL || 'Terminal de Combustíveis Líquidos'),
      subtitle: [
        mun && uf ? `${mun} (${uf})` : mun || uf,
        cap > 0 ? `${cap.toLocaleString('pt-BR')} m³` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }

  const cph = Number(props.CPH_M3_DIA ?? 0);
  const cpa = Number(props.CPA_M3_DIA ?? 0);
  const mun = String(props.MUNICIPIO ?? '');
  const uf = String(props.UF ?? '');
  const mat = String(props.MAT_PRIMA ?? '');
  return {
    sourceLabel: 'Usina de Etanol (ANP)',
    title: String(props.NOME_USINA || 'Usina de Etanol'),
    subtitle: [
      mun && uf ? `${mun} (${uf})` : mun || uf,
      mat,
      cph > 0 ? `Hidr. ${cph.toLocaleString('pt-BR')} m³/d` : '',
      cpa > 0 ? `Anidro ${cpa.toLocaleString('pt-BR')} m³/d` : '',
    ]
      .filter(Boolean)
      .join(' · '),
  };
}
