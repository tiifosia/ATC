export type Point2D = [number, number];

export interface WorldBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface AirportMeta {
  icao: string;
  name: string;
  refLat: number;
  refLon: number;
  cosRefLat: number;
  bbox: {
    south: number;
    west: number;
    north: number;
    east: number;
  };
  boundsMeters: WorldBounds;
  fetchedAt: string;
  source: string;
  counts: {
    runways: number;
    taxiways: number;
    aprons: number;
    terminals: number;
    parkings: number;
  };
}

export interface Runway {
  id: string;
  ref: string;
  widthM: number;
  lengthM: number;
  surface?: string;
  points: Point2D[];
  startLabel?: string;
  endLabel?: string;
}

export interface Taxiway {
  id: string;
  ref?: string;
  kind: 'taxiway' | 'taxilane';
  widthM: number;
  points: Point2D[];
}

export interface AirportPolygon {
  id: string;
  name?: string;
  nameKo?: string;
  outer: Point2D[][];
  inner?: Point2D[][];
  centroid: Point2D;
}

export interface ParkingSpot {
  id: string;
  ref?: string;
  kind: 'parking_position' | 'gate';
  x: number;
  y: number;
  heading?: number;
}

export interface AirportData {
  meta: AirportMeta;
  runways: Runway[];
  taxiways: Taxiway[];
  aprons: AirportPolygon[];
  terminals: AirportPolygon[];
  parkings: ParkingSpot[];
}

export type AppMode = 'VIEWER' | 'GROUND' | 'APPROACH';

export interface LayerVisibility {
  runways: boolean;
  taxiways: boolean;
  terminals: boolean;
  gates: boolean;
  labels: boolean;
  routingGraph: boolean;
}

export interface CameraState {
  /** World X center in meters (East+) */
  centerX: number;
  /** World Y center in meters (North+) */
  centerY: number;
  /** Scale factor: CSS pixels per world meter */
  pixelsPerMeter: number;
}

export interface RadarReadout {
  zoomFactor: number;
  pixelsPerMeter: number;
  cursorX: number | null;
  cursorY: number | null;
  gatesLodActive: boolean;
}
