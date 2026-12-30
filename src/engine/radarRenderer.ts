import type {
  AirportData,
  AirportPolygon,
  CameraState,
  LayerVisibility,
  Point2D,
  Runway,
  Taxiway,
  WorldBounds,
} from '../types/airport';
import { screenToWorld, worldToScreen } from '../utils/projection';

export const RADAR_THEME = {
  background: '#070B10',
  gridLine: 'rgba(56, 81, 102, 0.13)',
  rangeRing: 'rgba(72, 107, 134, 0.16)',
  rangeLabel: 'rgba(116, 152, 180, 0.42)',
  apronFill: '#111820',
  apronStroke: '#1A2633',
  terminalFill: '#1A2634',
  terminalStroke: '#2E4A5E',
  taxiwayStroke: '#385166',
  taxilaneStroke: '#273A4B',
  runwayStroke: '#8FA8BD',
  runwayEdge: 'rgba(180, 208, 230, 0.25)',
  runwayCenterline: 'rgba(12, 19, 27, 0.72)',
  runwayLabelText: '#D8E8F5',
  runwayLabelBg: 'rgba(8, 12, 16, 0.84)',
  runwayLabelBorder: 'rgba(143, 168, 189, 0.55)',
  terminalLabel: 'rgba(155, 194, 220, 0.72)',
  taxiwayLabel: 'rgba(120, 162, 194, 0.78)',
  parkingDot: '#4E8FB4',
  gateDot: '#6EC8E8',
  parkingLabel: '#9AD4EC',
} as const;

/** Zoom thresholds (CSS pixels per meter) for Level-of-Detail rendering */
export const LOD = {
  GATE_DOTS_MIN_PPM: 0.26,
  GATE_LABELS_MIN_PPM: 0.48,
  TAXIWAY_LABELS_MIN_PPM: 0.22,
  TAXILANE_MIN_PPM: 0.16,
  RUNWAY_DETAIL_MIN_PPM: 0.18,
} as const;

interface IndexedTaxiway {
  data: Taxiway;
  bounds: WorldBounds;
  midPoint: Point2D;
}

interface IndexedPolygon {
  data: AirportPolygon;
  bounds: WorldBounds;
  shortLabel?: string;
}

/**
 * Pre-indexed airport geometry for fast viewport culling and 60fps Canvas 2D rendering.
 * Kept independent of React so future Approach / Ground simulation layers can plug in cleanly.
 */
export interface PreparedAirportScene {
  airport: AirportData;
  aprons: IndexedPolygon[];
  terminals: IndexedPolygon[];
  taxiways: IndexedTaxiway[];
  taxilanes: IndexedTaxiway[];
}

function computePointsBounds(points: Point2D[]): WorldBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const x = points[i][0];
    const y = points[i][1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

function computeRingsBounds(rings: Point2D[][]): WorldBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const x = ring[i][0];
      const y = ring[i][1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return { minX, maxX, minY, maxY };
}

function shortTerminalLabel(poly: AirportPolygon): string | undefined {
  const raw = (poly.name || poly.nameKo || '').toLowerCase();
  if (!raw) return undefined;
  if (raw.includes('terminal 1') || raw.includes('제1여객')) return 'T1';
  if (raw.includes('terminal 2') || raw.includes('제2여객')) return 'T2';
  if (raw.includes('terminal 3') || raw.includes('제3여객')) return 'T3';
  if (raw.includes('terminal 4') || raw.includes('제4여객')) return 'T4';
  if (raw.includes('terminal 5')) return 'T5';
  if (raw.includes('concourse') || raw.includes('탑승동')) return 'CONCOURSE';
  if (raw.includes('satellite')) return 'SAT';
  if (raw.includes('cargo') || raw.includes('화물')) return 'CARGO';
  if (raw.includes('domestic') || raw.includes('국내선')) return 'DOM';
  if (raw.includes('international') || raw.includes('국제선')) return 'INTL';
  if (raw.includes('passenger terminal') || raw.includes('여객터미널') || raw.includes('jeju airport')) {
    return 'TERMINAL';
  }
  return undefined;
}

export function prepareAirportScene(airport: AirportData): PreparedAirportScene {
  const aprons: IndexedPolygon[] = airport.aprons.map((data) => ({
    data,
    bounds: computeRingsBounds(data.outer),
  }));

  const terminals: IndexedPolygon[] = airport.terminals.map((data) => ({
    data,
    bounds: computeRingsBounds(data.outer),
    shortLabel: shortTerminalLabel(data),
  }));

  const taxiways: IndexedTaxiway[] = [];
  const taxilanes: IndexedTaxiway[] = [];

  for (const data of airport.taxiways) {
    if (data.points.length < 2) continue;
    const midIdx = Math.floor(data.points.length / 2);
    const entry: IndexedTaxiway = {
      data,
      bounds: computePointsBounds(data.points),
      midPoint: data.points[midIdx],
    };
    if (data.kind === 'taxilane') taxilanes.push(entry);
    else taxiways.push(entry);
  }

  return { airport, aprons, terminals, taxiways, taxilanes };
}

function boundsIntersect(a: WorldBounds, b: WorldBounds): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function getViewportWorldBounds(
  camera: CameraState,
  width: number,
  height: number,
  marginPx: number = 40
): WorldBounds {
  const [minX, maxY] = screenToWorld(-marginPx, -marginPx, camera, width, height);
  const [maxX, minY] = screenToWorld(width + marginPx, height + marginPx, camera, width, height);
  return { minX, maxX, minY, maxY };
}

function drawGridAndRangeRings(
  ctx: CanvasRenderingContext2D,
  camera: CameraState,
  width: number,
  height: number,
  viewBounds: WorldBounds
): void {
  const ppm = camera.pixelsPerMeter;

  // Pick a clean metric grid spacing targeting ~90-180 CSS px per cell
  const targetMeters = 120 / ppm;
  const steps = [50, 100, 250, 500, 1000, 2000, 5000, 10000];
  let step = steps[steps.length - 1];
  for (const s of steps) {
    if (s >= targetMeters) {
      step = s;
      break;
    }
  }

  ctx.save();
  ctx.strokeStyle = RADAR_THEME.gridLine;
  ctx.lineWidth = 1;
  ctx.beginPath();

  const startX = Math.floor(viewBounds.minX / step) * step;
  for (let x = startX; x <= viewBounds.maxX; x += step) {
    const [sx] = worldToScreen(x, 0, camera, width, height);
    const px = Math.round(sx) + 0.5;
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
  }

  const startY = Math.floor(viewBounds.minY / step) * step;
  for (let y = startY; y <= viewBounds.maxY; y += step) {
    const [, sy] = worldToScreen(0, y, camera, width, height);
    const py = Math.round(sy) + 0.5;
    ctx.moveTo(0, py);
    ctx.lineTo(width, py);
  }
  ctx.stroke();

  // Subtle radar range rings centered at RKSI ARP (0, 0)
  const [cx, cy] = worldToScreen(0, 0, camera, width, height);
  const ringRadiiM = [1000, 2000, 3000, 5000, 10000];
  ctx.strokeStyle = RADAR_THEME.rangeRing;
  ctx.setLineDash([4, 6]);
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = RADAR_THEME.rangeLabel;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';

  for (const rM of ringRadiiM) {
    const rPx = rM * ppm;
    if (rPx < 40 || rPx > Math.max(width, height) * 2.5) continue;
    ctx.beginPath();
    ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
    ctx.stroke();

    const label = rM >= 1000 ? `${rM / 1000} KM` : `${rM} M`;
    ctx.fillText(label, cx, cy - rPx - 4);
  }

  // ARP center crosshair
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(116, 152, 180, 0.32)';
  ctx.beginPath();
  ctx.moveTo(cx - 6, cy);
  ctx.lineTo(cx + 6, cy);
  ctx.moveTo(cx, cy - 6);
  ctx.lineTo(cx, cy + 6);
  ctx.stroke();

  ctx.restore();
}

function tracePolygonPath(
  ctx: CanvasRenderingContext2D,
  poly: AirportPolygon,
  camera: CameraState,
  width: number,
  height: number
): void {
  const traceRing = (ring: Point2D[]) => {
    if (ring.length < 3) return;
    const [x0, y0] = worldToScreen(ring[0][0], ring[0][1], camera, width, height);
    ctx.moveTo(x0, y0);
    for (let i = 1; i < ring.length; i++) {
      const [xi, yi] = worldToScreen(ring[i][0], ring[i][1], camera, width, height);
      ctx.lineTo(xi, yi);
    }
    ctx.closePath();
  };

  for (const ring of poly.outer) traceRing(ring);
  if (poly.inner) {
    for (const ring of poly.inner) traceRing(ring);
  }
}

function drawAprons(
  ctx: CanvasRenderingContext2D,
  aprons: IndexedPolygon[],
  camera: CameraState,
  width: number,
  height: number,
  viewBounds: WorldBounds
): void {
  ctx.save();
  ctx.fillStyle = RADAR_THEME.apronFill;
  ctx.strokeStyle = RADAR_THEME.apronStroke;
  ctx.lineWidth = 1;

  for (const item of aprons) {
    if (!boundsIntersect(item.bounds, viewBounds)) continue;
    ctx.beginPath();
    tracePolygonPath(ctx, item.data, camera, width, height);
    ctx.fill('evenodd');
    ctx.stroke();
  }
  ctx.restore();
}

function drawTaxiways(
  ctx: CanvasRenderingContext2D,
  scene: PreparedAirportScene,
  camera: CameraState,
  width: number,
  height: number,
  viewBounds: WorldBounds
): void {
  const ppm = camera.pixelsPerMeter;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Taxilanes (subtle apron lead-in lanes, shown when zoomed in slightly)
  if (ppm >= LOD.TAXILANE_MIN_PPM && scene.taxilanes.length > 0) {
    ctx.strokeStyle = RADAR_THEME.taxilaneStroke;
    ctx.lineWidth = Math.max(0.9, Math.min(8, 10 * ppm));
    ctx.beginPath();
    for (const item of scene.taxilanes) {
      if (!boundsIntersect(item.bounds, viewBounds)) continue;
      const pts = item.data.points;
      const [x0, y0] = worldToScreen(pts[0][0], pts[0][1], camera, width, height);
      ctx.moveTo(x0, y0);
      for (let i = 1; i < pts.length; i++) {
        const [xi, yi] = worldToScreen(pts[i][0], pts[i][1], camera, width, height);
        ctx.lineTo(xi, yi);
      }
    }
    ctx.stroke();
  }

  // Primary taxiways
  ctx.strokeStyle = RADAR_THEME.taxiwayStroke;
  ctx.lineWidth = Math.max(1.25, Math.min(14, 18 * ppm));
  ctx.beginPath();
  for (const item of scene.taxiways) {
    if (!boundsIntersect(item.bounds, viewBounds)) continue;
    const pts = item.data.points;
    const [x0, y0] = worldToScreen(pts[0][0], pts[0][1], camera, width, height);
    ctx.moveTo(x0, y0);
    for (let i = 1; i < pts.length; i++) {
      const [xi, yi] = worldToScreen(pts[i][0], pts[i][1], camera, width, height);
      ctx.lineTo(xi, yi);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawTerminals(
  ctx: CanvasRenderingContext2D,
  terminals: IndexedPolygon[],
  camera: CameraState,
  width: number,
  height: number,
  viewBounds: WorldBounds
): void {
  ctx.save();
  ctx.fillStyle = RADAR_THEME.terminalFill;
  ctx.strokeStyle = RADAR_THEME.terminalStroke;
  ctx.lineWidth = Math.max(1.1, Math.min(2.2, camera.pixelsPerMeter * 8));
  ctx.lineJoin = 'round';

  for (const item of terminals) {
    if (!boundsIntersect(item.bounds, viewBounds)) continue;
    ctx.beginPath();
    tracePolygonPath(ctx, item.data, camera, width, height);
    ctx.fill('evenodd');
    ctx.stroke();
  }
  ctx.restore();
}

function drawRunways(
  ctx: CanvasRenderingContext2D,
  runways: Runway[],
  camera: CameraState,
  width: number,
  height: number
): void {
  const ppm = camera.pixelsPerMeter;
  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';

  for (const rwy of runways) {
    if (rwy.points.length < 2) continue;
    const rwyWidthPx = Math.max(4.5, rwy.widthM * ppm);

    // Subtle outer glow/shoulder edge
    ctx.strokeStyle = RADAR_THEME.runwayEdge;
    ctx.lineWidth = rwyWidthPx + 2.5;
    ctx.beginPath();
    const [x0, y0] = worldToScreen(rwy.points[0][0], rwy.points[0][1], camera, width, height);
    ctx.moveTo(x0, y0);
    for (let i = 1; i < rwy.points.length; i++) {
      const [xi, yi] = worldToScreen(rwy.points[i][0], rwy.points[i][1], camera, width, height);
      ctx.lineTo(xi, yi);
    }
    ctx.stroke();

    // Main runway surface
    ctx.strokeStyle = RADAR_THEME.runwayStroke;
    ctx.lineWidth = rwyWidthPx;
    ctx.stroke();

    // Dashed runway centerline when zoomed in
    if (ppm >= LOD.RUNWAY_DETAIL_MIN_PPM) {
      ctx.save();
      ctx.strokeStyle = RADAR_THEME.runwayCenterline;
      ctx.lineWidth = Math.max(1, rwyWidthPx * 0.08);
      ctx.setLineDash([Math.max(8, 30 * ppm), Math.max(6, 20 * ppm)]);
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.restore();
}

function drawRunwayLabels(
  ctx: CanvasRenderingContext2D,
  runways: Runway[],
  camera: CameraState,
  width: number,
  height: number
): void {
  ctx.save();
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const drawBadge = (label: string, sx: number, sy: number) => {
    if (sx < -40 || sx > width + 40 || sy < -30 || sy > height + 30) return;
    const textW = ctx.measureText(label).width;
    const padX = 5;
    const boxW = textW + padX * 2;
    const boxH = 18;
    const bx = sx - boxW * 0.5;
    const by = sy - boxH * 0.5;

    ctx.fillStyle = RADAR_THEME.runwayLabelBg;
    ctx.strokeStyle = RADAR_THEME.runwayLabelBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 3);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = RADAR_THEME.runwayLabelText;
    ctx.fillText(label, sx, sy + 0.5);
  };

  for (const rwy of runways) {
    if (rwy.points.length < 2) continue;
    const pStart = rwy.points[0];
    const pEnd = rwy.points[rwy.points.length - 1];
    const [sx0, sy0] = worldToScreen(pStart[0], pStart[1], camera, width, height);
    const [sx1, sy1] = worldToScreen(pEnd[0], pEnd[1], camera, width, height);

    const dx = sx1 - sx0;
    const dy = sy1 - sy0;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const offsetPx = 18;

    if (rwy.startLabel) {
      drawBadge(rwy.startLabel, sx0 - ux * offsetPx, sy0 - uy * offsetPx);
    }
    if (rwy.endLabel) {
      drawBadge(rwy.endLabel, sx1 + ux * offsetPx, sy1 + uy * offsetPx);
    }
  }
  ctx.restore();
}

function drawTerminalAndTaxiwayLabels(
  ctx: CanvasRenderingContext2D,
  scene: PreparedAirportScene,
  layers: LayerVisibility,
  camera: CameraState,
  width: number,
  height: number,
  viewBounds: WorldBounds
): void {
  const ppm = camera.pixelsPerMeter;

  // Terminal labels (T1, T2, CONCOURSE)
  if (layers.terminals) {
    ctx.save();
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = RADAR_THEME.terminalLabel;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const item of scene.terminals) {
      if (!item.shortLabel || !boundsIntersect(item.bounds, viewBounds)) continue;
      const [sx, sy] = worldToScreen(
        item.data.centroid[0],
        item.data.centroid[1],
        camera,
        width,
        height
      );
      ctx.fillText(item.shortLabel, sx, sy);
    }
    ctx.restore();
  }

  // Taxiway designators when zoomed in (with screen-space grid deduplication)
  if (layers.taxiways && ppm >= LOD.TAXIWAY_LABELS_MIN_PPM) {
    ctx.save();
    ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = RADAR_THEME.taxiwayLabel;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const occupiedCells = new Set<string>();
    const cellSize = 64;

    for (const item of scene.taxiways) {
      const ref = item.data.ref;
      if (!ref || !boundsIntersect(item.bounds, viewBounds)) continue;
      const [sx, sy] = worldToScreen(item.midPoint[0], item.midPoint[1], camera, width, height);
      if (sx < 0 || sx > width || sy < 0 || sy > height) continue;

      const cellKey = `${Math.floor(sx / cellSize)}:${Math.floor(sy / cellSize)}`;
      if (occupiedCells.has(cellKey)) continue;
      occupiedCells.add(cellKey);

      ctx.fillText(ref, sx, sy);
    }
    ctx.restore();
  }
}

function drawParkingsAndGates(
  ctx: CanvasRenderingContext2D,
  scene: PreparedAirportScene,
  showLabels: boolean,
  camera: CameraState,
  width: number,
  height: number,
  viewBounds: WorldBounds
): void {
  const ppm = camera.pixelsPerMeter;
  if (ppm < LOD.GATE_DOTS_MIN_PPM) return;

  const showGateText = showLabels && ppm >= LOD.GATE_LABELS_MIN_PPM;
  const dotRadius = Math.max(1.8, Math.min(3.8, ppm * 4.5));

  ctx.save();
  const occupiedLabelCells = new Set<string>();
  const drawnRefPositions = new Map<string, Point2D[]>();
  const labelCellW = 34;
  const labelCellH = 16;
  const sameRefMinDistPx = 75;

  if (showGateText) {
    ctx.font = '500 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
  }

  for (const spot of scene.airport.parkings) {
    if (
      spot.x < viewBounds.minX ||
      spot.x > viewBounds.maxX ||
      spot.y < viewBounds.minY ||
      spot.y > viewBounds.maxY
    ) {
      continue;
    }

    const [sx, sy] = worldToScreen(spot.x, spot.y, camera, width, height);
    ctx.fillStyle = spot.kind === 'gate' ? RADAR_THEME.gateDot : RADAR_THEME.parkingDot;
    ctx.beginPath();
    ctx.arc(sx, sy, dotRadius, 0, Math.PI * 2);
    ctx.fill();

    if (showGateText && spot.ref) {
      const cellKey = `${Math.floor(sx / labelCellW)}:${Math.floor(sy / labelCellH)}`;
      if (occupiedLabelCells.has(cellKey)) continue;

      const prevPts = drawnRefPositions.get(spot.ref);
      let tooCloseToSameRef = false;
      if (prevPts) {
        for (const [px, py] of prevPts) {
          if (Math.hypot(sx - px, sy - py) < sameRefMinDistPx) {
            tooCloseToSameRef = true;
            break;
          }
        }
      }
      if (tooCloseToSameRef) continue;

      occupiedLabelCells.add(cellKey);
      if (prevPts) prevPts.push([sx, sy]);
      else drawnRefPositions.set(spot.ref, [[sx, sy]]);

      ctx.fillStyle = RADAR_THEME.parkingLabel;
      ctx.fillText(spot.ref, sx + dotRadius + 3, sy);
    }
  }
  ctx.restore();
}

/**
 * Render one complete frame of the RKSI dark radar display onto a Canvas 2D context.
 * Expects ctx to already be scaled by window.devicePixelRatio.
 */
export function renderRadarFrame(
  ctx: CanvasRenderingContext2D,
  scene: PreparedAirportScene,
  camera: CameraState,
  layers: LayerVisibility,
  width: number,
  height: number
): void {
  // 1. Deep dark radar background
  ctx.fillStyle = RADAR_THEME.background;
  ctx.fillRect(0, 0, width, height);

  const viewBounds = getViewportWorldBounds(camera, width, height);

  // 2. Subtle tactical grid & range rings
  drawGridAndRangeRings(ctx, camera, width, height, viewBounds);

  // 3. Apron polygons (base paved ground)
  drawAprons(ctx, scene.aprons, camera, width, height, viewBounds);

  // 4. Taxiway network
  if (layers.taxiways) {
    drawTaxiways(ctx, scene, camera, width, height, viewBounds);
  }

  // 5. Terminal buildings
  if (layers.terminals) {
    drawTerminals(ctx, scene.terminals, camera, width, height, viewBounds);
  }

  // 6. Runways
  if (layers.runways) {
    drawRunways(ctx, scene.airport.runways, camera, width, height);
  }

  // 7. Parking positions & gates (Zoom-in LOD)
  if (layers.gates) {
    drawParkingsAndGates(ctx, scene, layers.labels, camera, width, height, viewBounds);
  }

  // 8. Labels (runway thresholds, terminals, taxiways)
  if (layers.labels) {
    drawTerminalAndTaxiwayLabels(ctx, scene, layers, camera, width, height, viewBounds);
    if (layers.runways) {
      drawRunwayLabels(ctx, scene.airport.runways, camera, width, height);
    }
  }
}
