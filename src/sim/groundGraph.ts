import {
  getActiveFlowRunways,
  isStandInConfigSector,
  type AirportConfig,
  type StandAreaFilter,
} from '../config/airports';
import type { AirportData, Point2D, WorldBounds } from '../types/airport';
import {
  type ControlSector,
  type GraphEdge,
  type GraphNode,
  type GroundGraph,
  type RunwayEndInfo,
  type RunwayLineInfo,
  type StandInfo,
} from '../types/ground';

function canonicalRunwayKey(ref: string): string {
  const parts = ref
    .split(/[/\-–—\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .sort();
  return parts.join('/');
}

const SNAP_M = 3.5;
const SEG_CELL_M = 100;
const NODE_CELL_M = 4;
const HOLD_SHORT_TARGET_M = 60;
const HOLD_SHORT_STRADDLE_M = 52;
const HOLD_SHORT_MAX_M = 75;
const STAND_SNAP_MAX_M = 80;
const STAND_RUNWAY_CLEAR_M = 65;

function matchesStandFilter(x: number, y: number, filter?: StandAreaFilter): boolean {
  if (!filter) return true;
  if (filter.minX !== undefined && x < filter.minX) return false;
  if (filter.maxX !== undefined && x > filter.maxX) return false;
  if (filter.minY !== undefined && y < filter.minY) return false;
  if (filter.maxY !== undefined && y > filter.maxY) return false;
  return true;
}

function resolveTerminalCenter(airport: AirportData, config?: AirportConfig): Point2D {
  if (config?.terminalFocus) return config.terminalFocus;
  const terms = airport.terminals.filter((t) =>
    matchesStandFilter(t.centroid[0], t.centroid[1], config?.standFilter)
  );
  if (terms.length > 0) {
    const sx = terms.reduce((s, t) => s + t.centroid[0], 0);
    const sy = terms.reduce((s, t) => s + t.centroid[1], 0);
    return [sx / terms.length, sy / terms.length];
  }
  const parks = airport.parkings.filter((p) =>
    matchesStandFilter(p.x, p.y, config?.standFilter)
  );
  if (parks.length > 0) {
    const sx = parks.reduce((s, p) => s + p.x, 0);
    const sy = parks.reduce((s, p) => s + p.y, 0);
    return [sx / parks.length, sy / parks.length];
  }
  return [0, 0];
}

type RawEdgeKind = 'taxiway' | 'taxilane' | 'runway';

interface RawSegment {
  a: Point2D;
  b: Point2D;
  kind: RawEdgeKind;
  ref?: string;
  runwayRef?: string;
  polyId: string;
}

interface RawNode {
  x: number;
  y: number;
  kind: 'taxiway' | 'taxilane' | 'runway';
  runwayRef?: string;
}

interface RawEdge {
  from: number;
  to: number;
  kind: RawEdgeKind;
  ref?: string;
  runwayRef?: string;
}

export interface PathOptions {
  avoidRunwayRefs?: Set<string>;
  forbidIntermediateStands?: boolean;
  /** Heading in degrees (0 = North, 90 = East) for constraining the first turn out of startNodeId */
  initialHeadingDeg?: number;
  /** Allow sharp initial turns (default true; set false for arriving aircraft continuing forward) */
  allowSharpFirstTurn?: boolean;
  /** Maximum permitted turn angle in degrees during strict routing pass (default 115) */
  maxTurnDeg?: number;
}

export function headingFromVector(dx: number, dy: number): number {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
  if (Math.hypot(dx, dy) < 1e-9) return 0;
  const h = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
  return Number.isFinite(h) ? h : 0;
}

/**
 * Angle between vectors (ax, ay) and (bx, by) in degrees [0, 180].
 * Returns 0 if either vector has negligible length.
 */
export function turnAngleDeg(ax: number, ay: number, bx: number, by: number): number {
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-6 || lb < 1e-6) return 0;
  const dot = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
  return (Math.acos(dot) * 180) / Math.PI;
}

export function projectPointToRunway(
  graph: GroundGraph,
  runwayRef: string,
  x: number,
  y: number
): { alongM: number; alongFrac: number; signedPerpM: number; absPerpM: number } {
  const line = graph.runwayLines.get(runwayRef);
  if (!line) {
    return { alongM: 0, alongFrac: 0, signedPerpM: Infinity, absPerpM: Infinity };
  }
  const rx = x - line.p0[0];
  const ry = y - line.p0[1];
  const alongM = rx * line.ux + ry * line.uy;
  const signedPerpM = rx * line.nx + ry * line.ny;
  return {
    alongM,
    alongFrac: line.lengthM > 0 ? alongM / line.lengthM : 0,
    signedPerpM,
    absPerpM: Math.abs(signedPerpM),
  };
}

function segmentIntersection(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D
): { t: number; u: number } | null {
  const dx1 = a2[0] - a1[0];
  const dy1 = a2[1] - a1[1];
  const dx2 = b2[0] - b1[0];
  const dy2 = b2[1] - b1[1];
  const denom = dx1 * dy2 - dy1 * dx2;
  if (Math.abs(denom) < 1e-9) return null;
  const bx = b1[0] - a1[0];
  const by = b1[1] - a1[1];
  const t = (bx * dy2 - by * dx2) / denom;
  const u = (bx * dy1 - by * dx1) / denom;
  if (t > 0.001 && t < 0.999 && u > 0.001 && u < 0.999) {
    return { t, u };
  }
  return null;
}

function edgeKindPriority(kind: RawEdgeKind): number {
  if (kind === 'runway') return 3;
  if (kind === 'taxiway') return 2;
  return 1;
}

class MinHeap {
  private ids: number[] = [];
  private fs: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, f: number): void {
    this.ids.push(id);
    this.fs.push(f);
    let idx = this.ids.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.fs[parent] <= this.fs[idx]) break;
      this.swap(idx, parent);
      idx = parent;
    }
  }

  pop(): number {
    const top = this.ids[0];
    const lastId = this.ids.pop()!;
    const lastF = this.fs.pop()!;
    if (this.ids.length > 0) {
      this.ids[0] = lastId;
      this.fs[0] = lastF;
      let idx = 0;
      const len = this.ids.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && this.fs[left] < this.fs[smallest]) smallest = left;
        if (right < len && this.fs[right] < this.fs[smallest]) smallest = right;
        if (smallest === idx) break;
        this.swap(idx, smallest);
        idx = smallest;
      }
    }
    return top;
  }

  private swap(i: number, j: number): void {
    const ti = this.ids[i];
    this.ids[i] = this.ids[j];
    this.ids[j] = ti;
    const tf = this.fs[i];
    this.fs[i] = this.fs[j];
    this.fs[j] = tf;
  }
}

export function buildGroundGraph(airport: AirportData, config?: AirportConfig): GroundGraph {
  // 1. Collect raw segments from runways, taxiways, and taxilanes
  // Normalize split collinear OSM runway ways (e.g. RJTT 16R/34L) to one canonical ref
  const runwayRefByKey = new Map<string, string>();
  const normalizedRunways = airport.runways.map((r) => {
    const key = canonicalRunwayKey(r.ref);
    let canonRef = runwayRefByKey.get(key);
    if (!canonRef) {
      canonRef = r.ref;
      runwayRefByKey.set(key, canonRef);
    }
    return { ...r, canonRef };
  });

  const segs: RawSegment[] = [];
  for (const r of normalizedRunways) {
    for (let i = 0; i < r.points.length - 1; i++) {
      segs.push({
        a: r.points[i],
        b: r.points[i + 1],
        kind: 'runway',
        ref: r.canonRef,
        runwayRef: r.canonRef,
        polyId: `rwy:${r.canonRef}`,
      });
    }
  }
  for (const t of airport.taxiways) {
    for (let i = 0; i < t.points.length - 1; i++) {
      segs.push({
        a: t.points[i],
        b: t.points[i + 1],
        kind: t.kind,
        ref: t.ref,
        polyId: `twy:${t.id}`,
      });
    }
  }

  // 2. Spatial hash for X-intersections and T-junction splits
  const splits: number[][] = segs.map(() => [0, 1]);
  const sGrid = new Map<string, number[]>();
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const minX = Math.floor(Math.min(s.a[0], s.b[0]) / SEG_CELL_M);
    const maxX = Math.floor(Math.max(s.a[0], s.b[0]) / SEG_CELL_M);
    const minY = Math.floor(Math.min(s.a[1], s.b[1]) / SEG_CELL_M);
    const maxY = Math.floor(Math.max(s.a[1], s.b[1]) / SEG_CELL_M);
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) {
        const key = `${cx}:${cy}`;
        let bucket = sGrid.get(key);
        if (!bucket) {
          bucket = [];
          sGrid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }

  // X-intersections (skip same polyline to avoid self-splitting noise)
  const checkedPairs = new Set<string>();
  for (const bucket of sGrid.values()) {
    for (let bi = 0; bi < bucket.length; bi++) {
      const i = bucket[bi];
      const si = segs[i];
      for (let bj = bi + 1; bj < bucket.length; bj++) {
        const j = bucket[bj];
        const sj = segs[j];
        if (si.polyId === sj.polyId) continue;
        const pairKey = i < j ? `${i}:${j}` : `${j}:${i}`;
        if (checkedPairs.has(pairKey)) continue;
        checkedPairs.add(pairKey);

        const hit = segmentIntersection(si.a, si.b, sj.a, sj.b);
        if (hit) {
          splits[i].push(hit.t);
          splits[j].push(hit.u);
        }
      }
    }
  }

  // T-junctions: endpoint of one segment within SNAP_M of interior of another polyline's segment
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    for (let ep = 0; ep < 2; ep++) {
      const p = ep === 0 ? s.a : s.b;
      const cx = Math.floor(p[0] / SEG_CELL_M);
      const cy = Math.floor(p[1] / SEG_CELL_M);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = sGrid.get(`${cx + dx}:${cy + dy}`);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (i === j) continue;
            const o = segs[j];
            if (o.polyId === s.polyId) continue;
            const ox = o.b[0] - o.a[0];
            const oy = o.b[1] - o.a[1];
            const len2 = ox * ox + oy * oy;
            if (len2 < 1e-6) continue;
            const u = ((p[0] - o.a[0]) * ox + (p[1] - o.a[1]) * oy) / len2;
            if (u > 0.01 && u < 0.99) {
              const px = o.a[0] + u * ox;
              const py = o.a[1] + u * oy;
              if (Math.hypot(p[0] - px, p[1] - py) <= SNAP_M) {
                splits[j].push(u);
              }
            }
          }
        }
      }
    }
  }

  // 3. Build snapped nodes and deduplicated edges
  const rawNodes: RawNode[] = [];
  const nGrid = new Map<string, number[]>();

  const getOrCreateNode = (
    x: number,
    y: number,
    kind: RawEdgeKind,
    runwayRef?: string
  ): number => {
    const cx = Math.floor(x / NODE_CELL_M);
    const cy = Math.floor(y / NODE_CELL_M);
    let bestId = -1;
    let bestDist = SNAP_M;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = nGrid.get(`${cx + dx}:${cy + dy}`);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const id = bucket[k];
          const n = rawNodes[id];
          const d = Math.hypot(n.x - x, n.y - y);
          if (d <= bestDist) {
            bestDist = d;
            bestId = id;
          }
        }
      }
    }
    if (bestId !== -1) {
      const existing = rawNodes[bestId];
      if (edgeKindPriority(kind) > edgeKindPriority(existing.kind)) {
        existing.kind = kind;
      }
      if (kind === 'runway' && runwayRef && !existing.runwayRef) {
        existing.runwayRef = runwayRef;
      }
      return bestId;
    }
    const id = rawNodes.length;
    rawNodes.push({ x, y, kind, runwayRef: kind === 'runway' ? runwayRef : undefined });
    const key = `${cx}:${cy}`;
    let bucket = nGrid.get(key);
    if (!bucket) {
      bucket = [];
      nGrid.set(key, bucket);
    }
    bucket.push(id);
    return id;
  };

  const edgeMap = new Map<string, RawEdge>();
  const rawAdj: number[][] = [];
  const ensureAdj = (id: number) => {
    while (rawAdj.length <= id) rawAdj.push([]);
  };

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const ts = splits[i].sort((a, b) => a - b);
    const dedup: number[] = [ts[0]];
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - dedup[dedup.length - 1] > 1e-4) dedup.push(ts[k]);
    }
    for (let k = 0; k < dedup.length - 1; k++) {
      const t0 = dedup[k];
      const t1 = dedup[k + 1];
      const x0 = s.a[0] + t0 * (s.b[0] - s.a[0]);
      const y0 = s.a[1] + t0 * (s.b[1] - s.a[1]);
      const x1 = s.a[0] + t1 * (s.b[0] - s.a[0]);
      const y1 = s.a[1] + t1 * (s.b[1] - s.a[1]);
      const u = getOrCreateNode(x0, y0, s.kind, s.runwayRef);
      const v = getOrCreateNode(x1, y1, s.kind, s.runwayRef);
      if (u === v) continue;
      ensureAdj(u);
      ensureAdj(v);
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      const existing = edgeMap.get(key);
      if (existing) {
        if (edgeKindPriority(s.kind) > edgeKindPriority(existing.kind)) {
          existing.kind = s.kind;
          existing.runwayRef = s.runwayRef;
          existing.ref = s.ref || existing.ref;
        } else if (!existing.ref && s.ref) {
          existing.ref = s.ref;
        }
      } else {
        edgeMap.set(key, {
          from: u,
          to: v,
          kind: s.kind,
          ref: s.ref,
          runwayRef: s.runwayRef,
        });
        rawAdj[u].push(v);
        rawAdj[v].push(u);
      }
    }
  }

  // 4. Filter to Largest Connected Component (LCC)
  const visited = new Int32Array(rawNodes.length).fill(-1);
  let bestCompId = 0;
  let bestCompSize = 0;
  let compId = 0;
  for (let i = 0; i < rawNodes.length; i++) {
    if (visited[i] !== -1) continue;
    const queue = [i];
    visited[i] = compId;
    let size = 0;
    while (queue.length > 0) {
      const cur = queue.pop()!;
      size++;
      const nbs = rawAdj[cur];
      if (!nbs) continue;
      for (let k = 0; k < nbs.length; k++) {
        const nb = nbs[k];
        if (visited[nb] === -1) {
          visited[nb] = compId;
          queue.push(nb);
        }
      }
    }
    if (size > bestCompSize) {
      bestCompSize = size;
      bestCompId = compId;
    }
    compId++;
  }

  const remap = new Int32Array(rawNodes.length).fill(-1);
  const nodes: GraphNode[] = [];
  for (let i = 0; i < rawNodes.length; i++) {
    if (visited[i] !== bestCompId) continue;
    const rn = rawNodes[i];
    const nid = nodes.length;
    remap[i] = nid;
    nodes.push({
      id: nid,
      x: rn.x,
      y: rn.y,
      kind: rn.kind,
      runwayRef: rn.runwayRef,
    });
  }

  const edges: GraphEdge[] = [];
  const adj: GraphEdge[][] = nodes.map(() => []);
  const addEdge = (
    from: number,
    to: number,
    kind: GraphEdge['kind'],
    ref?: string,
    runwayRef?: string
  ): GraphEdge => {
    const length = Math.hypot(nodes[to].x - nodes[from].x, nodes[to].y - nodes[from].y);
    const edge: GraphEdge = { id: edges.length, from, to, length, kind, ref, runwayRef };
    edges.push(edge);
    adj[from].push(edge);
    adj[to].push(edge);
    return edge;
  };

  for (const re of edgeMap.values()) {
    const u = remap[re.from];
    const v = remap[re.to];
    if (u === -1 || v === -1) continue;
    addEdge(u, v, re.kind, re.ref, re.runwayRef);
  }

  // 5. Runway centerline geometry (merge split collinear ways with same canonical ref,
  //    normal oriented toward airport terminal center)
  const [termX, termY] = resolveTerminalCenter(airport, config);
  const runwayLines = new Map<string, RunwayLineInfo>();
  const mergedRunwayMeta = new Map<
    string,
    { ref: string; p0: Point2D; p1: Point2D; startLabel?: string; endLabel?: string }
  >();

  const runwayGroups = new Map<string, typeof normalizedRunways>();
  for (const r of normalizedRunways) {
    if (r.points.length < 2) continue;
    const list = runwayGroups.get(r.canonRef);
    if (list) list.push(r);
    else runwayGroups.set(r.canonRef, [r]);
  }

  for (const [canonRef, group] of runwayGroups.entries()) {
    const primary = [...group].sort((a, b) => b.lengthM - a.lengthM)[0];
    const base0 = primary.points[0];
    const base1 = primary.points[primary.points.length - 1];
    const bdx = base1[0] - base0[0];
    const bdy = base1[1] - base0[1];
    const blen = Math.hypot(bdx, bdy);
    if (blen < 10) continue;
    const bux = bdx / blen;
    const buy = bdy / blen;

    // Pick extreme projected endpoints across all split segments of this runway
    let minProj = Infinity;
    let maxProj = -Infinity;
    let pMin: Point2D = base0;
    let pMax: Point2D = base1;
    for (const seg of group) {
      for (const pt of [seg.points[0], seg.points[seg.points.length - 1]]) {
        const projVal = (pt[0] - base0[0]) * bux + (pt[1] - base0[1]) * buy;
        if (projVal < minProj) {
          minProj = projVal;
          pMin = pt;
        }
        if (projVal > maxProj) {
          maxProj = projVal;
          pMax = pt;
        }
      }
    }

    const dx = pMax[0] - pMin[0];
    const dy = pMax[1] - pMin[1];
    const lengthM = Math.hypot(dx, dy);
    if (lengthM < 10) continue;
    const ux = dx / lengthM;
    const uy = dy / lengthM;
    let nx = -uy;
    let ny = ux;
    const midX = (pMin[0] + pMax[0]) * 0.5;
    const midY = (pMin[1] + pMax[1]) * 0.5;
    if ((termX - midX) * nx + (termY - midY) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    runwayLines.set(canonRef, { ref: canonRef, p0: pMin, p1: pMax, lengthM, ux, uy, nx, ny });
    mergedRunwayMeta.set(canonRef, {
      ref: canonRef,
      p0: pMin,
      p1: pMax,
      startLabel: primary.startLabel,
      endLabel: primary.endLabel,
    });
  }

  // Helper to project onto runwayLines while graph is under construction
  const proj = (ref: string, x: number, y: number) => {
    const line = runwayLines.get(ref)!;
    const rx = x - line.p0[0];
    const ry = y - line.p0[1];
    const alongM = rx * line.ux + ry * line.uy;
    const signedPerpM = rx * line.nx + ry * line.ny;
    return { alongFrac: alongM / line.lengthM, signedPerpM, absPerpM: Math.abs(signedPerpM) };
  };

  // Helper: bounded BFS checking if a non-runway node actually connects to runway `ref`
  // (curved OSM turnouts often use 6-14 short vertices between 0m and 60m, so allow generous hop depth)
  const connectsToRunway = (startNodeId: number, ref: string): boolean => {
    const seen = new Set<number>([startNodeId]);
    const queue: Array<{ id: number; depth: number; dist: number }> = [
      { id: startNodeId, depth: 0, dist: 0 },
    ];
    while (queue.length > 0) {
      const { id, depth, dist } = queue.shift()!;
      const n = nodes[id];
      if (n.kind === 'runway' && n.runwayRef === ref) return true;
      if (depth >= 18 || dist > 160) continue;
      for (const e of adj[id]) {
        const nbId = e.from === id ? e.to : e.from;
        if (seen.has(nbId)) continue;
        const nb = nodes[nbId];
        if (nb.kind === 'runway' && nb.runwayRef === ref) return true;
        if (nb.kind === 'runway') continue;
        if (proj(ref, nb.x, nb.y).absPerpM < 62) {
          seen.add(nbId);
          queue.push({ id: nbId, depth: depth + 1, dist: dist + e.length });
        }
      }
    }
    return false;
  };

  // 6. Hold Short splitting & tagging at ~60m outside each runway centerline
  const holdShortSet = new Set<number>();
  const edgesToRemove = new Set<number>();
  interface SplitJob {
    edge: GraphEdge;
    innerId: number;
    outerId: number;
    t: number;
    x: number;
    y: number;
    runwayRef: string;
  }
  const splitJobs: SplitJob[] = [];

  for (const ref of mergedRunwayMeta.keys()) {
    if (!runwayLines.has(ref)) continue;

    // Check snapshot of current edges length
    for (let ei = 0; ei < edges.length; ei++) {
      const e = edges[ei];
      if (edgesToRemove.has(e.id) || e.kind === 'runway' || e.kind === 'stand') continue;
      const nu = nodes[e.from];
      const nv = nodes[e.to];
      const pu = proj(ref, nu.x, nu.y);
      const pv = proj(ref, nv.x, nv.y);

      if (
        (pu.alongFrac < -0.03 && pv.alongFrac < -0.03) ||
        (pu.alongFrac > 1.03 && pv.alongFrac > 1.03)
      ) {
        continue;
      }

      const uCloser = pu.absPerpM <= pv.absPerpM;
      const innerP = uCloser ? pu : pv;
      const outerP = uCloser ? pv : pu;
      const innerId = uCloser ? nu.id : nv.id;
      const outerId = uCloser ? nv.id : nu.id;

      if (innerP.absPerpM >= HOLD_SHORT_STRADDLE_M || outerP.absPerpM < HOLD_SHORT_STRADDLE_M) {
        continue;
      }
      if (innerP.alongFrac < -0.03 || innerP.alongFrac > 1.03) continue;

      // Verify this branch actually feeds into the runway centerline (not an unrelated parallel lane)
      if (!connectsToRunway(innerId, ref)) continue;

      if (outerP.absPerpM >= HOLD_SHORT_STRADDLE_M && outerP.absPerpM <= HOLD_SHORT_MAX_M) {
        if (!nodes[outerId].holdShortRunway) {
          nodes[outerId].holdShortRunway = ref;
          holdShortSet.add(outerId);
        }
      } else {
        const denom = outerP.absPerpM - innerP.absPerpM;
        const t =
          denom > 1e-4
            ? Math.max(0.08, Math.min(0.92, (HOLD_SHORT_TARGET_M - innerP.absPerpM) / denom))
            : 0.5;
        const ni = nodes[innerId];
        const no = nodes[outerId];
        edgesToRemove.add(e.id);
        splitJobs.push({
          edge: e,
          innerId,
          outerId,
          t,
          x: ni.x + (no.x - ni.x) * t,
          y: ni.y + (no.y - ni.y) * t,
          runwayRef: ref,
        });
      }
    }
  }

  // Apply Hold Short edge splits cleanly
  if (edgesToRemove.size > 0) {
    for (let i = 0; i < adj.length; i++) {
      adj[i] = adj[i].filter((e) => !edgesToRemove.has(e.id));
    }
    for (const job of splitJobs) {
      const hsId = nodes.length;
      nodes.push({
        id: hsId,
        x: job.x,
        y: job.y,
        kind: job.edge.kind === 'taxilane' ? 'taxilane' : 'taxiway',
        holdShortRunway: job.runwayRef,
      });
      adj.push([]);
      holdShortSet.add(hsId);
      addEdge(job.innerId, hsId, job.edge.kind, job.edge.ref, job.edge.runwayRef);
      addEdge(hsId, job.outerId, job.edge.kind, job.edge.ref, job.edge.runwayRef);
    }
  }

  // Deduplicate chained/adjacent Hold-Short nodes sharing the same runway & side
  // within 2 hops and 40m so a single crossing approach never triggers two Hold Shorts.
  const hsCandidates = Array.from(holdShortSet);
  const toClearHs = new Set<number>();
  for (const startId of hsCandidates) {
    if (toClearHs.has(startId)) continue;
    const startNode = nodes[startId];
    const rRef = startNode.holdShortRunway;
    if (!rRef || !runwayLines.has(rRef)) continue;
    const startSign = Math.sign(proj(rRef, startNode.x, startNode.y).signedPerpM);

    // BFS up to 2 hops along non-runway/non-stand edges to find cluster members
    const cluster = new Set<number>([startId]);
    const queue: Array<{ id: number; depth: number }> = [{ id: startId, depth: 0 }];
    while (queue.length > 0) {
      const { id, depth } = queue.shift()!;
      if (depth >= 2) continue;
      for (const e of adj[id]) {
        if (e.kind === 'runway' || e.kind === 'stand') continue;
        const nbId = e.from === id ? e.to : e.from;
        if (cluster.has(nbId)) continue;
        const nb = nodes[nbId];
        if (nb.kind === 'runway' || nb.kind === 'stand') continue;
        if (Math.hypot(nb.x - startNode.x, nb.y - startNode.y) > 40) continue;
        if (
          nb.holdShortRunway === rRef &&
          !toClearHs.has(nbId) &&
          Math.sign(proj(rRef, nb.x, nb.y).signedPerpM) === startSign
        ) {
          cluster.add(nbId);
        }
        queue.push({ id: nbId, depth: depth + 1 });
      }
    }

    if (cluster.size <= 1) continue;
    // Keep the single best node: prefer absPerpM >= 50 (outermost if tied), closest to 60m
    let bestId = startId;
    const scoreNode = (nid: number): [number, number] => {
      const perp = proj(rRef, nodes[nid].x, nodes[nid].y).absPerpM;
      const tier = perp >= 50 ? 0 : 1;
      return [tier, tier === 0 ? Math.abs(perp - HOLD_SHORT_TARGET_M) - perp * 0.001 : Math.abs(perp - HOLD_SHORT_TARGET_M)];
    };
    let bestScore = scoreNode(bestId);
    for (const cid of cluster) {
      const sc = scoreNode(cid);
      if (sc[0] < bestScore[0] || (sc[0] === bestScore[0] && sc[1] < bestScore[1])) {
        bestId = cid;
        bestScore = sc;
      }
    }
    for (const cid of cluster) {
      if (cid !== bestId) {
        nodes[cid].holdShortRunway = undefined;
        holdShortSet.delete(cid);
        toClearHs.add(cid);
      }
    }
  }

  const holdShortNodeIds = Array.from(holdShortSet);

  // 7. Build RunwayEndInfo for both ends of each merged runway
  const runwayEnds = new Map<string, RunwayEndInfo>();
  for (const r of mergedRunwayMeta.values()) {
    const line = runwayLines.get(r.ref);
    if (!line) continue;

    const rwyNodes: Array<{ id: number; alongFrac: number }> = [];
    for (const n of nodes) {
      if (n.kind === 'runway' && n.runwayRef === r.ref) {
        const p = proj(r.ref, n.x, n.y);
        rwyNodes.push({ id: n.id, alongFrac: p.alongFrac });
      }
    }
    rwyNodes.sort((a, b) => a.alongFrac - b.alongFrac);
    const orderedAsc = rwyNodes.map((item) => item.id);
    const orderedDesc = [...orderedAsc].reverse();

    const makeEnd = (designator: string | undefined, fromStart: boolean) => {
      if (!designator) return;
      const threshold = fromStart ? line.p0 : line.p1;
      const farEnd = fromStart ? line.p1 : line.p0;
      const headingDeg = headingFromVector(farEnd[0] - threshold[0], farEnd[1] - threshold[1]);

      const allEndCandidates = holdShortNodeIds
        .filter((id) => nodes[id].holdShortRunway === r.ref)
        .map((id) => {
          const p = proj(r.ref, nodes[id].x, nodes[id].y);
          const alongM = p.alongFrac * line.lengthM;
          const alongFromThreshM = fromStart ? alongM : line.lengthM - alongM;
          return { id, alongFromThreshM, signedPerpM: p.signedPerpM };
        });

      const pickOutermostGroup = (
        pool: Array<{ id: number; alongFromThreshM: number; signedPerpM: number }>,
        slackM: number
      ) => {
        if (pool.length === 0) return [];
        const minAlong = Math.min(...pool.map((h) => Math.max(0, h.alongFromThreshM)));
        return pool.filter((h) => Math.max(0, h.alongFromThreshM) <= minAlong + slackM);
      };

      // Primary: outermost full-length threshold entry on BOTH sides (0..250m from threshold end, -120m behind allowed)
      const nearThresh = allEndCandidates.filter(
        (h) => h.alongFromThreshM >= -120 && h.alongFromThreshM <= 250
      );
      const posSide = pickOutermostGroup(
        nearThresh.filter((h) => h.signedPerpM > 0),
        60
      );
      const negSide = pickOutermostGroup(
        nearThresh.filter((h) => h.signedPerpM < 0),
        60
      );

      let selectedDepHolds = [...posSide, ...negSide];
      if (selectedDepHolds.length === 0) {
        // Fallback for non-standard runway geometry: closest hold short(s) within first 25%
        const quarter = allEndCandidates.filter(
          (h) => h.alongFromThreshM >= -120 && h.alongFromThreshM <= line.lengthM * 0.25
        );
        const qPos = pickOutermostGroup(
          quarter.filter((h) => h.signedPerpM > 0),
          80
        );
        const qNeg = pickOutermostGroup(
          quarter.filter((h) => h.signedPerpM < 0),
          80
        );
        selectedDepHolds = [...qPos, ...qNeg];
      }

      // Compute entry alignment score from hold short toward this runway relative to takeoff direction
      const tvx = farEnd[0] - threshold[0];
      const tvy = farEnd[1] - threshold[1];
      const computeEntryDeg = (holdId: number): number => {
        const seen = new Set<number>([holdId]);
        const queue: Array<{ id: number; prev: number; depth: number }> = [
          { id: holdId, prev: -1, depth: 0 },
        ];
        let bestDeg = 180;
        while (queue.length > 0) {
          const { id, prev, depth } = queue.shift()!;
          const curNode = nodes[id];
          for (const e of adj[id]) {
            const nbId = e.from === id ? e.to : e.from;
            if (nbId === prev) continue;
            const nb = nodes[nbId];
            if (nb.kind === 'runway' && nb.runwayRef === r.ref) {
              const deg = turnAngleDeg(nb.x - curNode.x, nb.y - curNode.y, tvx, tvy);
              if (deg < bestDeg) bestDeg = deg;
              continue;
            }
            if (depth >= 5 || seen.has(nbId) || nb.kind === 'runway' || nb.kind === 'stand') {
              continue;
            }
            seen.add(nbId);
            queue.push({ id: nbId, prev: id, depth: depth + 1 });
          }
        }
        return bestDeg;
      };

      const depHolds = selectedDepHolds
        .map((h) => ({ ...h, entryDeg: computeEntryDeg(h.id) }))
        .sort((a, b) => {
          const aTerm = a.signedPerpM > 0 ? 0 : 1;
          const bTerm = b.signedPerpM > 0 ? 0 : 1;
          if (aTerm !== bTerm) return aTerm - bTerm;
          const aOk = a.entryDeg <= 120 ? 0 : 1;
          const bOk = b.entryDeg <= 120 ? 0 : 1;
          if (aOk !== bOk) return aOk - bOk;
          return Math.abs(a.alongFromThreshM) - Math.abs(b.alongFromThreshM);
        })
        .map((h) => h.id);

      runwayEnds.set(designator, {
        runwayRef: r.ref,
        designator,
        fromStart,
        threshold,
        farEnd,
        headingDeg,
        lengthM: line.lengthM,
        orderedRunwayNodeIds: fromStart ? orderedAsc : orderedDesc,
        departureHoldNodeIds: depHolds,
      });
    };

    makeEnd(r.startLabel, true);
    makeEnd(r.endLabel, false);
  }

  // 8. Stand / Gate snapping to non-runway, non-hold-short LCC nodes
  // Only enforce clearance against active runways in config.flows (so inactive crosswind runways like RKPC 13/31 don't drop gates)
  const activeRunwayDesigs = new Set<string>();
  if (config) {
    for (const f of config.flows) {
      f.arrivalRunways.forEach((d) => activeRunwayDesigs.add(d));
      f.departureRunways.forEach((d) => activeRunwayDesigs.add(d));
    }
  }
  const clearanceRunwayRefs = new Set<string>();
  if (activeRunwayDesigs.size > 0) {
    for (const d of activeRunwayDesigs) {
      const end = runwayEnds.get(d);
      if (end) clearanceRunwayRefs.add(end.runwayRef);
    }
  }
  const checkedRunwayRefs =
    clearanceRunwayRefs.size > 0
      ? Array.from(clearanceRunwayRefs)
      : Array.from(runwayLines.keys());

  const candidateNodes: GraphNode[] = [];
  for (const n of nodes) {
    if (n.kind === 'runway' || n.kind === 'stand' || n.holdShortRunway) continue;
    let clear = true;
    for (const rRef of checkedRunwayRefs) {
      const p = proj(rRef, n.x, n.y);
      if (p.alongFrac >= -0.04 && p.alongFrac <= 1.04 && p.absPerpM < STAND_RUNWAY_CLEAR_M) {
        clear = false;
        break;
      }
    }
    if (clear) candidateNodes.push(n);
  }

  const stands: StandInfo[] = [];
  const standById = new Map<string, StandInfo>();
  const seenStandRefs = new Map<string, Point2D[]>();

  const isDuplicateStandRef = (ref: string, x: number, y: number, minDist: number): boolean => {
    const pts = seenStandRefs.get(ref);
    if (!pts) return false;
    for (const [px, py] of pts) {
      if (Math.hypot(x - px, y - py) < minDist) return true;
    }
    return false;
  };

  const sortedParkings = [
    ...airport.parkings.filter((p) => p.kind === 'parking_position' && p.ref),
    ...airport.parkings.filter((p) => p.kind === 'gate' && p.ref),
  ];

  const addedStandPositions: Point2D[] = [];
  const tryAddStand = (
    spot: AirportData['parkings'][number],
    ref: string,
    dedupDist: number
  ): boolean => {
    if (!matchesStandFilter(spot.x, spot.y, config?.standFilter)) return false;
    if (isDuplicateStandRef(ref, spot.x, spot.y, dedupDist)) return false;

    // Make sure stand itself is clear of active runways
    for (const rRef of checkedRunwayRefs) {
      const p = proj(rRef, spot.x, spot.y);
      if (p.alongFrac >= -0.04 && p.alongFrac <= 1.04 && p.absPerpM < STAND_RUNWAY_CLEAR_M) {
        return false;
      }
    }

    let bestNode: GraphNode | null = null;
    let bestDist = STAND_SNAP_MAX_M;
    for (let i = 0; i < candidateNodes.length; i++) {
      const cn = candidateNodes[i];
      const d = Math.hypot(cn.x - spot.x, cn.y - spot.y);
      if (d < bestDist) {
        bestDist = d;
        bestNode = cn;
      }
    }
    if (!bestNode) return false;

    const standNodeId = nodes.length;
    nodes.push({
      id: standNodeId,
      x: spot.x,
      y: spot.y,
      kind: 'stand',
      standId: spot.id,
    });
    adj.push([]);
    addEdge(standNodeId, bestNode.id, 'stand', ref);

    const headingDeg =
      spot.heading !== undefined
        ? spot.heading
        : headingFromVector(spot.x - bestNode.x, spot.y - bestNode.y);

    const info: StandInfo = {
      id: spot.id,
      ref,
      kind: spot.kind,
      x: spot.x,
      y: spot.y,
      headingDeg,
      standNodeId,
      taxiNodeId: bestNode.id,
    };
    stands.push(info);
    standById.set(info.id, info);
    addedStandPositions.push([spot.x, spot.y]);

    const pts = seenStandRefs.get(ref);
    if (pts) pts.push([spot.x, spot.y]);
    else seenStandRefs.set(ref, [[spot.x, spot.y]]);
    return true;
  };

  for (const spot of sortedParkings) {
    const ref = spot.ref!.trim();
    if (!ref) continue;
    const dedupDist = spot.kind === 'parking_position' ? 25 : 40;
    tryAddStand(spot, ref, dedupDist);
  }

  // Fallback for airports whose OSM parking_position nodes lack `ref` tags (e.g. RKPC, RKPK)
  if (stands.length < 25) {
    let autoIdx = 1;
    const unnamed = airport.parkings.filter((p) => p.kind === 'parking_position' && !p.ref);
    for (const spot of unnamed) {
      if (addedStandPositions.some(([px, py]) => Math.hypot(px - spot.x, py - spot.y) < 35)) {
        continue;
      }
      if (tryAddStand(spot, `S${autoIdx}`, 25)) {
        autoIdx++;
      }
    }
  }

  return {
    nodes,
    edges,
    adj,
    stands,
    standById,
    runwayEnds,
    runwayLines,
    holdShortNodeIds,
  };
}

/**
 * Turn-aware directed-edge A* shortest path on the ground routing graph.
 * Tracks incoming edge direction (dirId = edge.id * 2 + (forward ? 0 : 1)) to prevent
 * unrealistic acute switchbacks (> maxTurnDeg, default 115°) and prefer smooth Y-fillet curves.
 * Falls back automatically with heavy penalties if strict turn constraints find no path.
 */
export function findGroundPath(
  graph: GroundGraph,
  startNodeId: number,
  goalNodeId: number,
  options: PathOptions = {}
): number[] | null {
  if (startNodeId === goalNodeId) return [startNodeId];
  const {
    avoidRunwayRefs,
    forbidIntermediateStands = true,
    initialHeadingDeg,
    allowSharpFirstTurn = true,
    maxTurnDeg = 115,
  } = options;

  const n = graph.nodes.length;
  const eCount = graph.edges.length;
  if (startNodeId < 0 || startNodeId >= n || goalNodeId < 0 || goalNodeId >= n) return null;

  const goal = graph.nodes[goalNodeId];
  const numStates = eCount * 2;
  const sharpAngleThreshold = Math.max(61, maxTurnDeg);
  const softTurnSpan = sharpAngleThreshold - 60;

  const initRad =
    initialHeadingDeg !== undefined ? (initialHeadingDeg * Math.PI) / 180 : undefined;
  const initVx = initRad !== undefined ? Math.sin(initRad) : 0;
  const initVy = initRad !== undefined ? Math.cos(initRad) : 0;

  const edgeWeight = (e: GraphEdge): number => {
    let w = e.length;
    if (e.kind === 'taxilane') {
      w *= 1.35;
    } else if (e.kind === 'stand') {
      w *= 2.5;
    } else if (e.kind === 'runway') {
      w *= e.runwayRef && avoidRunwayRefs?.has(e.runwayRef) ? 250.0 : 20.0;
    }
    return w;
  };

  const runSearch = (strict: boolean): number[] | null => {
    const gScore = new Float64Array(numStates).fill(Infinity);
    const cameFrom = new Int32Array(numStates).fill(-1);
    const closed = new Uint8Array(numStates);
    const open = new MinHeap();

    // Seed outgoing directed edges from startNodeId
    const startEdges = graph.adj[startNodeId];
    for (let i = 0; i < startEdges.length; i++) {
      const e = startEdges[i];
      const forward = e.from === startNodeId;
      const next = forward ? e.to : e.from;
      const nextNode = graph.nodes[next];
      if (
        forbidIntermediateStands &&
        nextNode.kind === 'stand' &&
        next !== goalNodeId &&
        next !== startNodeId
      ) {
        continue;
      }

      let cost = edgeWeight(e);
      if (initRad !== undefined && !allowSharpFirstTurn) {
        const sNode = graph.nodes[startNodeId];
        const deg = turnAngleDeg(initVx, initVy, nextNode.x - sNode.x, nextNode.y - sNode.y);
        if (deg > maxTurnDeg) {
          if (strict) continue;
          cost += 800;
        } else if (deg > 60) {
          cost += ((deg - 60) / softTurnSpan) * 45;
        }
      }

      const dirId = e.id * 2 + (forward ? 0 : 1);
      if (cost < gScore[dirId]) {
        gScore[dirId] = cost;
        const h = Math.hypot(goal.x - nextNode.x, goal.y - nextNode.y);
        open.push(dirId, cost + h);
      }
    }

    while (open.size > 0) {
      const curDir = open.pop();
      if (closed[curDir]) continue;
      closed[curDir] = 1;

      const curEdge = graph.edges[curDir >> 1];
      const curForward = (curDir & 1) === 0;
      const prevNodeId = curForward ? curEdge.from : curEdge.to;
      const current = curForward ? curEdge.to : curEdge.from;

      if (current === goalNodeId) {
        const path: number[] = [goalNodeId];
        let st = curDir;
        while (st !== -1) {
          const ed = graph.edges[st >> 1];
          const fromNode = (st & 1) === 0 ? ed.from : ed.to;
          path.push(fromNode);
          st = cameFrom[st];
        }
        path.reverse();
        return path;
      }

      const curNode = graph.nodes[current];
      const curIsStand = curNode.kind === 'stand';
      const prevIsStand = graph.nodes[prevNodeId].kind === 'stand';

      // Walk back up to 2 hops if incoming edge is a micro-segment (< 6m) to reduce vertex noise
      let backNodeId = prevNodeId;
      let inDx = curNode.x - graph.nodes[backNodeId].x;
      let inDy = curNode.y - graph.nodes[backNodeId].y;
      if (Math.hypot(inDx, inDy) < 6) {
        let backState = cameFrom[curDir];
        let hops = 0;
        while (backState !== -1 && hops < 2) {
          const bed = graph.edges[backState >> 1];
          backNodeId = (backState & 1) === 0 ? bed.from : bed.to;
          inDx = curNode.x - graph.nodes[backNodeId].x;
          inDy = curNode.y - graph.nodes[backNodeId].y;
          if (Math.hypot(inDx, inDy) >= 6) break;
          backState = cameFrom[backState];
          hops++;
        }
      }

      const outEdges = graph.adj[current];
      const curG = gScore[curDir];
      for (let i = 0; i < outEdges.length; i++) {
        const e = outEdges[i];
        const forward = e.from === current;
        const next = forward ? e.to : e.from;
        const nextDir = e.id * 2 + (forward ? 0 : 1);
        if (closed[nextDir]) continue;

        const nextNode = graph.nodes[next];
        if (
          forbidIntermediateStands &&
          nextNode.kind === 'stand' &&
          next !== goalNodeId &&
          next !== startNodeId
        ) {
          continue;
        }

        let turnPenalty = 0;
        const exemptStandTurn = curIsStand || prevIsStand || nextNode.kind === 'stand';
        if (!exemptStandTurn) {
          const deg = turnAngleDeg(inDx, inDy, nextNode.x - curNode.x, nextNode.y - curNode.y);
          if (deg > maxTurnDeg) {
            if (strict) continue;
            turnPenalty = 800;
          } else if (deg > 60) {
            turnPenalty = ((deg - 60) / softTurnSpan) * 45;
          }
        }

        const tentativeG = curG + edgeWeight(e) + turnPenalty;
        if (tentativeG < gScore[nextDir]) {
          cameFrom[nextDir] = curDir;
          gScore[nextDir] = tentativeG;
          const h = Math.hypot(goal.x - nextNode.x, goal.y - nextNode.y);
          open.push(nextDir, tentativeG + h);
        }
      }
    }

    return null;
  };

  return runSearch(true) ?? runSearch(false);
}

/**
 * Compute world-space AABB focusing on the active control sector's runway pair and adjacent stands.
 */
export function computeSectorBounds(
  graph: GroundGraph,
  airportBounds: WorldBounds,
  sector: ControlSector,
  config?: AirportConfig
): WorldBounds {
  if (sector === 'FULL' || !config || !config.supportsSector) return airportBounds;

  const targetDesigSet = new Set<string>();
  for (const f of config.flows) {
    const rwys = getActiveFlowRunways(config, f.id, sector);
    rwys.arrivalRunways.forEach((d) => targetDesigSet.add(d));
    rwys.departureRunways.forEach((d) => targetDesigSet.add(d));
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const desig of targetDesigSet) {
    const end = graph.runwayEnds.get(desig);
    if (!end) continue;
    include(end.threshold[0], end.threshold[1]);
    include(end.farEnd[0], end.farEnd[1]);
  }

  for (const s of graph.stands) {
    if (isStandInConfigSector(s, sector, config)) {
      include(s.x, s.y);
    }
  }

  if (!Number.isFinite(minX)) return airportBounds;
  const pad = 260;
  return {
    minX: minX - pad,
    maxX: maxX + pad,
    minY: minY - pad,
    maxY: maxY + pad,
  };
}
