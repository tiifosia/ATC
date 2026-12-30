import type { CameraState, WorldBounds } from '../types/airport';
import {
  RKSI_ALONG_X,
  RKSI_ALONG_Y,
  RKSI_CROSS_X,
  RKSI_CROSS_Y,
  isStandInSector,
  type Aircraft,
  type ControlSector,
  type GroundGraph,
  type GroundSnapshot,
} from '../types/ground';
import { screenToWorld, worldToScreen } from '../utils/projection';

const COLORS = {
  graphEdge: 'rgba(72, 213, 151, 0.30)',
  graphRunwayEdge: 'rgba(248, 113, 113, 0.40)',
  graphNode: 'rgba(72, 213, 151, 0.55)',
  holdShortBar: '#F59E0B',
  standMarker: '#38BDF8',
  arrPrimary: '#38BDF8',
  depPrimary: '#FB923C',
  arrRoute: 'rgba(56, 189, 248, 0.80)',
  depRoute: 'rgba(251, 146, 60, 0.80)',
  cautionAmber: '#F59E0B',
  conflictRed: '#EF4444',
  tagBg: 'rgba(10, 16, 23, 0.88)',
  tagBorder: 'rgba(120, 162, 194, 0.42)',
  tagText: '#E2EFFA',
  tagMuted: '#89A7C0',
} as const;

function getViewBounds(
  camera: CameraState,
  width: number,
  height: number,
  marginPx: number = 40
): WorldBounds {
  const [minX, maxY] = screenToWorld(-marginPx, -marginPx, camera, width, height);
  const [maxX, minY] = screenToWorld(width + marginPx, height + marginPx, camera, width, height);
  return { minX, maxX, minY, maxY };
}

function drawJetIcon(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  headingDeg: number,
  size: number,
  fill: string,
  stroke: string
): void {
  const rad = (headingDeg * Math.PI) / 180;
  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(rad);

  ctx.beginPath();
  // Nose up (-Y in canvas)
  ctx.moveTo(0, -size * 1.15);
  ctx.lineTo(size * 0.2, -size * 0.35);
  // Right wing
  ctx.lineTo(size * 1.05, size * 0.15);
  ctx.lineTo(size * 1.05, size * 0.35);
  ctx.lineTo(size * 0.2, size * 0.1);
  // Right tailplane
  ctx.lineTo(size * 0.15, size * 0.65);
  ctx.lineTo(size * 0.5, size * 0.9);
  ctx.lineTo(size * 0.5, size * 1.05);
  ctx.lineTo(0, size * 0.9);
  // Left tailplane
  ctx.lineTo(-size * 0.5, size * 1.05);
  ctx.lineTo(-size * 0.5, size * 0.9);
  ctx.lineTo(-size * 0.15, size * 0.65);
  // Left wing
  ctx.lineTo(-size * 0.2, size * 0.1);
  ctx.lineTo(-size * 1.05, size * 0.35);
  ctx.lineTo(-size * 1.05, size * 0.15);
  ctx.lineTo(-size * 0.2, -size * 0.35);
  ctx.closePath();

  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = stroke;
  ctx.stroke();
  ctx.restore();
}

/**
 * Debug/verification overlay showing the connected ground routing graph, Hold Short bars,
 * and snapped stands. Drawn into the cached static layer when `layers.routingGraph` is enabled.
 */
export function renderRoutingGraphOverlay(
  ctx: CanvasRenderingContext2D,
  graph: GroundGraph,
  camera: CameraState,
  width: number,
  height: number
): void {
  const view = getViewBounds(camera, width, height);
  const ppm = camera.pixelsPerMeter;

  ctx.save();
  // Taxiway / taxilane / stand edges
  ctx.strokeStyle = COLORS.graphEdge;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const e of graph.edges) {
    if (e.kind === 'runway') continue;
    const a = graph.nodes[e.from];
    const b = graph.nodes[e.to];
    if (
      (a.x < view.minX && b.x < view.minX) ||
      (a.x > view.maxX && b.x > view.maxX) ||
      (a.y < view.minY && b.y < view.minY) ||
      (a.y > view.maxY && b.y > view.maxY)
    ) {
      continue;
    }
    const [ax, ay] = worldToScreen(a.x, a.y, camera, width, height);
    const [bx, by] = worldToScreen(b.x, b.y, camera, width, height);
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
  }
  ctx.stroke();

  // Runway centerline edges
  ctx.strokeStyle = COLORS.graphRunwayEdge;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (const e of graph.edges) {
    if (e.kind !== 'runway') continue;
    const a = graph.nodes[e.from];
    const b = graph.nodes[e.to];
    const [ax, ay] = worldToScreen(a.x, a.y, camera, width, height);
    const [bx, by] = worldToScreen(b.x, b.y, camera, width, height);
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
  }
  ctx.stroke();

  // Junction dots when zoomed in
  if (ppm >= 0.24) {
    ctx.fillStyle = COLORS.graphNode;
    for (const n of graph.nodes) {
      if (n.kind === 'stand' || n.holdShortRunway) continue;
      if (n.x < view.minX || n.x > view.maxX || n.y < view.minY || n.y > view.maxY) continue;
      if (graph.adj[n.id].length < 3) continue;
      const [sx, sy] = worldToScreen(n.x, n.y, camera, width, height);
      ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
    }
  }

  // Stand markers
  ctx.fillStyle = COLORS.standMarker;
  for (const s of graph.stands) {
    if (s.x < view.minX || s.x > view.maxX || s.y < view.minY || s.y > view.maxY) continue;
    const [sx, sy] = worldToScreen(s.x, s.y, camera, width, height);
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(2, Math.min(3.5, ppm * 4)), 0, Math.PI * 2);
    ctx.fill();
  }

  // Hold Short bars (perpendicular to runway normal)
  ctx.strokeStyle = COLORS.holdShortBar;
  ctx.lineWidth = Math.max(2, Math.min(3.5, ppm * 5));
  for (const hsId of graph.holdShortNodeIds) {
    const n = graph.nodes[hsId];
    if (!n.holdShortRunway) continue;
    if (n.x < view.minX || n.x > view.maxX || n.y < view.minY || n.y > view.maxY) continue;
    const line = graph.runwayLines.get(n.holdShortRunway);
    const [sx, sy] = worldToScreen(n.x, n.y, camera, width, height);
    const halfPx = Math.max(5, Math.min(12, ppm * 18));
    if (line) {
      ctx.beginPath();
      ctx.moveTo(sx - line.ux * halfPx, sy + line.uy * halfPx);
      ctx.lineTo(sx + line.ux * halfPx, sy - line.uy * halfPx);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(sx, sy, 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * Dim the inactive half of RKSI when operating in EAST or WEST solo sector mode.
 */
export function renderSectorDimmingOverlay(
  ctx: CanvasRenderingContext2D,
  sector: ControlSector,
  camera: CameraState,
  width: number,
  height: number
): void {
  if (sector === 'FULL') return;

  const boundaryCross = sector === 'EAST' ? -80 : 80;
  const farCross = sector === 'EAST' ? -14000 : 14000;
  const spanAlong = 14000;

  const toWorld = (cross: number, along: number): [number, number] => [
    cross * RKSI_CROSS_X + along * RKSI_ALONG_X,
    cross * RKSI_CROSS_Y + along * RKSI_ALONG_Y,
  ];

  const corners: Array<[number, number]> = [
    toWorld(boundaryCross, -spanAlong),
    toWorld(boundaryCross, spanAlong),
    toWorld(farCross, spanAlong),
    toWorld(farCross, -spanAlong),
  ];

  ctx.save();
  ctx.fillStyle = 'rgba(4, 7, 10, 0.56)';
  ctx.beginPath();
  const [x0, y0] = worldToScreen(corners[0][0], corners[0][1], camera, width, height);
  ctx.moveTo(x0, y0);
  for (let i = 1; i < corners.length; i++) {
    const [xi, yi] = worldToScreen(corners[i][0], corners[i][1], camera, width, height);
    ctx.lineTo(xi, yi);
  }
  ctx.closePath();
  ctx.fill();

  // Subtle sector divider line along runway orientation
  const [bx0, by0] = worldToScreen(corners[0][0], corners[0][1], camera, width, height);
  const [bx1, by1] = worldToScreen(corners[1][0], corners[1][1], camera, width, height);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.28)';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([8, 8]);
  ctx.beginPath();
  ctx.moveTo(bx0, by0);
  ctx.lineTo(bx1, by1);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

function isAwaitingAtc(ac: Aircraft): boolean {
  return (
    ac.phase === 'WAIT_GATE' ||
    ac.phase === 'HOLD_SHORT_CROSS' ||
    ac.phase === 'REQ_PUSHBACK' ||
    ac.phase === 'WAIT_TAXI_OUT' ||
    ac.phase === 'HOLD_SHORT_DEP'
  );
}

/**
 * Dynamic 60fps overlay drawn on top of the cached static radar canvas during GROUND mode.
 */
export function renderGroundDynamicLayer(
  ctx: CanvasRenderingContext2D,
  graph: GroundGraph,
  snapshot: GroundSnapshot,
  camera: CameraState,
  width: number,
  height: number,
  nowMs: number
): void {
  const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.008);
  const view = getViewBounds(camera, width, height, 60);
  const ppm = camera.pixelsPerMeter;
  const selected = snapshot.selectedAircraftId
    ? snapshot.aircraft.find((a) => a.id === snapshot.selectedAircraftId) ?? null
    : null;

  const acById = new Map<string, Aircraft>();
  for (const ac of snapshot.aircraft) acById.set(ac.id, ac);

  // 1. Highlight clickable unoccupied stands when an arrival needing/changing a gate is selected
  if (
    selected &&
    selected.role === 'ARR' &&
    (selected.phase === 'WAIT_GATE' || selected.phase === 'TAXI_IN' || selected.phase === 'HOLD_SHORT_CROSS')
  ) {
    ctx.save();
    const ringR = Math.max(4.5, Math.min(9, ppm * 11));
    ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';

    for (const stand of graph.stands) {
      if (!isStandInSector(stand, snapshot.sector)) continue;
      if (snapshot.occupiedStandIds.has(stand.id)) continue;
      if (stand.x < view.minX || stand.x > view.maxX || stand.y < view.minY || stand.y > view.maxY) {
        continue;
      }
      const [sx, sy] = worldToScreen(stand.x, stand.y, camera, width, height);
      ctx.strokeStyle = `rgba(56, 189, 248, ${0.42 + pulse * 0.35})`;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(sx, sy, ringR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      if (ppm >= 0.42) {
        ctx.fillStyle = 'rgba(186, 230, 253, 0.9)';
        ctx.fillText(stand.ref, sx, sy - ringR - 2);
      }
    }
    ctx.restore();
  }

  // 2. Pulsing Hold Short stop bars for aircraft currently holding short
  ctx.save();
  for (const ac of snapshot.aircraft) {
    if (ac.phase !== 'HOLD_SHORT_CROSS' && ac.phase !== 'HOLD_SHORT_DEP') continue;
    const node = graph.nodes[ac.currentNodeId];
    if (!node) continue;
    const rRef =
      ac.holdShortRunwayRef ??
      (ac.assignedRunway ? graph.runwayEnds.get(ac.assignedRunway)?.runwayRef : undefined);
    const line = rRef ? graph.runwayLines.get(rRef) : undefined;
    const [sx, sy] = worldToScreen(node.x, node.y, camera, width, height);
    const color =
      ac.phase === 'HOLD_SHORT_CROSS'
        ? `rgba(245, 158, 11, ${0.55 + pulse * 0.45})`
        : `rgba(239, 68, 68, ${0.55 + pulse * 0.45})`;

    ctx.strokeStyle = color;
    ctx.lineWidth = 3 + pulse * 1.5;
    if (line) {
      const halfPx = Math.max(10, Math.min(20, ppm * 26));
      ctx.beginPath();
      ctx.moveTo(sx - line.ux * halfPx, sy + line.uy * halfPx);
      ctx.lineTo(sx + line.ux * halfPx, sy - line.uy * halfPx);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(sx, sy, 14 + pulse * 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.restore();

  // 3. Selected aircraft's remaining planned route line
  if (selected && selected.pathNodeIds.length > selected.pathIndex + 1) {
    ctx.save();
    ctx.strokeStyle = selected.role === 'ARR' ? COLORS.arrRoute : COLORS.depRoute;
    ctx.lineWidth = 2.4;
    ctx.setLineDash([7, 5]);
    ctx.lineDashOffset = -(nowMs * 0.025);
    ctx.beginPath();
    const [startX, startY] = worldToScreen(selected.x, selected.y, camera, width, height);
    ctx.moveTo(startX, startY);
    for (let i = selected.pathIndex + 1; i < selected.pathNodeIds.length; i++) {
      const n = graph.nodes[selected.pathNodeIds[i]];
      const [px, py] = worldToScreen(n.x, n.y, camera, width, height);
      ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Destination marker ring
    const destNode = graph.nodes[selected.pathNodeIds[selected.pathNodeIds.length - 1]];
    if (destNode) {
      const [dx, dy] = worldToScreen(destNode.x, destNode.y, camera, width, height);
      ctx.strokeStyle = selected.role === 'ARR' ? COLORS.arrPrimary : COLORS.depPrimary;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(dx, dy, 8 + pulse * 2.5, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 4. Conflict / caution link lines & rings
  ctx.save();
  for (const [idA, idB, level] of snapshot.conflictPairs) {
    const a = acById.get(idA);
    const b = acById.get(idB);
    if (!a || !b) continue;
    const [ax, ay] = worldToScreen(a.x, a.y, camera, width, height);
    const [bx, by] = worldToScreen(b.x, b.y, camera, width, height);
    ctx.strokeStyle =
      level === 'conflict'
        ? `rgba(239, 68, 68, ${0.6 + pulse * 0.4})`
        : 'rgba(245, 158, 11, 0.55)';
    ctx.lineWidth = level === 'conflict' ? 2 : 1.2;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  // 5. Aircraft icons, halos, and ATC data tags
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  const iconSize = Math.max(7.5, Math.min(13, ppm * 22));

  for (const ac of snapshot.aircraft) {
    if (ac.x < view.minX || ac.x > view.maxX || ac.y < view.minY || ac.y > view.maxY) continue;
    const [sx, sy] = worldToScreen(ac.x, ac.y, camera, width, height);
    const isSelected = ac.id === snapshot.selectedAircraftId;
    const awaiting = isAwaitingAtc(ac);
    const roleColor = ac.role === 'ARR' ? COLORS.arrPrimary : COLORS.depPrimary;

    // Caution / Conflict / Incursion rings
    if (ac.incursionActive || ac.conflictLevel === 'conflict') {
      ctx.strokeStyle = `rgba(239, 68, 68, ${0.6 + pulse * 0.4})`;
      ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(16, 45 * ppm * 0.5) + pulse * 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (ac.conflictLevel === 'caution') {
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.72)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(15, 45 * ppm * 0.45), 0, Math.PI * 2);
      ctx.stroke();
    }

    // Selected highlight ring
    if (isSelected) {
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(sx, sy, iconSize + 5, 0, Math.PI * 2);
      ctx.stroke();
    } else if (awaiting) {
      ctx.strokeStyle =
        ac.phase === 'HOLD_SHORT_CROSS' || ac.phase === 'HOLD_SHORT_DEP'
          ? `rgba(245, 158, 11, ${0.4 + pulse * 0.5})`
          : `rgba(255, 255, 255, ${0.2 + pulse * 0.35})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(sx, sy, iconSize + 4, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Aircraft vector silhouette
    drawJetIcon(ctx, sx, sy, ac.headingDeg, iconSize, roleColor, '#080C10');

    // Compact ATC data tag
    const line1 = `${ac.callsign} ${ac.aircraftType}`;
    const spdKt = Math.round(ac.speedMps * 1.94384);
    const line2 = spdKt > 0 ? `${ac.statusBadge} · ${spdKt}KT` : ac.statusBadge;

    ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    const w1 = ctx.measureText(line1).width;
    ctx.font = '500 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    const w2 = ctx.measureText(line2).width;

    const tagW = Math.max(w1, w2) + 10;
    const tagH = 26;
    const tx = sx + iconSize + 7;
    const ty = sy - tagH * 0.5;

    // Leader line
    ctx.strokeStyle = isSelected ? '#FFFFFF' : 'rgba(120, 162, 194, 0.4)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(sx + iconSize * 0.7, sy);
    ctx.lineTo(tx, sy);
    ctx.stroke();

    // Box background & border
    ctx.fillStyle = COLORS.tagBg;
    ctx.strokeStyle =
      ac.incursionActive || ac.conflictLevel === 'conflict'
        ? COLORS.conflictRed
        : isSelected
          ? roleColor
          : awaiting
            ? COLORS.cautionAmber
            : COLORS.tagBorder;
    ctx.lineWidth = isSelected || ac.incursionActive ? 1.4 : 1;
    ctx.beginPath();
    ctx.roundRect(tx, ty, tagW, tagH, 3);
    ctx.fill();
    ctx.stroke();

    // Role accent bar on left edge of tag
    ctx.fillStyle = roleColor;
    ctx.fillRect(tx, ty, 2.5, tagH);

    // Text
    ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = COLORS.tagText;
    ctx.fillText(line1, tx + 6, ty + 3);

    ctx.font = '500 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle =
      ac.incursionActive || ac.conflictLevel === 'conflict'
        ? '#FCA5A5'
        : awaiting
          ? '#FCD34D'
          : ac.yieldingToTraffic && ac.speedMps < 1.5
            ? '#7DD3FC'
            : COLORS.tagMuted;
    ctx.fillText(line2, tx + 6, ty + 14);
  }
  ctx.restore();
}
