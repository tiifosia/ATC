import type { Point2D } from './airport';

export type FlowDirection = 'SOUTH' | 'NORTH';
export type SimSpeed = 0 | 1 | 2 | 4;

export interface RunwayFlowConfig {
  arrivalRunways: [string, string];
  departureRunways: [string, string];
}

/**
 * Verified against real RKSI geometry in public/data/rksi.json:
 * - East pair: 15L/33R is OUTER (arrival), 15R/33L is INNER (departure)
 * - West pair: 16R/34L is OUTER (arrival), 16L/34R is INNER (departure)
 * Arrivals land on outer runways and must cross inner runways to reach T1/Concourse/T2.
 */
export const FLOW_CONFIG: Record<FlowDirection, RunwayFlowConfig> = {
  SOUTH: {
    arrivalRunways: ['15L', '16R'],
    departureRunways: ['15R', '16L'],
  },
  NORTH: {
    arrivalRunways: ['33R', '34L'],
    departureRunways: ['33L', '34R'],
  },
};

export interface GraphNode {
  id: number;
  x: number;
  y: number;
  kind: 'taxiway' | 'taxilane' | 'runway' | 'stand';
  runwayRef?: string;
  holdShortRunway?: string;
  standId?: string;
}

export interface GraphEdge {
  id: number;
  from: number;
  to: number;
  length: number;
  kind: 'taxiway' | 'taxilane' | 'runway' | 'stand';
  ref?: string;
  runwayRef?: string;
}

export interface StandInfo {
  id: string;
  ref: string;
  kind: 'parking_position' | 'gate';
  x: number;
  y: number;
  headingDeg: number;
  standNodeId: number;
  taxiNodeId: number;
}

export interface RunwayEndInfo {
  runwayRef: string;
  designator: string;
  fromStart: boolean;
  threshold: Point2D;
  farEnd: Point2D;
  headingDeg: number;
  lengthM: number;
  orderedRunwayNodeIds: number[];
  departureHoldNodeIds: number[];
}

export interface RunwayLineInfo {
  ref: string;
  p0: Point2D;
  p1: Point2D;
  lengthM: number;
  ux: number;
  uy: number;
  /** Unit normal oriented toward terminal center (0, 0) */
  nx: number;
  ny: number;
}

export interface GroundGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  adj: GraphEdge[][];
  stands: StandInfo[];
  standById: Map<string, StandInfo>;
  runwayEnds: Map<string, RunwayEndInfo>;
  runwayLines: Map<string, RunwayLineInfo>;
  holdShortNodeIds: number[];
}

export type AircraftRole = 'ARR' | 'DEP';

export type AircraftPhase =
  | 'LANDING_ROLL'
  | 'VACATING'
  | 'WAIT_GATE'
  | 'TAXI_IN'
  | 'HOLD_SHORT_CROSS'
  | 'PARKED'
  | 'REQ_PUSHBACK'
  | 'PUSHBACK'
  | 'WAIT_TAXI_OUT'
  | 'TAXI_OUT'
  | 'HOLD_SHORT_DEP'
  | 'LINEUP_TAKEOFF'
  | 'AIRBORNE';

export interface Aircraft {
  id: string;
  callsign: string;
  aircraftType: string;
  role: AircraftRole;
  phase: AircraftPhase;
  x: number;
  y: number;
  headingDeg: number;
  speedMps: number;
  assignedRunway: string;
  assignedStandId?: string;
  assignedStandRef?: string;
  currentNodeId: number;
  pathNodeIds: number[];
  pathIndex: number;
  holdShortRunwayRef?: string;
  holdShortRunwayLabel?: string;
  clearedToCrossRunways: string[];
  manualHold: boolean;
  conflictLevel: 'none' | 'caution' | 'conflict';
  incursionActive: boolean;
  statusBadge: string;
}

export interface RadioLogEntry {
  id: number;
  simTimeSec: number;
  speaker: 'PILOT' | 'ATC' | 'ALERT';
  callsign?: string;
  message: string;
}

export interface GroundStats {
  arrivalsCompleted: number;
  departuresCompleted: number;
  conflicts: number;
  incursions: number;
  score: number;
  simTimeSec: number;
}

export interface GroundSnapshot {
  flow: FlowDirection;
  speed: SimSpeed;
  aircraft: Aircraft[];
  selectedAircraftId: string | null;
  stats: GroundStats;
  radioLog: RadioLogEntry[];
  occupiedStandIds: Set<string>;
  conflictPairs: Array<[string, string, 'caution' | 'conflict']>;
  activeRunwayRefs: Set<string>;
}
