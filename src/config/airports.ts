export type AirportRegion =
  | 'KOREA'
  | 'EAST ASIA'
  | 'SE ASIA'
  | 'EUROPE'
  | 'NORTH AMERICA';

export interface AirportBBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface RunwayPairConfig {
  arrivalRunways: string[];
  departureRunways: string[];
}

export interface AirportFlowConfig {
  id: string;
  label: string;
  arrivalRunways: string[];
  departureRunways: string[];
  sectorRunways?: {
    EAST: RunwayPairConfig;
    WEST: RunwayPairConfig;
  };
}

export interface AirlinePoolEntry {
  code: string;
  weight?: number;
  aircraftTypes?: string[];
}

export interface StandAreaFilter {
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
}

export interface SectorAxisConfig {
  /** Compass heading (degrees true) of the spine dividing WEST vs EAST sectors */
  spineHeadingDeg: number;
  /** Offset along the East-pointing perpendicular axis where WEST/EAST divide (default 0) */
  dividerCrossM?: number;
  /** Overlap tolerance around dividerCrossM so shared central terminal stands belong to both */
  standOverlapM?: number;
  /** Optional outer bounds on the cross-axis for stand filtering */
  minWestCrossM?: number;
  maxEastCrossM?: number;
}

export interface AirportConfig {
  icao: string;
  name: string;
  localName: string;
  region: AirportRegion;
  badgeText: string;
  dataFile: string;
  refLat: number;
  refLon: number;
  bbox: AirportBBox;
  supportsSector: boolean;
  defaultSector: 'EAST' | 'WEST' | 'FULL';
  sectorAxis?: SectorAxisConfig;
  flows: AirportFlowConfig[];
  airlines: AirlinePoolEntry[];
  defaultAircraftTypes: string[];
  standFilter?: StandAreaFilter;
  terminalFocus?: [number, number];
}

export interface SectorAxisVectors {
  alongX: number;
  alongY: number;
  crossX: number;
  crossY: number;
  dividerCrossM: number;
  standOverlapM: number;
  minWestCrossM?: number;
  maxEastCrossM?: number;
}

export function getSectorAxisVectors(axis: SectorAxisConfig): SectorAxisVectors {
  const rad = (axis.spineHeadingDeg * Math.PI) / 180;
  const alongX = Math.sin(rad);
  const alongY = Math.cos(rad);
  // Perpendicular vector normalized to point generally EAST (crossX >= 0)
  let crossX = Math.cos(rad);
  let crossY = -Math.sin(rad);
  if (crossX < 0) {
    crossX = -crossX;
    crossY = -crossY;
  }
  return {
    alongX,
    alongY,
    crossX,
    crossY,
    dividerCrossM: axis.dividerCrossM ?? 0,
    standOverlapM: axis.standOverlapM ?? 30,
    minWestCrossM: axis.minWestCrossM,
    maxEastCrossM: axis.maxEastCrossM,
  };
}

export function projectSectorCross(
  x: number,
  y: number,
  axis?: SectorAxisConfig
): number {
  if (!axis) return x;
  const v = getSectorAxisVectors(axis);
  return x * v.crossX + y * v.crossY;
}

export function isStandInConfigSector(
  stand: { x: number; y: number },
  sector: 'EAST' | 'WEST' | 'FULL',
  config: AirportConfig
): boolean {
  if (!config.supportsSector || sector === 'FULL' || !config.sectorAxis) return true;
  const v = getSectorAxisVectors(config.sectorAxis);
  const c = stand.x * v.crossX + stand.y * v.crossY;
  if (sector === 'EAST') {
    if (c < v.dividerCrossM - v.standOverlapM) return false;
    if (v.maxEastCrossM !== undefined && c > v.maxEastCrossM) return false;
    return true;
  }
  // WEST
  if (c > v.dividerCrossM + v.standOverlapM) return false;
  if (v.minWestCrossM !== undefined && c < v.minWestCrossM) return false;
  return true;
}

export const AIRPORTS: AirportConfig[] = [
  // ===================== KOREA =====================
  {
    icao: 'RKSI',
    name: "Incheon Int'l",
    localName: '인천',
    region: 'KOREA',
    badgeText: 'SECTOR',
    dataFile: 'data/rksi.json',
    refLat: 37.4602,
    refLon: 126.4407,
    bbox: { south: 37.425, west: 126.395, north: 37.505, east: 126.495 },
    supportsSector: true,
    defaultSector: 'EAST',
    sectorAxis: {
      spineHeadingDeg: 145,
      dividerCrossM: 0,
      standOverlapM: 30,
      minWestCrossM: -980,
      maxEastCrossM: 1020,
    },
    flows: [
      {
        id: 'SOUTH',
        label: 'SOUTH',
        // Real RKSI geometry: 15L/16R outer (arr), 15R/16L inner (dep)
        arrivalRunways: ['15L', '16R'],
        departureRunways: ['15R', '16L'],
        sectorRunways: {
          EAST: { arrivalRunways: ['15L'], departureRunways: ['15R'] },
          WEST: { arrivalRunways: ['16R'], departureRunways: ['16L'] },
        },
      },
      {
        id: 'NORTH',
        label: 'NORTH',
        arrivalRunways: ['33R', '34L'],
        departureRunways: ['33L', '34R'],
        sectorRunways: {
          EAST: { arrivalRunways: ['33R'], departureRunways: ['33L'] },
          WEST: { arrivalRunways: ['34L'], departureRunways: ['34R'] },
        },
      },
    ],
    airlines: [
      { code: 'KAL', weight: 3 },
      { code: 'AAR', weight: 3 },
      { code: 'JJA', weight: 2 },
      { code: 'JNA', weight: 2 },
      { code: 'TWB', weight: 2 },
      { code: 'ANA', weight: 1 },
      { code: 'JAL', weight: 1 },
      { code: 'CPA', weight: 1 },
      { code: 'UAL', weight: 1 },
      { code: 'DAL', weight: 1 },
      { code: 'SIA', weight: 1 },
      { code: 'DLH', weight: 1 },
    ],
    defaultAircraftTypes: ['B77W', 'A359', 'A321', 'B738', 'B748'],
    terminalFocus: [0, 0],
  },
  {
    icao: 'RKSS',
    name: "Gimpo Int'l",
    localName: '김포',
    region: 'KOREA',
    badgeText: '2 RWY',
    dataFile: 'data/rkss.json',
    refLat: 37.5583,
    refLon: 126.7906,
    bbox: { south: 37.538, west: 126.765, north: 37.58, east: 126.82 },
    supportsSector: false,
    defaultSector: 'FULL',
    flows: [
      {
        id: 'RWY14',
        label: 'RWY 14',
        arrivalRunways: ['14R'],
        departureRunways: ['14L'],
      },
      {
        id: 'RWY32',
        label: 'RWY 32',
        arrivalRunways: ['32L'],
        departureRunways: ['32R'],
      },
    ],
    airlines: [
      { code: 'KAL', weight: 3 },
      { code: 'AAR', weight: 3 },
      { code: 'JJA', weight: 2 },
      { code: 'JNA', weight: 2 },
      { code: 'TWB', weight: 2 },
      { code: 'ABL', weight: 2 },
      { code: 'ESR', weight: 2 },
      { code: 'ANA', weight: 1 },
      { code: 'JAL', weight: 1 },
      { code: 'CES', weight: 1 },
    ],
    defaultAircraftTypes: ['A321', 'B738', 'A333', 'B739'],
    terminalFocus: [1004, 456],
  },
  {
    icao: 'RKPC',
    name: "Jeju Int'l",
    localName: '제주',
    region: 'KOREA',
    badgeText: 'MIXED',
    dataFile: 'data/rkpc.json',
    refLat: 33.5113,
    refLon: 126.493,
    bbox: { south: 33.495, west: 126.468, north: 33.525, east: 126.52 },
    supportsSector: false,
    defaultSector: 'FULL',
    flows: [
      {
        id: 'RWY07',
        label: 'RWY 07',
        // Mixed-mode single primary runway (13/31 crosswind runway inactive)
        arrivalRunways: ['07'],
        departureRunways: ['07'],
      },
      {
        id: 'RWY25',
        label: 'RWY 25',
        arrivalRunways: ['25'],
        departureRunways: ['25'],
      },
    ],
    airlines: [
      { code: 'KAL', weight: 3 },
      { code: 'AAR', weight: 3 },
      { code: 'JJA', weight: 3 },
      { code: 'JNA', weight: 2 },
      { code: 'TWB', weight: 2 },
      { code: 'ABL', weight: 2 },
      { code: 'ESR', weight: 2 },
      { code: 'ASV', weight: 1 },
    ],
    defaultAircraftTypes: ['B738', 'A321', 'A333', 'A320'],
    terminalFocus: [-62, -527],
  },
  {
    icao: 'RKPK',
    name: "Gimhae Int'l",
    localName: '김해',
    region: 'KOREA',
    badgeText: '2 RWY',
    dataFile: 'data/rkpk.json',
    refLat: 35.1796,
    refLon: 128.9382,
    bbox: { south: 35.155, west: 128.915, north: 35.205, east: 128.965 },
    supportsSector: false,
    defaultSector: 'FULL',
    flows: [
      {
        id: 'RWY18',
        label: 'RWY 18',
        arrivalRunways: ['18R'],
        departureRunways: ['18L'],
      },
      {
        id: 'RWY36',
        label: 'RWY 36',
        arrivalRunways: ['36L'],
        departureRunways: ['36R'],
      },
    ],
    airlines: [
      { code: 'ABL', weight: 3 },
      { code: 'KAL', weight: 3 },
      { code: 'AAR', weight: 2 },
      { code: 'JJA', weight: 2 },
      { code: 'JNA', weight: 2 },
      { code: 'TWB', weight: 2 },
      { code: 'ANA', weight: 1 },
      { code: 'JAL', weight: 1 },
      { code: 'CAL', weight: 1 },
      { code: 'VJC', weight: 1 },
    ],
    defaultAircraftTypes: ['A321', 'B738', 'A320', 'B739'],
    standFilter: { minX: 400, maxX: 1200, minY: -1200, maxY: -50 },
    terminalFocus: [870, -910],
  },

  // ===================== EAST ASIA =====================
  {
    icao: 'RJTT',
    name: 'Tokyo Haneda',
    localName: '도쿄 하네다',
    region: 'EAST ASIA',
    badgeText: 'SECTOR',
    dataFile: 'data/rjtt.json',
    refLat: 35.5494,
    refLon: 139.7798,
    bbox: { south: 35.525, west: 139.75, north: 35.572, east: 139.815 },
    supportsSector: true,
    defaultSector: 'EAST',
    sectorAxis: {
      spineHeadingDeg: 150,
      dividerCrossM: 600,
      standOverlapM: 40,
      minWestCrossM: -1800,
      maxEastCrossM: 1800,
    },
    flows: [
      {
        id: 'NORTH',
        label: 'NORTH',
        arrivalRunways: ['34L', '34R'],
        departureRunways: ['34L', '05'],
        sectorRunways: {
          WEST: { arrivalRunways: ['34L'], departureRunways: ['34L'] },
          EAST: { arrivalRunways: ['34R'], departureRunways: ['05'] },
        },
      },
      {
        id: 'SOUTH',
        label: 'SOUTH',
        arrivalRunways: ['22', '23'],
        departureRunways: ['16R', '16L'],
        sectorRunways: {
          WEST: { arrivalRunways: ['22'], departureRunways: ['16R'] },
          EAST: { arrivalRunways: ['23'], departureRunways: ['16L'] },
        },
      },
    ],
    airlines: [
      { code: 'ANA', weight: 4 },
      { code: 'JAL', weight: 4 },
      { code: 'SKY', weight: 2 },
      { code: 'ADO', weight: 2 },
      { code: 'SNJ', weight: 1 },
      { code: 'SFJ', weight: 1 },
      { code: 'KAL', weight: 1 },
      { code: 'AAR', weight: 1 },
      { code: 'DAL', weight: 1 },
      { code: 'UAL', weight: 1 },
      { code: 'BAW', weight: 1 },
    ],
    defaultAircraftTypes: ['B77W', 'A359', 'B788', 'B763', 'A321', 'B738'],
  },
  {
    icao: 'RJBB',
    name: 'Osaka Kansai',
    localName: '오사카 간사이',
    region: 'EAST ASIA',
    badgeText: '2 RWY',
    dataFile: 'data/rjbb.json',
    refLat: 34.4347,
    refLon: 135.2441,
    bbox: { south: 34.41, west: 135.205, north: 34.46, east: 135.275 },
    supportsSector: false,
    defaultSector: 'FULL',
    flows: [
      {
        id: 'RWY06',
        label: 'RWY 06',
        arrivalRunways: ['06L'],
        departureRunways: ['06R'],
      },
      {
        id: 'RWY24',
        label: 'RWY 24',
        arrivalRunways: ['24R'],
        departureRunways: ['24L'],
      },
    ],
    airlines: [
      { code: 'APJ', weight: 3 },
      { code: 'ANA', weight: 3 },
      { code: 'JAL', weight: 3 },
      { code: 'KAL', weight: 2 },
      { code: 'AAR', weight: 2 },
      { code: 'JJA', weight: 2 },
      { code: 'JNA', weight: 1 },
      { code: 'CPA', weight: 1 },
      { code: 'EVA', weight: 1 },
      { code: 'SIA', weight: 1 },
    ],
    defaultAircraftTypes: ['A321', 'A320', 'B738', 'B788', 'A359'],
  },
  {
    icao: 'RJAA',
    name: 'Tokyo Narita',
    localName: '도쿄 나리타',
    region: 'EAST ASIA',
    badgeText: '2 RWY',
    dataFile: 'data/rjaa.json',
    refLat: 35.772,
    refLon: 140.3929,
    bbox: { south: 35.745, west: 140.365, north: 35.805, east: 140.42 },
    supportsSector: false,
    defaultSector: 'FULL',
    flows: [
      {
        id: 'SOUTH',
        label: 'SOUTH',
        arrivalRunways: ['16L'],
        departureRunways: ['16R'],
      },
      {
        id: 'NORTH',
        label: 'NORTH',
        arrivalRunways: ['34R'],
        departureRunways: ['34L'],
      },
    ],
    airlines: [
      { code: 'ANA', weight: 3 },
      { code: 'JAL', weight: 3 },
      { code: 'ZIP', weight: 2 },
      { code: 'JJP', weight: 2 },
      { code: 'APJ', weight: 2 },
      { code: 'UAL', weight: 1 },
      { code: 'DAL', weight: 1 },
      { code: 'KAL', weight: 1 },
      { code: 'CPA', weight: 1 },
      { code: 'SIA', weight: 1 },
    ],
    defaultAircraftTypes: ['B77W', 'B789', 'A359', 'A321', 'B738'],
  },
  {
    icao: 'RCTP',
    name: 'Taipei Taoyuan',
    localName: '타이베이 타오위안',
    region: 'EAST ASIA',
    badgeText: '2 RWY',
    dataFile: 'data/rctp.json',
    refLat: 25.0797,
    refLon: 121.2342,
    bbox: { south: 25.06, west: 121.205, north: 25.098, east: 121.26 },
    supportsSector: false,
    defaultSector: 'FULL',
    flows: [
      {
        id: 'RWY05',
        label: 'RWY 05',
        arrivalRunways: ['05L'],
        departureRunways: ['05R'],
      },
      {
        id: 'RWY23',
        label: 'RWY 23',
        arrivalRunways: ['23R'],
        departureRunways: ['23L'],
      },
    ],
    airlines: [
      { code: 'CAL', weight: 4 },
      { code: 'EVA', weight: 4 },
      { code: 'SJX', weight: 2 },
      { code: 'TTW', weight: 2 },
      { code: 'CPA', weight: 1 },
      { code: 'KAL', weight: 1 },
      { code: 'AAR', weight: 1 },
      { code: 'ANA', weight: 1 },
      { code: 'JAL', weight: 1 },
      { code: 'SIA', weight: 1 },
    ],
    defaultAircraftTypes: ['A359', 'B77W', 'B789', 'A333', 'A321'],
  },

  // ===================== SE ASIA =====================
  {
    icao: 'WSSS',
    name: 'Singapore Changi',
    localName: '싱가포르 창이',
    region: 'SE ASIA',
    badgeText: 'SECTOR',
    dataFile: 'data/wsss.json',
    refLat: 1.3644,
    refLon: 103.9915,
    bbox: { south: 1.325, west: 103.97, north: 1.39, east: 104.02 },
    supportsSector: true,
    defaultSector: 'WEST',
    sectorAxis: {
      spineHeadingDeg: 23,
      dividerCrossM: 120,
      standOverlapM: 60,
      minWestCrossM: -1100,
      maxEastCrossM: 1000,
    },
    flows: [
      {
        id: 'RWY02',
        label: 'RWY 02',
        arrivalRunways: ['02L', '02C'],
        departureRunways: ['02L', '02C'],
        sectorRunways: {
          WEST: { arrivalRunways: ['02L'], departureRunways: ['02L'] },
          EAST: { arrivalRunways: ['02C'], departureRunways: ['02C'] },
        },
      },
      {
        id: 'RWY20',
        label: 'RWY 20',
        arrivalRunways: ['20R', '20C'],
        departureRunways: ['20R', '20C'],
        sectorRunways: {
          WEST: { arrivalRunways: ['20R'], departureRunways: ['20R'] },
          EAST: { arrivalRunways: ['20C'], departureRunways: ['20C'] },
        },
      },
    ],
    airlines: [
      { code: 'SIA', weight: 5 },
      { code: 'TGW', weight: 3 },
      { code: 'QFA', weight: 2 },
      { code: 'BAW', weight: 1 },
      { code: 'CPA', weight: 2 },
      { code: 'KAL', weight: 1 },
      { code: 'ANA', weight: 1 },
      { code: 'UAE', weight: 1 },
      { code: 'QTR', weight: 1 },
      { code: 'MAS', weight: 2 },
    ],
    defaultAircraftTypes: ['A359', 'B77W', 'B78X', 'A388', 'A321', 'B738'],
  },
];

export const AIRPORT_BY_ICAO: Record<string, AirportConfig> = Object.fromEntries(
  AIRPORTS.map((a) => [a.icao, a])
);

export function getAirportConfig(icao: string): AirportConfig {
  return AIRPORT_BY_ICAO[icao] ?? AIRPORTS[0];
}

export function getActiveFlowRunways(
  config: AirportConfig,
  flowId: string,
  sector: 'EAST' | 'WEST' | 'FULL' = 'FULL'
): RunwayPairConfig {
  const flow = config.flows.find((f) => f.id === flowId) ?? config.flows[0];
  if (config.supportsSector && sector !== 'FULL' && flow.sectorRunways) {
    return flow.sectorRunways[sector];
  }
  return {
    arrivalRunways: [...flow.arrivalRunways],
    departureRunways: [...flow.departureRunways],
  };
}
