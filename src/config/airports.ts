export type AirportRegion = 'KOREA' | 'JAPAN' | 'EUROPE' | 'NORTH_AMERICA';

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
  flows: AirportFlowConfig[];
  airlines: AirlinePoolEntry[];
  defaultAircraftTypes: string[];
  standFilter?: StandAreaFilter;
  terminalFocus?: [number, number];
}

export const AIRPORTS: AirportConfig[] = [
  {
    icao: 'RKSI',
    name: "Incheon Int'l",
    localName: '인천',
    region: 'KOREA',
    badgeText: '4 RWY',
    dataFile: 'data/rksi.json',
    refLat: 37.4602,
    refLon: 126.4407,
    bbox: { south: 37.425, west: 126.395, north: 37.505, east: 126.495 },
    supportsSector: true,
    defaultSector: 'EAST',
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
        // Verified after fetching rkss.json in Step 2 (outer arr, inner dep)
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
        // Verified after fetching rkpk.json in Step 2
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
