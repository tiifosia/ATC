import { useCallback, useEffect, useMemo, useRef } from 'react';
import { LOD, prepareAirportScene, renderRadarFrame } from '../engine/radarRenderer';
import type {
  AirportData,
  CameraState,
  LayerVisibility,
  RadarReadout,
} from '../types/airport';
import { computeFitCamera, screenToWorld } from '../utils/projection';

interface RadarCanvasProps {
  airport: AirportData;
  layers: LayerVisibility;
  resetSignal: number;
  onReadoutChange: (readout: RadarReadout) => void;
}

const MIN_PPM = 0.015; // Wide approach overview (~50km+ span)
const MAX_PPM = 5.0; // Detailed gate / parking stand view

export function RadarCanvas({
  airport,
  layers,
  resetSignal,
  onReadoutChange,
}: RadarCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const scene = useMemo(() => prepareAirportScene(airport), [airport]);

  const viewportRef = useRef({ width: 0, height: 0, dpr: 1 });
  const basePpmRef = useRef(0.1);
  const cameraRef = useRef<CameraState>({ centerX: 0, centerY: 0, pixelsPerMeter: 0.1 });
  const layersRef = useRef<LayerVisibility>(layers);
  const cursorWorldRef = useRef<{ x: number | null; y: number | null }>({ x: null, y: null });

  const isDraggingRef = useRef(false);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const rafIdRef = useRef<number | null>(null);
  const needsDrawRef = useRef(true);
  const initializedRef = useRef(false);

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

  const scheduleDraw = useCallback(() => {
    needsDrawRef.current = true;
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      if (!needsDrawRef.current) return;
      needsDrawRef.current = false;

      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;

      const { width, height, dpr } = viewportRef.current;
      if (width <= 0 || height <= 0) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderRadarFrame(ctx, scene, cameraRef.current, layersRef.current, width, height);
    });
  }, [scene]);

  const fitView = useCallback(() => {
    const { width, height } = viewportRef.current;
    if (width <= 0 || height <= 0) return;
    const fitted = computeFitCamera(airport.meta.boundsMeters, width, height, 0.86);
    cameraRef.current = fitted;
    basePpmRef.current = fitted.pixelsPerMeter;
    scheduleDraw();
    emitReadout();
  }, [airport.meta.boundsMeters, emitReadout, scheduleDraw]);

  // Keep layers ref synced and redraw immediately when toggled
  useEffect(() => {
    layersRef.current = layers;
    scheduleDraw();
  }, [layers, scheduleDraw]);

  // Reset view when parent increments resetSignal
  useEffect(() => {
    if (resetSignal > 0) {
      fitView();
    }
  }, [resetSignal, fitView]);

  // ResizeObserver + HiDPI (devicePixelRatio) canvas sizing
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

      scheduleDraw();
    };

    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(container);

    return () => {
      observer.disconnect();
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [airport.meta.boundsMeters, emitReadout, scheduleDraw]);

  // Non-passive wheel listener for smooth cursor-anchored zooming
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { width, height } = viewportRef.current;

      const cam = cameraRef.current;
      const [worldBeforeX, worldBeforeY] = screenToWorld(sx, sy, cam, width, height);

      // Smooth exponential zoom factor normalized across mouse wheel & trackpad pinch/scroll
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const zoomScale = Math.exp(-clampedDelta * 0.0022);
      const nextPpm = Math.max(MIN_PPM, Math.min(MAX_PPM, cam.pixelsPerMeter * zoomScale));

      if (nextPpm === cam.pixelsPerMeter) return;

      // Keep the world coordinate under the cursor pinned to the same screen pixel
      const nextCenterX = worldBeforeX - (sx - width * 0.5) / nextPpm;
      const nextCenterY = worldBeforeY + (sy - height * 0.5) / nextPpm;

      cameraRef.current = {
        centerX: nextCenterX,
        centerY: nextCenterY,
        pixelsPerMeter: nextPpm,
      };
      cursorWorldRef.current = { x: worldBeforeX, y: worldBeforeY };

      scheduleDraw();
      emitReadout();
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [emitReadout, scheduleDraw]);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    isDraggingRef.current = true;
    lastPointerRef.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.style.cursor = 'grabbing';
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
        const dx = e.clientX - lastPointerRef.current.x;
        const dy = e.clientY - lastPointerRef.current.y;
        lastPointerRef.current = { x: e.clientX, y: e.clientY };

        const cam = cameraRef.current;
        cameraRef.current = {
          ...cam,
          centerX: cam.centerX - dx / cam.pixelsPerMeter,
          centerY: cam.centerY + dy / cam.pixelsPerMeter,
        };
        scheduleDraw();
      }

      const [wx, wy] = screenToWorld(sx, sy, cameraRef.current, width, height);
      cursorWorldRef.current = { x: wx, y: wy };
      emitReadout();
    },
    [emitReadout, scheduleDraw]
  );

  const endDrag = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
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
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={handlePointerLeave}
      />
    </div>
  );
}
