import { useCallback, useEffect, useMemo, useRef } from 'react';
import { isStandInConfigSector, type AirportConfig } from '../config/airports';
import { LOD, prepareAirportScene, renderRadarFrame } from '../engine/radarRenderer';
import {
  renderGroundDynamicLayer,
  renderRoutingGraphOverlay,
  renderSectorDimmingOverlay,
  resetLabelPlacementCache,
  type TagHitRect,
} from '../render/groundRenderer';
import type { GroundSimulationEngine } from '../sim/groundEngine';
import type {
  AirportData,
  AppMode,
  CameraState,
  LayerVisibility,
  RadarReadout,
  WorldBounds,
} from '../types/airport';
import type { ControlSector, GroundGraph } from '../types/ground';
import { computeFitCamera, screenToWorld, worldToScreen } from '../utils/projection';

interface RadarCanvasProps {
  airport: AirportData;
  airportConfig?: AirportConfig;
  layers: LayerVisibility;
  resetSignal: number;
  onReadoutChange: (readout: RadarReadout) => void;
  mode?: AppMode;
  sector?: ControlSector;
  sectorBounds?: WorldBounds | null;
  groundGraph?: GroundGraph | null;
  groundEngine?: GroundSimulationEngine | null;
  onGroundSnapshotTick?: () => void;
  onSelectAircraft?: (id: string | null) => void;
  onAssignGate?: (standId: string) => void;
  focusTarget?: { x: number; y: number; seq: number } | null;
}

const MIN_PPM = 0.015; // Wide approach overview (~50km+ span)
const MAX_PPM = 5.0; // Detailed gate / parking stand view
const CLICK_DRAG_THRESHOLD_PX = 5;

export function RadarCanvas({
  airport,
  airportConfig,
  layers,
  resetSignal,
  onReadoutChange,
  mode = 'VIEWER',
  sector = 'FULL',
  sectorBounds = null,
  groundGraph = null,
  groundEngine = null,
  onGroundSnapshotTick,
  onSelectAircraft,
  onAssignGate,
  focusTarget = null,
}: RadarCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);

  const scene = useMemo(() => prepareAirportScene(airport), [airport]);

  const viewportRef = useRef({ width: 0, height: 0, dpr: 1 });
  const basePpmRef = useRef(0.1);
  const cameraRef = useRef<CameraState>({ centerX: 0, centerY: 0, pixelsPerMeter: 0.1 });
  const layersRef = useRef<LayerVisibility>(layers);
  const modeRef = useRef<AppMode>(mode);
  const sectorRef = useRef<ControlSector>(sector);
  const sectorBoundsRef = useRef<WorldBounds | null>(sectorBounds);
  const airportConfigRef = useRef<AirportConfig | undefined>(airportConfig);
  const groundGraphRef = useRef<GroundGraph | null>(groundGraph);
  const groundEngineRef = useRef<GroundSimulationEngine | null>(groundEngine);
  const onGroundTickRef = useRef(onGroundSnapshotTick);
  const cursorWorldRef = useRef<{ x: number | null; y: number | null }>({ x: null, y: null });

  const staticDirtyRef = useRef(true);
  const isDraggingRef = useRef(false);
  const hasDraggedRef = useRef(false);
  const lastTagRectsRef = useRef<TagHitRect[]>([]);
  const pointerDownPosRef = useRef({ x: 0, y: 0 });
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const rafIdRef = useRef<number | null>(null);
  const initializedRef = useRef(false);
  const animFocusRef = useRef<{
    targetX: number;
    targetY: number;
    targetPpm: number;
  } | null>(null);

  // Sync latest props synchronously to refs so rAF/static redraws never lag a frame
  layersRef.current = layers;
  modeRef.current = mode;
  sectorRef.current = sector;
  sectorBoundsRef.current = sectorBounds;
  airportConfigRef.current = airportConfig;
  groundGraphRef.current = groundGraph;
  groundEngineRef.current = groundEngine;
  onGroundTickRef.current = onGroundSnapshotTick;

  useEffect(() => {
    resetLabelPlacementCache();
    lastTagRectsRef.current = [];
  }, [airport.meta.icao]);

  useEffect(() => {
    return () => {
      if (offscreenRef.current) {
        offscreenRef.current.width = 0;
        offscreenRef.current.height = 0;
        offscreenRef.current = null;
      }
      lastTagRectsRef.current = [];
      resetLabelPlacementCache();
    };
  }, []);

  useEffect(() => {
    modeRef.current = mode;
    staticDirtyRef.current = true;
  }, [mode]);

  useEffect(() => {
    sectorRef.current = sector;
    sectorBoundsRef.current = sectorBounds;
    airportConfigRef.current = airportConfig;
    staticDirtyRef.current = true;
  }, [sector, sectorBounds, airportConfig]);

  useEffect(() => {
    groundGraphRef.current = groundGraph;
    staticDirtyRef.current = true;
  }, [groundGraph]);

  useEffect(() => {
    groundEngineRef.current = groundEngine;
  }, [groundEngine]);

  const emitReadout = useCallback(() => {
    const cam = cameraRef.current;
    const basePpm = basePpmRef.current || 0.1;
    onReadoutChange({
      zoomFactor: cam.pixelsPerMeter / basePpm,
      pixelsPerMeter: cam.pixelsPerMeter,
      cursorX: cursorWorldRef.current.x,
      cursorY: cursorWorldRef.current.y,
      gatesLodActive: cam.pixelsPerMeter >= LOD.GATE_DOTS_MIN_PPM,
    });
  }, [onReadoutChange]);

  const renderStaticIfNeeded = useCallback(() => {
    if (!staticDirtyRef.current) return;
    const { width, height, dpr } = viewportRef.current;
    if (width <= 0 || height <= 0) return;

    if (!offscreenRef.current) {
      offscreenRef.current = document.createElement('canvas');
    }
    const off = offscreenRef.current;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (off.width !== targetW || off.height !== targetH) {
      off.width = targetW;
      off.height = targetH;
    }

    const octx = off.getContext('2d', { alpha: false });
    if (!octx) return;

    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderRadarFrame(octx, scene, cameraRef.current, layersRef.current, width, height);

    if (layersRef.current.routingGraph && groundGraphRef.current) {
      renderRoutingGraphOverlay(octx, groundGraphRef.current, cameraRef.current, width, height);
    }

    if (modeRef.current === 'GROUND' && sectorRef.current !== 'FULL' && airportConfigRef.current) {
      renderSectorDimmingOverlay(
        octx,
        sectorRef.current,
        airportConfigRef.current,
        cameraRef.current,
        width,
        height
      );
    }

    staticDirtyRef.current = false;
  }, [scene]);

  const drawSingleFrame = useCallback(
    (nowMs: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      const { width, height, dpr } = viewportRef.current;
      if (width <= 0 || height <= 0) return;

      renderStaticIfNeeded();

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (offscreenRef.current) {
        ctx.drawImage(offscreenRef.current, 0, 0);
      }

      if (modeRef.current === 'GROUND' && groundGraphRef.current && groundEngineRef.current) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const snap = groundEngineRef.current.getSnapshot();
        lastTagRectsRef.current = renderGroundDynamicLayer(
          ctx,
          groundGraphRef.current,
          snap,
          cameraRef.current,
          width,
          height,
          nowMs,
          airportConfigRef.current
        );
      } else {
        lastTagRectsRef.current = [];
      }
    },
    [renderStaticIfNeeded]
  );

  // Trigger static redraw when layers change
  useEffect(() => {
    layersRef.current = layers;
    staticDirtyRef.current = true;
    drawSingleFrame(performance.now());
  }, [layers, drawSingleFrame]);

  // Reset view when parent increments resetSignal
  const fitView = useCallback(() => {
    const { width, height } = viewportRef.current;
    if (width <= 0 || height <= 0) return;
    animFocusRef.current = null;
    const targetBounds =
      modeRef.current === 'GROUND' && sectorBoundsRef.current
        ? sectorBoundsRef.current
        : airport.meta.boundsMeters;
    const padding = modeRef.current === 'GROUND' && sectorRef.current !== 'FULL' ? 0.88 : 0.86;
    const fitted = computeFitCamera(targetBounds, width, height, padding);
    cameraRef.current = fitted;
    basePpmRef.current = computeFitCamera(airport.meta.boundsMeters, width, height, 0.86).pixelsPerMeter;
    staticDirtyRef.current = true;
    emitReadout();
    drawSingleFrame(performance.now());
  }, [airport.meta.boundsMeters, emitReadout, drawSingleFrame]);

  useEffect(() => {
    if (resetSignal > 0) {
      fitView();
    }
  }, [resetSignal, fitView]);

  // Auto-focus camera when entering GROUND mode or switching active control sector
  const prevFitKeyRef = useRef<string>('');
  useEffect(() => {
    const fitKey = `${airport.meta.icao}:${mode}:${sector}`;
    if (!initializedRef.current) return;
    if (prevFitKeyRef.current === fitKey) return;
    prevFitKeyRef.current = fitKey;
    sectorRef.current = sector;
    sectorBoundsRef.current = sectorBounds;
    fitView();
  }, [airport.meta.icao, mode, sector, sectorBounds, fitView]);

  // Smooth camera focus when user clicks a Flight Strip
  useEffect(() => {
    if (!focusTarget) return;
    const cam = cameraRef.current;
    const targetPpm = Math.max(cam.pixelsPerMeter, 0.24);
    animFocusRef.current = {
      targetX: focusTarget.x,
      targetY: focusTarget.y,
      targetPpm: Math.min(MAX_PPM, targetPpm),
    };
  }, [focusTarget]);

  // ResizeObserver + HiDPI canvas sizing
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 3);

      viewportRef.current = { width, height, dpr };
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      if (!initializedRef.current) {
        initializedRef.current = true;
        const fitted = computeFitCamera(airport.meta.boundsMeters, width, height, 0.86);
        cameraRef.current = fitted;
        basePpmRef.current = fitted.pixelsPerMeter;
        emitReadout();
      } else {
        basePpmRef.current = computeFitCamera(
          airport.meta.boundsMeters,
          width,
          height,
          0.86
        ).pixelsPerMeter;
      }

      staticDirtyRef.current = true;
      drawSingleFrame(performance.now());
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [airport.meta.boundsMeters, emitReadout, drawSingleFrame]);

  // Main requestAnimationFrame loop (continuous 60fps in GROUND mode or during focus pan)
  useEffect(() => {
    let lastTime = performance.now();
    let lastUiTick = lastTime;

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;

      // Smooth focus animation if active
      if (animFocusRef.current) {
        const tgt = animFocusRef.current;
        const cam = cameraRef.current;
        const lerp = 1 - Math.exp(-8 * dtSec);
        const nx = cam.centerX + (tgt.targetX - cam.centerX) * lerp;
        const ny = cam.centerY + (tgt.targetY - cam.centerY) * lerp;
        const np = cam.pixelsPerMeter + (tgt.targetPpm - cam.pixelsPerMeter) * lerp;
        cameraRef.current = { centerX: nx, centerY: ny, pixelsPerMeter: np };
        staticDirtyRef.current = true;

        if (
          Math.hypot(tgt.targetX - nx, tgt.targetY - ny) < 1.5 &&
          Math.abs(tgt.targetPpm - np) < 0.002
        ) {
          cameraRef.current = {
            centerX: tgt.targetX,
            centerY: tgt.targetY,
            pixelsPerMeter: tgt.targetPpm,
          };
          animFocusRef.current = null;
        }
        emitReadout();
      }

      if (modeRef.current === 'GROUND' && groundEngineRef.current) {
        groundEngineRef.current.step(dtSec);
        drawSingleFrame(now);
        if (now - lastUiTick >= 120) {
          lastUiTick = now;
          onGroundTickRef.current?.();
        }
      } else if (staticDirtyRef.current) {
        drawSingleFrame(now);
      }

      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        lastTime = performance.now();
        lastUiTick = lastTime;
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    rafIdRef.current = window.requestAnimationFrame(tick);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [drawSingleFrame, emitReadout]);

  // Non-passive wheel listener for smooth cursor-anchored zooming
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      animFocusRef.current = null;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { width, height } = viewportRef.current;

      const cam = cameraRef.current;
      const [worldBeforeX, worldBeforeY] = screenToWorld(sx, sy, cam, width, height);

      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const zoomScale = Math.exp(-clampedDelta * 0.0022);
      const nextPpm = Math.max(MIN_PPM, Math.min(MAX_PPM, cam.pixelsPerMeter * zoomScale));

      if (nextPpm === cam.pixelsPerMeter) return;

      const nextCenterX = worldBeforeX - (sx - width * 0.5) / nextPpm;
      const nextCenterY = worldBeforeY + (sy - height * 0.5) / nextPpm;

      cameraRef.current = {
        centerX: nextCenterX,
        centerY: nextCenterY,
        pixelsPerMeter: nextPpm,
      };
      cursorWorldRef.current = { x: worldBeforeX, y: worldBeforeY };
      staticDirtyRef.current = true;
      emitReadout();
      drawSingleFrame(performance.now());
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [emitReadout, drawSingleFrame]);

  const handleCanvasClick = useCallback(
    (sx: number, sy: number) => {
      if (modeRef.current !== 'GROUND' || !groundEngineRef.current || !groundGraphRef.current) {
        return;
      }
      const { width, height } = viewportRef.current;
      const cam = cameraRef.current;
      const snap = groundEngineRef.current.getSnapshot();

      // 1. Hit-test rendered aircraft data tags first (top z-order first)
      for (const rect of lastTagRectsRef.current) {
        if (
          sx >= rect.x &&
          sx <= rect.x + rect.w &&
          sy >= rect.y &&
          sy <= rect.y + rect.h
        ) {
          onSelectAircraft?.(rect.id);
          return;
        }
      }

      // 2. Hit-test aircraft within 22px screen radius
      let closestAcId: string | null = null;
      let closestAcDist = 22;
      for (const ac of snap.aircraft) {
        const [ax, ay] = worldToScreen(ac.x, ac.y, cam, width, height);
        const d = Math.hypot(ax - sx, ay - sy);
        if (d < closestAcDist) {
          closestAcDist = d;
          closestAcId = ac.id;
        }
      }
      if (closestAcId) {
        onSelectAircraft?.(closestAcId);
        return;
      }

      // 3. If an arrival needing/changing a gate is selected, hit-test unoccupied stands within 18px
      const selected = snap.selectedAircraftId
        ? snap.aircraft.find((a) => a.id === snap.selectedAircraftId)
        : undefined;
      if (
        selected &&
        selected.role === 'ARR' &&
        (selected.phase === 'WAIT_GATE' ||
          selected.phase === 'TAXI_IN' ||
          selected.phase === 'HOLD_SHORT_CROSS')
      ) {
        let closestStandId: string | null = null;
        let closestStandDist = 18;
        for (const stand of groundGraphRef.current.stands) {
          if (
            airportConfigRef.current &&
            !isStandInConfigSector(stand, snap.sector, airportConfigRef.current)
          ) {
            continue;
          }
          if (snap.occupiedStandIds.has(stand.id)) continue;
          const [px, py] = worldToScreen(stand.x, stand.y, cam, width, height);
          const d = Math.hypot(px - sx, py - sy);
          if (d < closestStandDist) {
            closestStandDist = d;
            closestStandId = stand.id;
          }
        }
        if (closestStandId) {
          onAssignGate?.(closestStandId);
          return;
        }
      }

      // 4. Empty radar click deselects
      onSelectAircraft?.(null);
    },
    [onSelectAircraft, onAssignGate]
  );

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    animFocusRef.current = null;
    isDraggingRef.current = true;
    hasDraggedRef.current = false;
    pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    lastPointerRef.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { width, height } = viewportRef.current;

      if (isDraggingRef.current) {
        if (!hasDraggedRef.current) {
          const moved = Math.hypot(
            e.clientX - pointerDownPosRef.current.x,
            e.clientY - pointerDownPosRef.current.y
          );
          if (moved >= CLICK_DRAG_THRESHOLD_PX) {
            hasDraggedRef.current = true;
            canvas.style.cursor = 'grabbing';
            lastPointerRef.current = { x: e.clientX, y: e.clientY };
          }
        }
        if (hasDraggedRef.current) {
          const dx = e.clientX - lastPointerRef.current.x;
          const dy = e.clientY - lastPointerRef.current.y;
          lastPointerRef.current = { x: e.clientX, y: e.clientY };

          const cam = cameraRef.current;
          cameraRef.current = {
            ...cam,
            centerX: cam.centerX - dx / cam.pixelsPerMeter,
            centerY: cam.centerY + dy / cam.pixelsPerMeter,
          };
          staticDirtyRef.current = true;
          drawSingleFrame(performance.now());
        }
      }

      const [wx, wy] = screenToWorld(sx, sy, cameraRef.current, width, height);
      cursorWorldRef.current = { x: wx, y: wy };
      emitReadout();
    },
    [emitReadout, drawSingleFrame]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!isDraggingRef.current) return;
      const wasDrag = hasDraggedRef.current;
      isDraggingRef.current = false;
      hasDraggedRef.current = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      e.currentTarget.style.cursor = 'crosshair';

      if (!wasDrag) {
        const rect = e.currentTarget.getBoundingClientRect();
        handleCanvasClick(e.clientX - rect.left, e.clientY - rect.top);
      }
    },
    [handleCanvasClick]
  );

  const handlePointerCancel = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    hasDraggedRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    e.currentTarget.style.cursor = 'crosshair';
  }, []);

  const handlePointerLeave = useCallback(() => {
    if (!isDraggingRef.current) {
      cursorWorldRef.current = { x: null, y: null };
      emitReadout();
    }
  }, [emitReadout]);

  return (
    <div ref={containerRef} className="radar-stage">
      <canvas
        ref={canvasRef}
        className="radar-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
      />
    </div>
  );
}
