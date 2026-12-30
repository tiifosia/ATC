import {
  getActiveFlowRunways,
  isStandInConfigSector,
  projectSectorCross,
  type AirlinePoolEntry,
  type AirportConfig,
} from '../config/airports';
import {
  DIFFICULTY_CONFIG,
  type Aircraft,
  type ControlSector,
  type FlowDirection,
  type GroundGraph,
  type GroundSnapshot,
  type GroundStats,
  type RadioLogEntry,
  type SimSpeed,
  type StandInfo,
  type TrafficDifficulty,
} from '../types/ground';
import {
  findGroundPath,
  headingFromVector,
  projectPointToRunway,
  turnAngleDeg,
} from './groundGraph';

const SUBSTEP_MAX_SEC = 0.04;
const MAX_REAL_DT_SEC = 0.05;
const MAX_RADIO_LOG = 80;

// Taxiway following AI constants (prevents rear-end collisions on taxiways while keeping
// runway incursions and head-on/crossing conflicts under ATC responsibility)
const FOLLOW_DETECT_M = 110;
const FOLLOW_STOP_M = 52;
const FOLLOW_RESUME_M = 64;
const FOLLOW_CONE_DEG = 30;
const FOLLOW_SAME_DIR_DEG = 50;
const FOLLOW_STATIONARY_MAX_DEG = 125;

interface InternalAircraft extends Aircraft {
  landingRunwayRef?: string;
  parkedTimerSec: number;
  airborneTimerSec: number;
  onRunwayCenterline: boolean;
  /** Runway ref currently being vacated/crossed so we don't double-trigger on the same crossing */
  lastRunwayHoldCleared?: string;
  yieldTargetId?: string;
  yieldStuckSec: number;
  deadlockBypassTargetId?: string;
  deadlockBypassTimerSec: number;
}

function normalizeAngleDiff(fromDeg: number, toDeg: number): number {
  let diff = ((toDeg - fromDeg + 540) % 360) - 180;
  if (diff < -180) diff += 360;
  return diff;
}

function lerpHeading(currentDeg: number, targetDeg: number, maxStepDeg: number): number {
  const diff = normalizeAngleDiff(currentDeg, targetDeg);
  if (Math.abs(diff) <= maxStepDeg) return (targetDeg + 360) % 360;
  return (currentDeg + Math.sign(diff) * maxStepDeg + 360) % 360;
}

export class GroundSimulationEngine {
  private graph: GroundGraph;
  private config: AirportConfig;
  private flow: FlowDirection;
  private sector: ControlSector;
  private difficulty: TrafficDifficulty;
  private autoGate = false;
  private speed: SimSpeed = 1;
  private aircraft: InternalAircraft[] = [];
  private selectedAircraftId: string | null = null;
  private stats: GroundStats;
  private radioLog: RadioLogEntry[] = [];
  private occupiedStandIds = new Set<string>();
  private conflictPairs: Array<[string, string, 'caution' | 'conflict']> = [];
  private activeRunwayRefs = new Set<string>();

  private conflictEpisodes = new Set<string>();
  private incursionEpisodes = new Set<string>();
  private usedCallsigns = new Set<string>();
  private nextAircraftSeq = 1;
  private nextLogId = 1;
  private spawnTimerSec = 0;
  private nextSpawnDelaySec = 18;
  private allRunwayRefs: Set<string>;
  private activeFlowRunwayRefs: Set<string> = new Set();
  private dirtyListeners: Array<() => void> = [];

  constructor(
    graph: GroundGraph,
    config: AirportConfig,
    initialDifficulty: TrafficDifficulty = 'NORMAL'
  ) {
    this.graph = graph;
    this.config = config;
    this.flow = config.flows[0].id;
    this.sector = config.defaultSector;
    this.difficulty = initialDifficulty;
    this.allRunwayRefs = new Set(graph.runwayLines.keys());
    this.stats = {
      arrivalsCompleted: 0,
      departuresCompleted: 0,
      conflicts: 0,
      incursions: 0,
      score: 0,
      simTimeSec: 0,
    };
    this.reset(this.flow, this.sector);
  }

  private getFlowRunways() {
    return getActiveFlowRunways(this.config, this.flow, this.sector);
  }

  private refreshActiveFlowRunwayRefs(): void {
    const cfg = this.getFlowRunways();
    const refs = new Set<string>();
    for (const d of [...cfg.arrivalRunways, ...cfg.departureRunways]) {
      const end = this.graph.runwayEnds.get(d);
      if (end) refs.add(end.runwayRef);
    }
    this.activeFlowRunwayRefs = refs;
  }

  private getFlowLabel(flowId: string): string {
    return this.config.flows.find((f) => f.id === flowId)?.label ?? flowId;
  }

  public onImmediateChange(listener: () => void): () => void {
    this.dirtyListeners.push(listener);
    return () => {
      this.dirtyListeners = this.dirtyListeners.filter((l) => l !== listener);
    };
  }

  private emitImmediate(): void {
    for (const l of this.dirtyListeners) l();
  }

  public getFlow(): FlowDirection {
    return this.flow;
  }

  public getSector(): ControlSector {
    return this.sector;
  }

  public getDifficulty(): TrafficDifficulty {
    return this.difficulty;
  }

  public isAutoGateEnabled(): boolean {
    return this.autoGate;
  }

  public getSpeed(): SimSpeed {
    return this.speed;
  }

  private sampleSpawnDelaySec(): number {
    const cfg = DIFFICULTY_CONFIG[this.difficulty];
    const base = cfg.spawnMinSec + Math.random() * (cfg.spawnMaxSec - cfg.spawnMinSec);
    return this.config.supportsSector && this.sector === 'FULL' ? base * 0.75 : base;
  }

  public setSpeed(speed: SimSpeed): void {
    this.speed = speed;
    this.emitImmediate();
  }

  public setFlow(flow: FlowDirection): void {
    if (flow === this.flow) return;
    this.reset(flow, this.sector);
  }

  public setSector(sector: ControlSector): void {
    if (!this.config.supportsSector || sector === this.sector) return;
    this.reset(this.flow, sector);
  }

  public setDifficulty(difficulty: TrafficDifficulty): void {
    if (difficulty === this.difficulty) return;
    this.difficulty = difficulty;
    const cfg = DIFFICULTY_CONFIG[difficulty];
    const scaledMax =
      this.config.supportsSector && this.sector === 'FULL'
        ? cfg.spawnMaxSec * 0.75
        : cfg.spawnMaxSec;
    if (this.nextSpawnDelaySec > scaledMax) {
      this.nextSpawnDelaySec = this.sampleSpawnDelaySec();
    }
    this.logRadio('ATC', undefined, `TRAFFIC PRESET SET TO ${difficulty}`);
    this.emitImmediate();
  }

  public setAutoGate(enabled: boolean): void {
    if (enabled === this.autoGate) return;
    this.autoGate = enabled;
    this.logRadio('ATC', undefined, `AUTO GATE ${enabled ? 'ENABLED' : 'DISABLED'}`);
    if (enabled) {
      for (const ac of this.aircraft) {
        if (ac.role === 'ARR' && ac.phase === 'WAIT_GATE') {
          this.assignGate(ac.id);
        }
      }
    }
    this.emitImmediate();
  }

  public reset(flow: FlowDirection = this.flow, sector: ControlSector = this.sector): void {
    this.flow = flow;
    this.sector = this.config.supportsSector ? sector : 'FULL';
    this.refreshActiveFlowRunwayRefs();
    this.aircraft = [];
    this.selectedAircraftId = null;
    this.occupiedStandIds.clear();
    this.conflictPairs = [];
    this.activeRunwayRefs.clear();
    this.conflictEpisodes.clear();
    this.incursionEpisodes.clear();
    this.usedCallsigns.clear();
    this.radioLog = [];
    this.spawnTimerSec = 0;
    this.nextSpawnDelaySec = this.sampleSpawnDelaySec();
    this.stats = {
      arrivalsCompleted: 0,
      departuresCompleted: 0,
      conflicts: 0,
      incursions: 0,
      score: 0,
      simTimeSec: 0,
    };

    const cfg = this.getFlowRunways();
    const sectorTag = this.config.supportsSector ? ` [${this.sector}]` : '';
    const isMixed =
      cfg.arrivalRunways.length === 1 &&
      cfg.departureRunways.length === 1 &&
      cfg.arrivalRunways[0] === cfg.departureRunways[0];
    const rwyText = isMixed
      ? `MIXED RWY ${cfg.arrivalRunways[0]}`
      : `ARR ${cfg.arrivalRunways.join('/')} · DEP ${cfg.departureRunways.join('/')}`;
    this.logRadio(
      'ATC',
      undefined,
      `${this.config.icao} GROUND${sectorTag} ${this.getFlowLabel(flow)} · ${this.difficulty} — ${rwyText}`
    );

    // Spawn initial traffic sized for the active airport/sector
    if (this.config.supportsSector && this.sector === 'FULL') {
      this.spawnArrival();
      this.spawnArrival();
      this.spawnDeparture();
      this.spawnDeparture();
    } else {
      this.spawnArrival();
      this.spawnDeparture();
      this.spawnDeparture();
    }

    if (this.aircraft.length > 0) {
      this.selectedAircraftId = this.aircraft[0].id;
    }
    this.emitImmediate();
  }

  public selectAircraft(id: string | null): void {
    if (id !== null && !this.aircraft.some((a) => a.id === id)) {
      this.selectedAircraftId = null;
    } else {
      this.selectedAircraftId = id;
    }
    this.emitImmediate();
  }

  public getSnapshot(): GroundSnapshot {
    return {
      icao: this.config.icao,
      flow: this.flow,
      flowId: this.flow,
      sector: this.sector,
      supportsSector: this.config.supportsSector,
      difficulty: this.difficulty,
      autoGate: this.autoGate,
      speed: this.speed,
      aircraft: this.aircraft.map((ac) => ({
        id: ac.id,
        callsign: ac.callsign,
        aircraftType: ac.aircraftType,
        role: ac.role,
        phase: ac.phase,
        x: ac.x,
        y: ac.y,
        headingDeg: ac.headingDeg,
        speedMps: ac.speedMps,
        assignedRunway: ac.assignedRunway,
        assignedStandId: ac.assignedStandId,
        assignedStandRef: ac.assignedStandRef,
        currentNodeId: ac.currentNodeId,
        pathNodeIds: ac.pathNodeIds,
        pathIndex: ac.pathIndex,
        holdShortRunwayRef: ac.holdShortRunwayRef,
        holdShortRunwayLabel: ac.holdShortRunwayLabel,
        clearedToCrossRunways: ac.clearedToCrossRunways,
        manualHold: ac.manualHold,
        yieldingToTraffic: ac.yieldingToTraffic,
        conflictLevel: ac.conflictLevel,
        incursionActive: ac.incursionActive,
        statusBadge: ac.statusBadge,
      })),
      selectedAircraftId: this.selectedAircraftId,
      stats: { ...this.stats },
      radioLog: [...this.radioLog],
      occupiedStandIds: new Set(this.occupiedStandIds),
      conflictPairs: this.conflictPairs.map((p) => [p[0], p[1], p[2]]),
      activeRunwayRefs: new Set(this.activeRunwayRefs),
    };
  }

  private logRadio(
    speaker: RadioLogEntry['speaker'],
    callsign: string | undefined,
    message: string
  ): void {
    this.radioLog.push({
      id: this.nextLogId++,
      simTimeSec: this.stats.simTimeSec,
      speaker,
      callsign,
      message,
    });
    if (this.radioLog.length > MAX_RADIO_LOG) {
      this.radioLog.shift();
    }
  }

  private pickAirlineEntry(): AirlinePoolEntry {
    const pool = this.config.airlines;
    const totalWeight = pool.reduce((s, e) => s + (e.weight ?? 1), 0);
    let r = Math.random() * totalWeight;
    for (const entry of pool) {
      r -= entry.weight ?? 1;
      if (r <= 0) return entry;
    }
    return pool[0];
  }

  private generateCallsign(airlineCode: string): string {
    for (let attempt = 0; attempt < 40; attempt++) {
      const code = attempt < 15 ? airlineCode : this.pickAirlineEntry().code;
      const num = 100 + Math.floor(Math.random() * 899);
      const cs = `${code}${num}`;
      if (!this.usedCallsigns.has(cs)) {
        this.usedCallsigns.add(cs);
        return cs;
      }
    }
    const fallback = `${airlineCode}${this.nextAircraftSeq * 17}`;
    this.usedCallsigns.add(fallback);
    return fallback;
  }

  private randomAircraftType(entry?: AirlinePoolEntry): string {
    const types = entry?.aircraftTypes ?? this.config.defaultAircraftTypes;
    return types[Math.floor(Math.random() * types.length)] ?? 'A321';
  }

  private computeStatusBadge(ac: InternalAircraft): string {
    if (ac.incursionActive) return 'INCURSION';
    if (ac.manualHold && (ac.phase === 'TAXI_IN' || ac.phase === 'TAXI_OUT' || ac.phase === 'VACATING')) {
      return 'HOLD POS';
    }
    if (
      ac.yieldingToTraffic &&
      ac.speedMps < 1.2 &&
      (ac.phase === 'TAXI_IN' || ac.phase === 'TAXI_OUT' || ac.phase === 'VACATING')
    ) {
      return 'YIELD';
    }
    switch (ac.phase) {
      case 'LANDING_ROLL':
        return `LDG ${ac.assignedRunway}`;
      case 'VACATING':
        return `VAC ${ac.assignedRunway}`;
      case 'WAIT_GATE':
        return 'REQ GATE';
      case 'TAXI_IN':
        return ac.assignedStandRef ? `TXI ${ac.assignedStandRef}` : 'TAXI IN';
      case 'HOLD_SHORT_CROSS':
        return `HS ${ac.holdShortRunwayLabel ?? ac.holdShortRunwayRef ?? 'RWY'}`;
      case 'PARKED':
        return 'BLOCK ON';
      case 'REQ_PUSHBACK':
        return 'REQ PUSH';
      case 'PUSHBACK':
        return 'PUSHBACK';
      case 'WAIT_TAXI_OUT':
        return 'REQ TAXI';
      case 'TAXI_OUT':
        return ac.assignedRunway ? `TXO ${ac.assignedRunway}` : 'TAXI OUT';
      case 'HOLD_SHORT_DEP':
        return 'READY DEP';
      case 'LINEUP_TAKEOFF':
        return `T/O ${ac.assignedRunway}`;
      case 'AIRBORNE':
        return 'AIRBORNE';
    }
  }

  private activeRunwayDesignator(runwayRef: string): string {
    const cfg = this.getFlowRunways();
    const allFlowDesigs = [...cfg.arrivalRunways, ...cfg.departureRunways];
    for (const d of allFlowDesigs) {
      const end = this.graph.runwayEnds.get(d);
      if (end && end.runwayRef === runwayRef) return d;
    }
    return runwayRef.split('/')[0] ?? runwayRef;
  }

  private findArrivalExitPlan(
    runwayDesignator: string
  ): { fullPath: number[]; exitNodeId: number; vacatedNodeId: number } | null {
    const end = this.graph.runwayEnds.get(runwayDesignator);
    if (!end || end.orderedRunwayNodeIds.length < 3) return null;

    const rwyNodes = end.orderedRunwayNodeIds;
    const rvx = end.farEnd[0] - end.threshold[0];
    const rvy = end.farEnd[1] - end.threshold[1];

    interface ExitCand {
      rwyIdx: number;
      firstTaxiId: number;
      score: number;
    }

    const candidates: ExitCand[] = [];
    const endTurnpadFallbacks: ExitCand[] = [];

    const walkTurnoutVector = (rwyNodeId: number, firstTaxiId: number): [number, number] => {
      const origin = this.graph.nodes[rwyNodeId];
      let prevId = rwyNodeId;
      let curId = firstTaxiId;
      let traveled = Math.hypot(
        this.graph.nodes[curId].x - origin.x,
        this.graph.nodes[curId].y - origin.y
      );
      let hops = 0;
      while (traveled < 30 && hops < 8) {
        const cont: number[] = [];
        for (const e of this.graph.adj[curId]) {
          if (e.kind === 'runway' || e.kind === 'stand') continue;
          const nbId = e.from === curId ? e.to : e.from;
          if (nbId === prevId) continue;
          const nb = this.graph.nodes[nbId];
          if (nb.kind === 'runway' || nb.kind === 'stand') continue;
          cont.push(nbId);
        }
        if (cont.length !== 1) break;
        const nextId = cont[0];
        traveled += Math.hypot(
          this.graph.nodes[nextId].x - this.graph.nodes[curId].x,
          this.graph.nodes[nextId].y - this.graph.nodes[curId].y
        );
        prevId = curId;
        curId = nextId;
        hops++;
      }
      const endNode = this.graph.nodes[curId];
      return [endNode.x - origin.x, endNode.y - origin.y];
    };

    for (let i = 1; i < rwyNodes.length - 1; i++) {
      const nid = rwyNodes[i];
      const n = this.graph.nodes[nid];
      const p = projectPointToRunway(this.graph, end.runwayRef, n.x, n.y);
      const fracFromThreshold = end.fromStart ? p.alongFrac : 1 - p.alongFrac;
      if (fracFromThreshold < 0.42 || fracFromThreshold > 0.99) continue;

      for (const e of this.graph.adj[nid]) {
        const nbId = e.from === nid ? e.to : e.from;
        const nb = this.graph.nodes[nbId];
        if (nb.kind === 'runway' || nb.kind === 'stand') continue;
        const nbProj = projectPointToRunway(this.graph, end.runwayRef, nb.x, nb.y);
        if (nbProj.signedPerpM <= 1) continue; // Move toward terminal side

        const degImmediate = turnAngleDeg(rvx, rvy, nb.x - n.x, nb.y - n.y);
        const [bx, by] = walkTurnoutVector(nid, nbId);
        const degBranch = turnAngleDeg(rvx, rvy, bx, by);
        const exitDeg = Math.max(degImmediate, degBranch);

        if (degImmediate > 105 || degBranch > 105) {
          // Only keep end-of-runway turnpads as last-resort fallback if zero <=105° exits exist
          if (fracFromThreshold >= 0.90) {
            endTurnpadFallbacks.push({
              rwyIdx: i,
              firstTaxiId: nbId,
              score: Math.abs(1.0 - fracFromThreshold) + exitDeg * 0.01,
            });
          }
          continue;
        }

        const anglePenalty =
          exitDeg <= 55 ? 0 : 0.18 + ((exitDeg - 55) / 50) * 0.25;
        const distScore = Math.abs(fracFromThreshold - 0.62) + anglePenalty;
        candidates.push({ rwyIdx: i, firstTaxiId: nbId, score: distScore });
      }
    }

    candidates.sort((a, b) => a.score - b.score);
    endTurnpadFallbacks.sort((a, b) => a.score - b.score);

    const tryExitCandidates = (
      pool: ExitCand[],
      enforceTurnLimit: boolean
    ): { fullPath: number[]; exitNodeId: number; vacatedNodeId: number } | null => {
      for (const cand of pool) {
        const exitNodeId = rwyNodes[cand.rwyIdx];
        // BFS out along non-runway edges toward a safe vacated position (90..185m from arr runway, >=85m from other runways)
        const seen = new Set<number>([exitNodeId, cand.firstTaxiId]);
        const parent = new Map<number, number>([[cand.firstTaxiId, exitNodeId]]);
        const queue: Array<{ id: number; prevId: number; depth: number }> = [
          { id: cand.firstTaxiId, prevId: exitNodeId, depth: 1 },
        ];
        let foundVacated: number | null = null;

        while (queue.length > 0 && foundVacated === null) {
          const { id, prevId, depth } = queue.shift()!;
          const n = this.graph.nodes[id];
          const prevNode = this.graph.nodes[prevId];
          const pArr = projectPointToRunway(this.graph, end.runwayRef, n.x, n.y);

          if (pArr.signedPerpM >= 90 && pArr.absPerpM <= 185) {
            let clearOfOthers = true;
            for (const otherRef of this.activeFlowRunwayRefs) {
              if (otherRef === end.runwayRef) continue;
              const pO = projectPointToRunway(this.graph, otherRef, n.x, n.y);
              if (pO.alongFrac >= -0.04 && pO.alongFrac <= 1.04 && pO.absPerpM < 85) {
                clearOfOthers = false;
                break;
              }
            }
            if (clearOfOthers) {
              const clearOfAircraft = !this.aircraft.some(
                (other) => Math.hypot(other.x - n.x, other.y - n.y) < 80
              );
              if (clearOfAircraft) {
                foundVacated = id;
                break;
              }
            }
          }

          if (depth >= 12) continue;
          const inVx = n.x - prevNode.x;
          const inVy = n.y - prevNode.y;
          for (const e of this.graph.adj[id]) {
            if (e.kind === 'runway' || e.kind === 'stand') continue;
            const nbId = e.from === id ? e.to : e.from;
            if (seen.has(nbId)) continue;
            const nb = this.graph.nodes[nbId];
            if (nb.kind === 'runway' || nb.kind === 'stand') continue;
            if (
              enforceTurnLimit &&
              turnAngleDeg(inVx, inVy, nb.x - n.x, nb.y - n.y) > 105
            ) {
              continue;
            }
            const nbProj = projectPointToRunway(this.graph, end.runwayRef, nb.x, nb.y);
            if (nbProj.signedPerpM < pArr.signedPerpM - 15) continue;
            if (nbProj.absPerpM > 220) continue;
            seen.add(nbId);
            parent.set(nbId, id);
            queue.push({ id: nbId, prevId: id, depth: depth + 1 });
          }
        }

        if (foundVacated !== null) {
          const vacateChain: number[] = [];
          let cur: number | undefined = foundVacated;
          while (cur !== undefined && cur !== exitNodeId) {
            vacateChain.push(cur);
            cur = parent.get(cur);
          }
          vacateChain.reverse();
          const rwyPrefix = rwyNodes.slice(0, cand.rwyIdx + 1);
          return {
            fullPath: [...rwyPrefix, ...vacateChain],
            exitNodeId,
            vacatedNodeId: foundVacated,
          };
        }
      }
      return null;
    };

    return (
      tryExitCandidates(candidates, true) ??
      tryExitCandidates(candidates, false) ??
      tryExitCandidates(endTurnpadFallbacks, false)
    );
  }

  public spawnArrival(): boolean {
    const arrRunways = this.getFlowRunways().arrivalRunways;
    const freeRunways = arrRunways.filter((desig) => {
      const end = this.graph.runwayEnds.get(desig);
      if (!end) return false;
      // Mixed-mode safety: delay new arrivals if ANY aircraft is landing, vacating, lining up,
      // taking off, or physically sitting within 45m of the same runway surface
      return !this.aircraft.some((ac) => {
        if (ac.phase === 'AIRBORNE' || ac.phase === 'PARKED' || ac.phase === 'REQ_PUSHBACK') {
          return false;
        }
        const acEnd = this.graph.runwayEnds.get(ac.assignedRunway);
        if (
          (ac.phase === 'LANDING_ROLL' ||
            ac.phase === 'VACATING' ||
            ac.phase === 'LINEUP_TAKEOFF') &&
          acEnd?.runwayRef === end.runwayRef
        ) {
          return true;
        }
        const p = projectPointToRunway(this.graph, end.runwayRef, ac.x, ac.y);
        return p.alongFrac >= -0.02 && p.alongFrac <= 1.02 && p.absPerpM < 45;
      });
    });
    if (freeRunways.length === 0) return false;

    const ordered = [...freeRunways].sort(() => Math.random() - 0.5);
    for (const desig of ordered) {
      const end = this.graph.runwayEnds.get(desig);
      if (!end) continue;
      const plan = this.findArrivalExitPlan(desig);
      if (!plan || plan.fullPath.length < 3) continue;

      const startNode = this.graph.nodes[plan.fullPath[0]];
      const airline = this.pickAirlineEntry();
      const callsign = this.generateCallsign(airline.code);
      const ac: InternalAircraft = {
        id: `ac-${this.nextAircraftSeq++}`,
        callsign,
        aircraftType: this.randomAircraftType(airline),
        role: 'ARR',
        phase: 'LANDING_ROLL',
        x: startNode.x,
        y: startNode.y,
        headingDeg: end.headingDeg,
        speedMps: 65,
        assignedRunway: desig,
        landingRunwayRef: end.runwayRef,
        currentNodeId: startNode.id,
        pathNodeIds: plan.fullPath,
        pathIndex: 0,
        // Already cleared/vacating its own landing runway so it doesn't stop on its own exit hold short
        clearedToCrossRunways: [end.runwayRef],
        manualHold: false,
        yieldingToTraffic: false,
        conflictLevel: 'none',
        incursionActive: false,
        statusBadge: `LDG ${desig}`,
        parkedTimerSec: 0,
        airborneTimerSec: 0,
        onRunwayCenterline: true,
        yieldStuckSec: 0,
        deadlockBypassTimerSec: 0,
      };
      this.aircraft.push(ac);
      this.logRadio('PILOT', callsign, `TOUCHDOWN RWY ${desig}, LANDING ROLL`);
      return true;
    }

    return false;
  }

  private pickUnoccupiedStands(): StandInfo[] {
    return this.graph.stands.filter(
      (s) =>
        isStandInConfigSector(s, this.sector, this.config) &&
        !this.occupiedStandIds.has(s.id)
    );
  }

  public spawnDeparture(): boolean {
    const emptyStands = this.pickUnoccupiedStands();
    if (emptyStands.length === 0) return false;

    const depRunways = this.getFlowRunways().departureRunways;
    // Prefer stands with a visible pushback edge (>= 15m) so pushback animation reads clearly
    const longPush = emptyStands
      .filter((s) => {
        const tn = this.graph.nodes[s.taxiNodeId];
        return Math.hypot(s.x - tn.x, s.y - tn.y) >= 15;
      })
      .sort(() => Math.random() - 0.5);
    const shortPush = emptyStands
      .filter((s) => {
        const tn = this.graph.nodes[s.taxiNodeId];
        return Math.hypot(s.x - tn.x, s.y - tn.y) < 15;
      })
      .sort(() => Math.random() - 0.5);
    const shuffled = [...longPush, ...shortPush];

    for (let i = 0; i < Math.min(20, shuffled.length); i++) {
      const stand = shuffled[i];
      // Verify at least one departure runway threshold hold short is reachable
      let reachable = false;
      for (const desig of depRunways) {
        const end = this.graph.runwayEnds.get(desig);
        if (!end || end.departureHoldNodeIds.length === 0) continue;
        for (const holdNodeId of end.departureHoldNodeIds.slice(0, 4)) {
          const p = findGroundPath(this.graph, stand.taxiNodeId, holdNodeId, {
            avoidRunwayRefs: this.allRunwayRefs,
          });
          if (p && p.length >= 2) {
            reachable = true;
            break;
          }
        }
        if (reachable) break;
      }
      if (!reachable) continue;

      const divider = this.config.sectorAxis?.dividerCrossM ?? 0;
      const defaultDepRwy =
        depRunways.length === 1
          ? depRunways[0]
          : projectSectorCross(stand.x, stand.y, this.config.sectorAxis) >= divider
            ? depRunways[1] ?? depRunways[0]
            : depRunways[0];

      const airline = this.pickAirlineEntry();
      const callsign = this.generateCallsign(airline.code);
      this.occupiedStandIds.add(stand.id);
      const ac: InternalAircraft = {
        id: `ac-${this.nextAircraftSeq++}`,
        callsign,
        aircraftType: this.randomAircraftType(airline),
        role: 'DEP',
        phase: 'REQ_PUSHBACK',
        x: stand.x,
        y: stand.y,
        headingDeg: stand.headingDeg,
        speedMps: 0,
        assignedRunway: defaultDepRwy,
        assignedStandId: stand.id,
        assignedStandRef: stand.ref,
        currentNodeId: stand.standNodeId,
        pathNodeIds: [],
        pathIndex: 0,
        clearedToCrossRunways: [],
        manualHold: false,
        yieldingToTraffic: false,
        conflictLevel: 'none',
        incursionActive: false,
        statusBadge: 'REQ PUSH',
        parkedTimerSec: 0,
        airborneTimerSec: 0,
        onRunwayCenterline: false,
        yieldStuckSec: 0,
        deadlockBypassTimerSec: 0,
      };
      this.aircraft.push(ac);
      this.logRadio('PILOT', callsign, `AT STAND ${stand.ref}, REQ PUSHBACK`);
      return true;
    }

    return false;
  }

  public assignGate(aircraftId: string, standId?: string): boolean {
    const ac = this.aircraft.find((a) => a.id === aircraftId);
    if (!ac || ac.role !== 'ARR') return false;
    if (ac.phase !== 'WAIT_GATE' && ac.phase !== 'TAXI_IN' && ac.phase !== 'HOLD_SHORT_CROSS') {
      return false;
    }

    if (standId && standId === ac.assignedStandId && ac.phase === 'TAXI_IN') {
      return false;
    }
    if (!standId && ac.phase === 'TAXI_IN') {
      return false;
    }

    const candidates: StandInfo[] = [];
    if (standId) {
      const chosen = this.graph.standById.get(standId);
      if (!chosen) return false;
      if (!isStandInConfigSector(chosen, this.sector, this.config)) return false;
      if (this.occupiedStandIds.has(chosen.id) && chosen.id !== ac.assignedStandId) return false;
      candidates.push(chosen);
    } else {
      const empties = this.pickUnoccupiedStands();
      if (empties.length === 0) return false;
      // Prefer stands nearer to the aircraft (but with slight variety)
      empties.sort(
        (a, b) => Math.hypot(a.x - ac.x, a.y - ac.y) - Math.hypot(b.x - ac.x, b.y - ac.y)
      );
      candidates.push(...empties.slice(0, 20));
    }

    for (const stand of candidates) {
      const path = findGroundPath(
        this.graph,
        ac.currentNodeId,
        stand.standNodeId,
        ac.phase === 'WAIT_GATE'
          ? { initialHeadingDeg: ac.headingDeg, allowSharpFirstTurn: false }
          : {}
      );
      if (!path || path.length < 2) continue;

      if (ac.assignedStandId && ac.assignedStandId !== stand.id) {
        this.occupiedStandIds.delete(ac.assignedStandId);
      }
      this.occupiedStandIds.add(stand.id);
      ac.assignedStandId = stand.id;
      ac.assignedStandRef = stand.ref;
      ac.pathNodeIds = path;
      ac.pathIndex = 0;
      ac.manualHold = false;
      if (ac.phase === 'WAIT_GATE' || ac.phase === 'HOLD_SHORT_CROSS') {
        ac.phase = 'TAXI_IN';
        ac.holdShortRunwayRef = undefined;
        ac.holdShortRunwayLabel = undefined;
      }
      ac.statusBadge = this.computeStatusBadge(ac);
      this.logRadio('ATC', ac.callsign, `TAXI TO STAND ${stand.ref}`);
      this.emitImmediate();
      return true;
    }

    return false;
  }

  public commandPushback(aircraftId: string): boolean {
    const ac = this.aircraft.find((a) => a.id === aircraftId);
    if (!ac || ac.role !== 'DEP' || ac.phase !== 'REQ_PUSHBACK') return false;
    const stand = ac.assignedStandId ? this.graph.standById.get(ac.assignedStandId) : undefined;
    if (!stand) return false;

    ac.pathNodeIds = [stand.standNodeId, stand.taxiNodeId];
    ac.pathIndex = 0;
    ac.phase = 'PUSHBACK';
    ac.manualHold = false;
    ac.statusBadge = this.computeStatusBadge(ac);
    this.logRadio('ATC', ac.callsign, `PUSHBACK APPROVED FROM STAND ${stand.ref}`);
    this.emitImmediate();
    return true;
  }

  public commandTaxiToRunway(aircraftId: string, runwayDesignator: string): boolean {
    const ac = this.aircraft.find((a) => a.id === aircraftId);
    if (!ac || ac.role !== 'DEP') return false;
    if (ac.phase !== 'WAIT_TAXI_OUT' && ac.phase !== 'TAXI_OUT') return false;
    if (ac.phase === 'TAXI_OUT' && ac.assignedRunway === runwayDesignator) return false;

    const end = this.graph.runwayEnds.get(runwayDesignator);
    if (!end || end.departureHoldNodeIds.length === 0) return false;

    let bestPath: number[] | null = null;
    let bestCost = Infinity;

    const tryHoldNodes = (avoidRunways: boolean) => {
      for (const holdNodeId of end.departureHoldNodeIds.slice(0, 6)) {
        const path = findGroundPath(this.graph, ac.currentNodeId, holdNodeId, {
          avoidRunwayRefs: avoidRunways ? this.allRunwayRefs : undefined,
        });
        if (!path || path.length < 1) continue;
        let len = 0;
        let rwyEdgeCount = 0;
        for (let i = 1; i < path.length; i++) {
          const a = this.graph.nodes[path[i - 1]];
          const b = this.graph.nodes[path[i]];
          len += Math.hypot(b.x - a.x, b.y - a.y);
          if (a.kind === 'runway' || b.kind === 'runway') {
            rwyEdgeCount++;
          } else {
            const e = this.graph.adj[a.id].find(
              (edge) =>
                (edge.from === a.id && edge.to === b.id) ||
                (edge.from === b.id && edge.to === a.id)
            );
            if (e?.kind === 'runway') rwyEdgeCount++;
          }
        }
        const cost = len + rwyEdgeCount * 10000;
        if (cost < bestCost) {
          bestCost = cost;
          bestPath = path;
        }
      }
    };

    // First try routing purely on terminal-side taxiways avoiding all runways
    tryHoldNodes(true);
    // Fallback allowing a crossing if disconnected on an unusual stand
    if (!bestPath) tryHoldNodes(false);
    if (!bestPath) return false;

    const resolvedPath: number[] = bestPath;
    ac.assignedRunway = runwayDesignator;
    ac.pathNodeIds = resolvedPath;
    ac.pathIndex = 0;
    ac.manualHold = false;
    ac.holdShortRunwayRef = undefined;
    ac.holdShortRunwayLabel = undefined;

    if (resolvedPath.length === 1) {
      ac.phase = 'HOLD_SHORT_DEP';
      ac.speedMps = 0;
      this.logRadio('PILOT', ac.callsign, `HOLDING SHORT RWY ${runwayDesignator}, READY FOR DEP`);
    } else {
      ac.phase = 'TAXI_OUT';
      this.logRadio('ATC', ac.callsign, `TAXI TO HOLDING POINT RWY ${runwayDesignator}`);
    }
    ac.statusBadge = this.computeStatusBadge(ac);
    this.emitImmediate();
    return true;
  }

  public approveCrossRunway(aircraftId: string): boolean {
    const ac = this.aircraft.find((a) => a.id === aircraftId);
    if (!ac || ac.phase !== 'HOLD_SHORT_CROSS' || !ac.holdShortRunwayRef) return false;

    const ref = ac.holdShortRunwayRef;
    const label = ac.holdShortRunwayLabel ?? this.activeRunwayDesignator(ref);
    if (!ac.clearedToCrossRunways.includes(ref)) {
      ac.clearedToCrossRunways.push(ref);
    }
    ac.lastRunwayHoldCleared = ref;
    ac.holdShortRunwayRef = undefined;
    ac.holdShortRunwayLabel = undefined;
    ac.manualHold = false;
    ac.phase = ac.role === 'ARR' ? 'TAXI_IN' : 'TAXI_OUT';
    ac.statusBadge = this.computeStatusBadge(ac);
    this.logRadio('ATC', ac.callsign, `CROSS RWY ${label} APPROVED`);
    this.emitImmediate();
    return true;
  }

  public commandTakeoff(aircraftId: string): boolean {
    const ac = this.aircraft.find((a) => a.id === aircraftId);
    if (!ac || ac.role !== 'DEP' || ac.phase !== 'HOLD_SHORT_DEP') return false;

    const end = this.graph.runwayEnds.get(ac.assignedRunway);
    if (!end || end.orderedRunwayNodeIds.length < 2) return false;

    // Connect from the threshold-end Hold Short node to a runway centerline node near the threshold (full-length takeoff)
    const thresholdEntries = end.orderedRunwayNodeIds.filter((nid) => {
      const n = this.graph.nodes[nid];
      const p = projectPointToRunway(this.graph, end.runwayRef, n.x, n.y);
      const alongFromThreshM = end.fromStart ? p.alongM : end.lengthM - p.alongM;
      return alongFromThreshM <= 260;
    });
    const entryCandidates =
      thresholdEntries.length >= 2
        ? thresholdEntries
        : end.orderedRunwayNodeIds.slice(0, Math.min(5, end.orderedRunwayNodeIds.length));
    const extendedEntries = end.orderedRunwayNodeIds.filter((nid) => {
      const n = this.graph.nodes[nid];
      const p = projectPointToRunway(this.graph, end.runwayRef, n.x, n.y);
      const alongFromThreshM = end.fromStart ? p.alongM : end.lengthM - p.alongM;
      return alongFromThreshM <= Math.min(500, end.lengthM * 0.2);
    });
    const tvx = end.farEnd[0] - end.threshold[0];
    const tvy = end.farEnd[1] - end.threshold[1];
    const otherRunwayRefs = new Set<string>();
    for (const rRef of this.allRunwayRefs) {
      if (rRef !== end.runwayRef) otherRunwayRefs.add(rRef);
    }

    const computeConnectorEntryDeg = (path: number[]): number => {
      if (path.length < 2) return 0;
      const last = this.graph.nodes[path[path.length - 1]];
      let backIdx = path.length - 2;
      while (backIdx > 0) {
        const p = this.graph.nodes[path[backIdx]];
        if (Math.hypot(last.x - p.x, last.y - p.y) >= 15) break;
        backIdx--;
      }
      const prev = this.graph.nodes[path[backIdx]];
      return turnAngleDeg(last.x - prev.x, last.y - prev.y, tvx, tvy);
    };

    const pickBestEntry = (
      pool: number[],
      avoidOthers: boolean,
      strictAngle: boolean
    ) => {
      let bestConn: number[] | null = null;
      let bestNodeId = pool[0];
      let bestScore = Infinity;

      for (let i = 0; i < pool.length; i++) {
        const rwyNodeId = pool[i];
        const path = findGroundPath(
          this.graph,
          ac.currentNodeId,
          rwyNodeId,
          avoidOthers ? { avoidRunwayRefs: otherRunwayRefs } : {}
        );
        if (!path || path.length < 1) continue;
        let d = 0;
        for (let k = 1; k < path.length; k++) {
          const a = this.graph.nodes[path[k - 1]];
          const b = this.graph.nodes[path[k]];
          d += Math.hypot(b.x - a.x, b.y - a.y);
        }
        const entryDeg = computeConnectorEntryDeg(path);
        if (strictAngle && entryDeg > 120) continue;
        const score = d + (entryDeg > 60 ? (entryDeg - 60) * 1.2 : 0);
        if (score < bestScore) {
          bestScore = score;
          bestConn = path;
          bestNodeId = rwyNodeId;
        }
      }
      return bestConn ? { bestConn, bestNodeId } : null;
    };

    const chosen =
      pickBestEntry(entryCandidates, true, true) ??
      pickBestEntry(entryCandidates, false, true) ??
      (extendedEntries.length > 0 ? pickBestEntry(extendedEntries, true, true) : null) ??
      (extendedEntries.length > 0 ? pickBestEntry(extendedEntries, false, true) : null) ??
      pickBestEntry(entryCandidates, true, false) ??
      pickBestEntry(entryCandidates, false, false);
    if (!chosen) return false;
    const bestConnector = chosen.bestConn;
    const bestEntryNodeId = chosen.bestNodeId;

    const fullEntryIdx = end.orderedRunwayNodeIds.indexOf(bestEntryNodeId);
    const remainingRunway =
      fullEntryIdx >= 0 ? end.orderedRunwayNodeIds.slice(fullEntryIdx + 1) : [];
    if (remainingRunway.length === 0) return false;

    ac.pathNodeIds = [...bestConnector, ...remainingRunway];
    ac.pathIndex = 0;
    ac.onRunwayCenterline = false;
    ac.phase = 'LINEUP_TAKEOFF';
    ac.manualHold = false;
    ac.holdShortRunwayRef = undefined;
    ac.holdShortRunwayLabel = undefined;
    if (!ac.clearedToCrossRunways.includes(end.runwayRef)) {
      ac.clearedToCrossRunways.push(end.runwayRef);
    }
    ac.statusBadge = this.computeStatusBadge(ac);
    this.logRadio('ATC', ac.callsign, `RWY ${ac.assignedRunway} CLEARED FOR TAKEOFF`);
    this.emitImmediate();
    return true;
  }

  public toggleHold(aircraftId: string): boolean {
    const ac = this.aircraft.find((a) => a.id === aircraftId);
    if (!ac) return false;
    if (ac.phase !== 'TAXI_IN' && ac.phase !== 'TAXI_OUT' && ac.phase !== 'VACATING') {
      return false;
    }
    ac.manualHold = !ac.manualHold;
    if (ac.manualHold) {
      ac.speedMps = 0;
      this.logRadio('ATC', ac.callsign, 'HOLD POSITION');
    } else {
      this.logRadio('ATC', ac.callsign, 'CONTINUE TAXI');
    }
    ac.statusBadge = this.computeStatusBadge(ac);
    this.emitImmediate();
    return true;
  }

  public step(realDtSec: number): void {
    if (this.speed === 0) return;
    const clampedReal = Math.max(0, Math.min(MAX_REAL_DT_SEC, realDtSec));
    let remainingSimDt = clampedReal * this.speed;

    while (remainingSimDt > 1e-6) {
      const subDt = Math.min(SUBSTEP_MAX_SEC, remainingSimDt);
      this.stepFixed(subDt);
      remainingSimDt -= subDt;
    }
  }

  private stepFixed(dt: number): void {
    this.stats.simTimeSec += dt;
    this.spawnTimerSec += dt;

    if (this.spawnTimerSec >= this.nextSpawnDelaySec) {
      this.spawnTimerSec = 0;
      this.nextSpawnDelaySec = this.sampleSpawnDelaySec();
      const diffCfg = DIFFICULTY_CONFIG[this.difficulty];
      const maxActive =
        this.config.supportsSector && this.sector === 'FULL'
          ? Math.round(diffCfg.maxActiveBase * 1.5)
          : diffCfg.maxActiveBase;
      const activeCount = this.aircraft.filter(
        (a) => a.phase !== 'AIRBORNE' && a.phase !== 'PARKED'
      ).length;
      if (activeCount < maxActive) {
        const arrCount = this.aircraft.filter((a) => a.role === 'ARR').length;
        const depCount = this.aircraft.filter((a) => a.role === 'DEP').length;
        if (arrCount <= depCount) {
          if (!this.spawnArrival()) {
            // Mixed-mode runway temporarily busy: don't starve arrivals by endlessly spawning departures
            if (depCount >= arrCount + 2) {
              this.spawnTimerSec = Math.max(0, this.nextSpawnDelaySec - 3);
            } else {
              this.spawnDeparture();
            }
          }
        } else {
          if (!this.spawnDeparture()) this.spawnArrival();
        }
      }
    }

    const toRemove = new Set<string>();

    for (const ac of this.aircraft) {
      if (ac.phase === 'PARKED') {
        ac.speedMps = 0;
        ac.parkedTimerSec += dt;
        if (ac.parkedTimerSec >= 6) {
          if (ac.assignedStandId) this.occupiedStandIds.delete(ac.assignedStandId);
          this.usedCallsigns.delete(ac.callsign);
          toRemove.add(ac.id);
        }
        ac.statusBadge = this.computeStatusBadge(ac);
        continue;
      }

      if (ac.phase === 'AIRBORNE') {
        ac.airborneTimerSec += dt;
        const rad = (ac.headingDeg * Math.PI) / 180;
        ac.x += Math.sin(rad) * ac.speedMps * dt;
        ac.y += Math.cos(rad) * ac.speedMps * dt;
        if (ac.airborneTimerSec >= 3) {
          this.usedCallsigns.delete(ac.callsign);
          toRemove.add(ac.id);
        }
        ac.statusBadge = this.computeStatusBadge(ac);
        continue;
      }

      if (
        ac.phase === 'WAIT_GATE' ||
        ac.phase === 'HOLD_SHORT_CROSS' ||
        ac.phase === 'REQ_PUSHBACK' ||
        ac.phase === 'WAIT_TAXI_OUT' ||
        ac.phase === 'HOLD_SHORT_DEP'
      ) {
        ac.speedMps = 0;
        ac.statusBadge = this.computeStatusBadge(ac);
        continue;
      }

      if (ac.manualHold && (ac.phase === 'TAXI_IN' || ac.phase === 'TAXI_OUT' || ac.phase === 'VACATING')) {
        ac.speedMps = 0;
        ac.statusBadge = this.computeStatusBadge(ac);
        continue;
      }

      this.advanceAlongPath(ac, dt);
      ac.statusBadge = this.computeStatusBadge(ac);
    }

    if (toRemove.size > 0) {
      this.aircraft = this.aircraft.filter((a) => !toRemove.has(a.id));
      if (this.selectedAircraftId && toRemove.has(this.selectedAircraftId)) {
        this.selectedAircraftId = this.aircraft[0]?.id ?? null;
      }
      this.emitImmediate();
    }

    this.evaluateSafety();
  }

  private remainingPathDistance(ac: InternalAircraft): number {
    if (ac.pathIndex >= ac.pathNodeIds.length - 1) return 0;
    const nextN = this.graph.nodes[ac.pathNodeIds[ac.pathIndex + 1]];
    let dist = Math.hypot(nextN.x - ac.x, nextN.y - ac.y);
    for (let i = ac.pathIndex + 1; i < ac.pathNodeIds.length - 1; i++) {
      const a = this.graph.nodes[ac.pathNodeIds[i]];
      const b = this.graph.nodes[ac.pathNodeIds[i + 1]];
      dist += Math.hypot(b.x - a.x, b.y - a.y);
    }
    return dist;
  }

  private phaseYieldPriority(ac: InternalAircraft): number {
    if (ac.phase === 'VACATING') return 0;
    if (ac.phase === 'TAXI_IN') return 1;
    return 2;
  }

  private hasHigherPriority(a: InternalAircraft, b: InternalAircraft): boolean {
    const pa = this.phaseYieldPriority(a);
    const pb = this.phaseYieldPriority(b);
    if (pa !== pb) return pa < pb;
    const da = this.remainingPathDistance(a);
    const db = this.remainingPathDistance(b);
    if (Math.abs(da - db) > 1e-3) return da < db;
    return a.id < b.id;
  }

  private applyTaxiwayFollowing(
    ac: InternalAircraft,
    baseMaxSpd: number,
    dt: number
  ): number {
    if (ac.deadlockBypassTimerSec > 0) {
      ac.deadlockBypassTimerSec = Math.max(0, ac.deadlockBypassTimerSec - dt);
      if (ac.deadlockBypassTimerSec <= 0) {
        ac.deadlockBypassTargetId = undefined;
      }
    }

    // Never halt on top of an active runway strip while yielding to traffic ahead
    for (const rRef of this.activeFlowRunwayRefs) {
      const p = projectPointToRunway(this.graph, rRef, ac.x, ac.y);
      if (p.alongFrac >= -0.02 && p.alongFrac <= 1.02 && p.absPerpM < 45) {
        ac.yieldingToTraffic = false;
        ac.yieldTargetId = undefined;
        ac.yieldStuckSec = 0;
        return baseMaxSpd;
      }
    }

    const nextNode = this.graph.nodes[ac.pathNodeIds[ac.pathIndex + 1]];
    const travelHdg = nextNode
      ? headingFromVector(nextNode.x - ac.x, nextNode.y - ac.y)
      : ac.headingDeg;

    let minDist = Infinity;
    let bestLeader: InternalAircraft | null = null;

    for (let i = 0; i < this.aircraft.length; i++) {
      const other = this.aircraft[i];
      if (other.id === ac.id) continue;
      if (ac.deadlockBypassTargetId === other.id && ac.deadlockBypassTimerSec > 0) {
        continue;
      }
      // Ignore airborne, parked, or runway-rolling traffic (incursions remain ATC responsibility)
      if (
        other.phase === 'AIRBORNE' ||
        other.phase === 'PARKED' ||
        other.phase === 'REQ_PUSHBACK' ||
        other.phase === 'LANDING_ROLL' ||
        other.phase === 'LINEUP_TAKEOFF'
      ) {
        continue;
      }

      const dx = other.x - ac.x;
      const dy = other.y - ac.y;
      const dist = Math.hypot(dx, dy);
      if (dist >= FOLLOW_DETECT_M || dist < 1) continue;

      const bearing = headingFromVector(dx, dy);
      if (Math.abs(normalizeAngleDiff(travelHdg, bearing)) > FOLLOW_CONE_DEG) continue;

      const hdgDiff = Math.abs(normalizeAngleDiff(travelHdg, other.headingDeg));
      const sameDir = hdgDiff <= FOLLOW_SAME_DIR_DEG;
      const stationaryNonOpposite =
        other.speedMps < 0.8 && hdgDiff <= FOLLOW_STATIONARY_MAX_DEG;
      if (!sameDir && !stationaryNonOpposite) continue;

      if (dist < minDist) {
        minDist = dist;
        bestLeader = other;
      }
    }

    if (!bestLeader || !Number.isFinite(minDist)) {
      ac.yieldingToTraffic = false;
      ac.yieldTargetId = undefined;
      ac.yieldStuckSec = 0;
      return baseMaxSpd;
    }

    // Cycle detection along yieldTargetId chain (up to 16 hops)
    const acById = new Map<string, InternalAircraft>();
    for (const a of this.aircraft) acById.set(a.id, a);

    const cycleMembers: InternalAircraft[] = [];
    let foundCycle = false;
    if (bestLeader.yieldingToTraffic && bestLeader.yieldTargetId === ac.id) {
      foundCycle = true;
      cycleMembers.push(bestLeader);
    } else {
      const visited = new Set<string>([ac.id]);
      let cur: InternalAircraft | undefined = bestLeader;
      for (let hop = 0; hop < 16 && cur; hop++) {
        if (visited.has(cur.id)) {
          if (cur.id === ac.id) foundCycle = true;
          break;
        }
        visited.add(cur.id);
        cycleMembers.push(cur);
        if (!cur.yieldTargetId) break;
        if (cur.yieldTargetId === ac.id) {
          foundCycle = true;
          break;
        }
        cur = acById.get(cur.yieldTargetId);
      }
    }

    if (foundCycle) {
      const winsAll = cycleMembers.every((m) => this.hasHigherPriority(ac, m));
      if (winsAll) {
        ac.deadlockBypassTargetId = bestLeader.id;
        ac.deadlockBypassTimerSec = 5;
        ac.yieldTargetId = undefined;
        ac.yieldingToTraffic = false;
        ac.yieldStuckSec = 0;
        return baseMaxSpd;
      }
    }

    const leaderSpeed = bestLeader.speedMps;
    const stopThreshold = ac.yieldingToTraffic ? FOLLOW_RESUME_M : FOLLOW_STOP_M;
    let capped = baseMaxSpd;
    let isStoppedOrHeavyYield = false;

    if (minDist <= stopThreshold) {
      ac.yieldingToTraffic = true;
      capped = 0;
      isStoppedOrHeavyYield = true;
    } else {
      const ratio = (minDist - FOLLOW_STOP_M) / (FOLLOW_DETECT_M - FOLLOW_STOP_M);
      capped = Math.min(baseMaxSpd, Math.max(0, ratio * baseMaxSpd));
      if (minDist < 82) {
        capped = Math.min(capped, leaderSpeed + 1.5);
      }
      ac.yieldingToTraffic = capped < baseMaxSpd * 0.55;
      isStoppedOrHeavyYield = capped < 1.0;
    }

    if (isStoppedOrHeavyYield) {
      ac.yieldTargetId = bestLeader.id;
      const leaderWaitingAtc =
        bestLeader.manualHold ||
        bestLeader.phase === 'HOLD_SHORT_DEP' ||
        bestLeader.phase === 'HOLD_SHORT_CROSS' ||
        bestLeader.phase === 'WAIT_GATE' ||
        bestLeader.phase === 'WAIT_TAXI_OUT';
      if (!leaderWaitingAtc && bestLeader.speedMps < 0.8) {
        ac.yieldStuckSec += dt;
        const shouldBreak =
          (ac.yieldStuckSec >= 8 && this.hasHigherPriority(ac, bestLeader)) ||
          ac.yieldStuckSec >= 14;
        if (shouldBreak) {
          ac.deadlockBypassTargetId = bestLeader.id;
          ac.deadlockBypassTimerSec = 6;
          ac.yieldStuckSec = 0;
          ac.yieldingToTraffic = false;
          ac.yieldTargetId = undefined;
          return baseMaxSpd;
        }
      } else {
        ac.yieldStuckSec = 0;
      }
    } else {
      ac.yieldTargetId = undefined;
      ac.yieldStuckSec = 0;
    }

    return capped;
  }

  private computeLookAheadHeading(ac: InternalAircraft, lookAheadM = 14): number | null {
    let acc = 0;
    let prevX = ac.x;
    let prevY = ac.y;
    let targetX = ac.x;
    let targetY = ac.y;
    for (let i = ac.pathIndex + 1; i < ac.pathNodeIds.length; i++) {
      const n = this.graph.nodes[ac.pathNodeIds[i]];
      if (!n) break;
      const seg = Math.hypot(n.x - prevX, n.y - prevY);
      acc += seg;
      targetX = n.x;
      targetY = n.y;
      prevX = n.x;
      prevY = n.y;
      if (acc >= lookAheadM) break;
    }
    const dx = targetX - ac.x;
    const dy = targetY - ac.y;
    if (Math.hypot(dx, dy) < 0.05) return null;
    return headingFromVector(dx, dy);
  }

  private computeTargetSpeed(ac: InternalAircraft, dt: number): number {
    if (ac.phase === 'PUSHBACK') {
      ac.yieldingToTraffic = false;
      ac.yieldTargetId = undefined;
      ac.yieldStuckSec = 0;
      return 3.5;
    }

    if (ac.phase === 'LANDING_ROLL') {
      ac.yieldingToTraffic = false;
      ac.yieldTargetId = undefined;
      ac.yieldStuckSec = 0;
      // Smooth deceleration down to 14 m/s as approaching the exit node
      let distToExit = 0;
      let started = false;
      for (let i = ac.pathIndex; i < ac.pathNodeIds.length - 1; i++) {
        const a = this.graph.nodes[ac.pathNodeIds[i]];
        const b = this.graph.nodes[ac.pathNodeIds[i + 1]];
        if (a.kind !== 'runway') break;
        if (!started) {
          distToExit += Math.hypot(b.x - ac.x, b.y - ac.y);
          started = true;
        } else {
          distToExit += Math.hypot(b.x - a.x, b.y - a.y);
        }
      }
      return Math.max(14, Math.min(65, 14 + Math.sqrt(Math.max(0, distToExit) * 1.45)));
    }

    if (ac.phase === 'VACATING') {
      const rem = this.remainingPathDistance(ac);
      const baseSpd = Math.max(3.5, Math.min(13, 3 + Math.sqrt(rem * 1.2)));
      return this.applyTaxiwayFollowing(ac, baseSpd, dt);
    }

    if (ac.phase === 'LINEUP_TAKEOFF') {
      ac.yieldingToTraffic = false;
      ac.yieldTargetId = undefined;
      ac.yieldStuckSec = 0;
      const curNode = this.graph.nodes[ac.pathNodeIds[ac.pathIndex]];
      if (curNode?.kind === 'runway' || ac.onRunwayCenterline) {
        ac.onRunwayCenterline = true;
        return 75;
      }
      return 9;
    }

    // TAXI_IN / TAXI_OUT
    const curNode = this.graph.nodes[ac.pathNodeIds[ac.pathIndex]];
    const nextNode = this.graph.nodes[ac.pathNodeIds[ac.pathIndex + 1]];
    if (!curNode || !nextNode) {
      ac.yieldingToTraffic = false;
      ac.yieldTargetId = undefined;
      ac.yieldStuckSec = 0;
      return 0;
    }

    let maxSpd = 11;
    if (curNode.kind === 'taxilane' || nextNode.kind === 'taxilane') maxSpd = 6.5;
    if (curNode.kind === 'stand' || nextNode.kind === 'stand') maxSpd = 4.5;

    // Check upcoming corner sharpness
    if (ac.pathIndex + 2 < ac.pathNodeIds.length) {
      const afterNode = this.graph.nodes[ac.pathNodeIds[ac.pathIndex + 2]];
      const h1 = headingFromVector(nextNode.x - ac.x, nextNode.y - ac.y);
      const h2 = headingFromVector(afterNode.x - nextNode.x, afterNode.y - nextNode.y);
      const turnDeg = Math.abs(normalizeAngleDiff(h1, h2));
      if (turnDeg > 35) maxSpd = Math.min(maxSpd, 5.5);
    }

    // Slow smoothly when approaching destination
    const rem = this.remainingPathDistance(ac);
    if (rem < 45) maxSpd = Math.min(maxSpd, Math.max(3.5, 2.5 + rem * 0.18));
    return this.applyTaxiwayFollowing(ac, maxSpd, dt);
  }

  private advanceAlongPath(ac: InternalAircraft, dt: number): void {
    const targetSpeed = this.computeTargetSpeed(ac, dt);

    if (ac.phase === 'LINEUP_TAKEOFF' && ac.onRunwayCenterline) {
      ac.speedMps = Math.min(targetSpeed, ac.speedMps + 2.6 * dt);
    } else if (ac.phase === 'LANDING_ROLL') {
      if (targetSpeed < ac.speedMps) {
        ac.speedMps = Math.max(targetSpeed, ac.speedMps - 2.8 * dt);
      } else {
        ac.speedMps = targetSpeed;
      }
    } else if (ac.phase === 'PUSHBACK') {
      ac.speedMps = targetSpeed;
    } else {
      const accel = targetSpeed > ac.speedMps ? 2.2 : 3.2;
      if (Math.abs(targetSpeed - ac.speedMps) <= accel * dt) {
        ac.speedMps = targetSpeed;
      } else {
        ac.speedMps += Math.sign(targetSpeed - ac.speedMps) * accel * dt;
      }
    }

    let remainingDist = ac.speedMps * dt;
    let safetyIter = 0;

    while (remainingDist > 1e-4 && safetyIter++ < 32) {
      if (ac.pathIndex >= ac.pathNodeIds.length - 1) {
        this.handlePathCompleted(ac);
        return;
      }

      const nextNodeId = ac.pathNodeIds[ac.pathIndex + 1];
      const nextNode = this.graph.nodes[nextNodeId];
      const dx = nextNode.x - ac.x;
      const dy = nextNode.y - ac.y;
      const segDist = Math.hypot(dx, dy);

      if (segDist > 0.01) {
        if (ac.phase !== 'PUSHBACK') {
          const targetHdg = this.computeLookAheadHeading(ac, 14) ?? headingFromVector(dx, dy);
          ac.headingDeg = lerpHeading(ac.headingDeg, targetHdg, 140 * dt);
        }
      }

      if (remainingDist < segDist) {
        const ratio = segDist > 1e-6 ? remainingDist / segDist : 0;
        ac.x += dx * ratio;
        ac.y += dy * ratio;
        remainingDist = 0;
        break;
      }

      // Arrived at nextNodeId
      ac.x = Number.isFinite(nextNode.x) ? nextNode.x : ac.x;
      ac.y = Number.isFinite(nextNode.y) ? nextNode.y : ac.y;
      if (!Number.isFinite(ac.headingDeg)) ac.headingDeg = 0;
      if (!Number.isFinite(ac.speedMps)) ac.speedMps = 0;
      ac.currentNodeId = nextNodeId;
      ac.pathIndex++;
      remainingDist -= segDist;

      // Transition LANDING_ROLL -> VACATING once leaving runway centerline nodes
      if (ac.phase === 'LANDING_ROLL' && nextNode.kind !== 'runway') {
        ac.onRunwayCenterline = false;
        ac.phase = 'VACATING';
      }

      // Check airborne transition during takeoff roll
      if (ac.phase === 'LINEUP_TAKEOFF' && ac.onRunwayCenterline) {
        const end = this.graph.runwayEnds.get(ac.assignedRunway);
        if (end) {
          const p = projectPointToRunway(this.graph, end.runwayRef, ac.x, ac.y);
          const rolledFrac = end.fromStart ? p.alongFrac : 1 - p.alongFrac;
          if ((rolledFrac >= 0.75 && ac.speedMps >= 68) || ac.pathIndex >= ac.pathNodeIds.length - 1) {
            this.completeTakeoff(ac);
            return;
          }
        }
      }

      // Auto-stop at Hold Short node for any un-cleared ACTIVE runway crossing
      if (
        (ac.phase === 'TAXI_IN' || ac.phase === 'TAXI_OUT') &&
        nextNode.holdShortRunway &&
        this.activeFlowRunwayRefs.has(nextNode.holdShortRunway) &&
        ac.pathIndex < ac.pathNodeIds.length - 1
      ) {
        const rRef = nextNode.holdShortRunway;
        const alreadyCleared = ac.clearedToCrossRunways.includes(rRef);
        // Only trigger when the NEXT edge moves closer to that runway centerline
        const afterNode = this.graph.nodes[ac.pathNodeIds[ac.pathIndex + 1]];
        const curPerp = projectPointToRunway(this.graph, rRef, nextNode.x, nextNode.y).absPerpM;
        const afterPerp = projectPointToRunway(this.graph, rRef, afterNode.x, afterNode.y).absPerpM;
        const enteringRunway = curPerp >= 44 && afterPerp < curPerp && afterPerp < 55;

        if (!alreadyCleared && enteringRunway) {
          const label = this.activeRunwayDesignator(rRef);
          ac.phase = 'HOLD_SHORT_CROSS';
          ac.speedMps = 0;
          ac.holdShortRunwayRef = rRef;
          ac.holdShortRunwayLabel = label;
          this.logRadio('PILOT', ac.callsign, `HOLDING SHORT RWY ${label}, REQ CROSSING`);
          this.emitImmediate();
          return;
        }
      }

      if (ac.pathIndex >= ac.pathNodeIds.length - 1) {
        this.handlePathCompleted(ac);
        return;
      }
    }
  }

  private completeTakeoff(ac: InternalAircraft): void {
    ac.phase = 'AIRBORNE';
    ac.airborneTimerSec = 0;
    ac.speedMps = Math.max(75, ac.speedMps);
    this.stats.departuresCompleted++;
    this.stats.score += 100;
    this.logRadio(
      'PILOT',
      ac.callsign,
      `AIRBORNE RWY ${ac.assignedRunway}, CONTACT DEPARTURE (+100)`
    );
    this.emitImmediate();
  }

  private handlePathCompleted(ac: InternalAircraft): void {
    ac.speedMps = 0;
    ac.yieldTargetId = undefined;
    ac.yieldStuckSec = 0;
    ac.deadlockBypassTargetId = undefined;
    ac.deadlockBypassTimerSec = 0;

    if (ac.phase === 'VACATING' || ac.phase === 'LANDING_ROLL') {
      ac.onRunwayCenterline = false;
      ac.yieldingToTraffic = false;
      ac.phase = 'WAIT_GATE';
      this.logRadio('PILOT', ac.callsign, `VACATED RWY ${ac.assignedRunway}, REQ TAXI TO GATE`);
      if (this.autoGate) {
        this.assignGate(ac.id);
      } else {
        this.emitImmediate();
      }
      return;
    }

    if (ac.phase === 'TAXI_IN') {
      const stand = ac.assignedStandId ? this.graph.standById.get(ac.assignedStandId) : undefined;
      if (stand) {
        ac.x = stand.x;
        ac.y = stand.y;
        ac.headingDeg = stand.headingDeg;
      }
      ac.phase = 'PARKED';
      ac.parkedTimerSec = 0;
      this.stats.arrivalsCompleted++;
      this.stats.score += 100;
      this.logRadio(
        'PILOT',
        ac.callsign,
        `BLOCK ON AT STAND ${ac.assignedStandRef ?? 'GATE'} (+100)`
      );
      this.emitImmediate();
      return;
    }

    if (ac.phase === 'PUSHBACK') {
      // Align nose with an adjacent taxiway edge after pushback
      const curId = ac.currentNodeId;
      for (const e of this.graph.adj[curId]) {
        if (e.kind === 'stand') continue;
        const nb = this.graph.nodes[e.from === curId ? e.to : e.from];
        ac.headingDeg = headingFromVector(nb.x - ac.x, nb.y - ac.y);
        break;
      }
      // Keep stand occupied until aircraft actually taxis away? Release now so arrivals can use it after dep departs!
      if (ac.assignedStandId) {
        this.occupiedStandIds.delete(ac.assignedStandId);
        ac.assignedStandId = undefined;
      }
      ac.phase = 'WAIT_TAXI_OUT';
      this.logRadio('PILOT', ac.callsign, 'PUSHBACK COMPLETE, REQ TAXI');
      this.emitImmediate();
      return;
    }

    if (ac.phase === 'TAXI_OUT') {
      ac.phase = 'HOLD_SHORT_DEP';
      this.logRadio('PILOT', ac.callsign, `HOLDING SHORT RWY ${ac.assignedRunway}, READY FOR DEP`);
      this.emitImmediate();
      return;
    }

    if (ac.phase === 'LINEUP_TAKEOFF') {
      this.completeTakeoff(ac);
    }
  }

  private evaluateSafety(): void {
    const newPairs: Array<[string, string, 'caution' | 'conflict']> = [];
    const newActiveRwys = new Set<string>();

    for (const ac of this.aircraft) {
      ac.conflictLevel = 'none';
      ac.incursionActive = false;
    }

    // Track runways with active landing/takeoff roll
    const rollingByRwy = new Map<string, Set<string>>();
    for (const ac of this.aircraft) {
      if (ac.phase !== 'LANDING_ROLL' && ac.phase !== 'LINEUP_TAKEOFF') continue;
      const end = this.graph.runwayEnds.get(ac.assignedRunway);
      if (!end) continue;
      const p = projectPointToRunway(this.graph, end.runwayRef, ac.x, ac.y);
      if (p.absPerpM < 35) {
        newActiveRwys.add(end.runwayRef);
        let set = rollingByRwy.get(end.runwayRef);
        if (!set) {
          set = new Set();
          rollingByRwy.set(end.runwayRef, set);
        }
        set.add(ac.id);
      }
    }

    // Pairwise separation check (<90m caution, <45m conflict)
    const activeConflictKeys = new Set<string>();
    for (let i = 0; i < this.aircraft.length; i++) {
      const a = this.aircraft[i];
      if (a.phase === 'AIRBORNE') continue;
      for (let j = i + 1; j < this.aircraft.length; j++) {
        const b = this.aircraft[j];
        if (b.phase === 'AIRBORNE') continue;

        const aStationaryStand = a.phase === 'PARKED' || a.phase === 'REQ_PUSHBACK';
        const bStationaryStand = b.phase === 'PARKED' || b.phase === 'REQ_PUSHBACK';
        if (aStationaryStand && bStationaryStand) continue;

        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const key = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;

        if (dist < 45) {
          a.conflictLevel = 'conflict';
          b.conflictLevel = 'conflict';
          newPairs.push([a.id, b.id, 'conflict']);
          activeConflictKeys.add(key);

          if (!this.conflictEpisodes.has(key)) {
            this.conflictEpisodes.add(key);
            this.stats.conflicts++;
            this.stats.score -= 25;
            this.logRadio(
              'ALERT',
              undefined,
              `GROUND CONFLICT: ${a.callsign} & ${b.callsign} (${Math.round(dist)}m) (-25)`
            );
            this.emitImmediate();
          }
        } else if (dist < 90) {
          if (a.conflictLevel !== 'conflict') a.conflictLevel = 'caution';
          if (b.conflictLevel !== 'conflict') b.conflictLevel = 'caution';
          newPairs.push([a.id, b.id, 'caution']);
          if (this.conflictEpisodes.has(key) && dist <= 100) {
            activeConflictKeys.add(key);
          }
        }
      }
    }

    // Clear resolved conflict episodes once separated > 100m
    for (const key of Array.from(this.conflictEpisodes)) {
      if (!activeConflictKeys.has(key)) {
        this.conflictEpisodes.delete(key);
      }
    }

    // Runway Incursion detection (also catches mixed-mode double-occupancy on same runway)
    const activeIncKeys = new Set<string>();
    for (const [rwyRef, rollers] of rollingByRwy.entries()) {
      for (const ac of this.aircraft) {
        if (ac.phase === 'AIRBORNE' || ac.phase === 'PARKED' || ac.phase === 'REQ_PUSHBACK') {
          continue;
        }
        // Skip only if this aircraft is the sole roller on this runway
        if (rollers.size === 1 && rollers.has(ac.id)) continue;
        const p = projectPointToRunway(this.graph, rwyRef, ac.x, ac.y);
        if (p.alongFrac >= -0.02 && p.alongFrac <= 1.02 && p.absPerpM < 40) {
          ac.incursionActive = true;
          const key = `${ac.id}:${rwyRef}`;
          activeIncKeys.add(key);
          if (!this.incursionEpisodes.has(key)) {
            this.incursionEpisodes.add(key);
            this.stats.incursions++;
            this.stats.score -= 50;
            const label = this.activeRunwayDesignator(rwyRef);
            this.logRadio(
              'ALERT',
              ac.callsign,
              `RUNWAY INCURSION ON RWY ${label}! (-50)`
            );
            this.emitImmediate();
          }
        }
      }
    }

    for (const key of Array.from(this.incursionEpisodes)) {
      if (!activeIncKeys.has(key)) {
        this.incursionEpisodes.delete(key);
      }
    }

    this.conflictPairs = newPairs;
    this.activeRunwayRefs = newActiveRwys;
  }
}
