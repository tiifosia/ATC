import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GroundControlPanel } from './components/GroundControlPanel';
import { RadarCanvas } from './components/RadarCanvas';
import { GroundSimulationEngine } from './sim/groundEngine';
import { buildGroundGraph, computeSectorBounds } from './sim/groundGraph';
import type { AirportData, AppMode, LayerVisibility, RadarReadout } from './types/airport';
import {
  getSectorRunways,
  type ControlSector,
  type FlowDirection,
  type GroundSnapshot,
  type SimSpeed,
  type TrafficDifficulty,
} from './types/ground';

const INITIAL_LAYERS: LayerVisibility = {
  runways: true,
  taxiways: true,
  terminals: true,
  gates: true,
  labels: true,
  routingGraph: false,
};

const LAYER_CONFIG: Array<{ key: keyof LayerVisibility; label: string }> = [
  { key: 'runways', label: 'Runways' },
  { key: 'taxiways', label: 'Taxiways' },
  { key: 'terminals', label: 'Terminals' },
  { key: 'gates', label: 'Gates' },
  { key: 'labels', label: 'Labels' },
  { key: 'routingGraph', label: 'Routing Graph' },
];

const SPEED_OPTIONS: Array<{ value: SimSpeed; label: string; title: string }> = [
  { value: 0, label: '⏸', title: 'Pause' },
  { value: 1, label: '1×', title: '1x Speed' },
  { value: 2, label: '2×', title: '2x Speed' },
  { value: 4, label: '4×', title: '4x Speed' },
];

const SECTOR_OPTIONS: ControlSector[] = ['EAST', 'WEST', 'FULL'];
const DIFFICULTY_OPTIONS: Array<{ value: TrafficDifficulty; label: string }> = [
  { value: 'CALM', label: 'CALM' },
  { value: 'NORMAL', label: 'NORM' },
  { value: 'RUSH', label: 'RUSH' },
];

function computeScaleBar(pixelsPerMeter: number): { label: string; widthPx: number } {
  const candidates = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
  let best = candidates[0];
  for (const m of candidates) {
    const px = m * pixelsPerMeter;
    if (px >= 56 && px <= 140) {
      best = m;
      break;
    }
    if (px < 140) best = m;
  }
  return {
    label: best >= 1000 ? `${best / 1000} km` : `${best} m`,
    widthPx: Math.max(36, Math.min(150, Math.round(best * pixelsPerMeter))),
  };
}

function formatCompactMeters(v: number | null): string {
  if (v === null) return '---';
  const sign = v >= 0 ? '+' : '-';
  return `${sign}${Math.round(Math.abs(v))}m`;
}

export function App() {
  const [airport, setAirport] = useState<AirportData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<AppMode>('VIEWER');
  const [layers, setLayers] = useState<LayerVisibility>(INITIAL_LAYERS);
  const [layersOpen, setLayersOpen] = useState(false);
  const [resetSignal, setResetSignal] = useState(0);
  const [focusTarget, setFocusTarget] = useState<{ x: number; y: number; seq: number } | null>(
    null
  );
  const focusSeqRef = useRef(1);
  const layersWrapRef = useRef<HTMLDivElement | null>(null);

  const [readout, setReadout] = useState<RadarReadout>({
    zoomFactor: 1,
    pixelsPerMeter: 0.1,
    cursorX: null,
    cursorY: null,
    gatesLodActive: false,
  });

  const [groundSnapshot, setGroundSnapshot] = useState<GroundSnapshot | null>(null);
  const engineRef = useRef<GroundSimulationEngine | null>(null);

  // Close Layers popover on outside click or Escape
  useEffect(() => {
    if (!layersOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (layersWrapRef.current && !layersWrapRef.current.contains(e.target as Node)) {
        setLayersOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLayersOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [layersOpen]);

  useEffect(() => {
    let active = true;
    const dataUrl = `${import.meta.env.BASE_URL}data/rksi.json`;

    fetch(dataUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load RKSI data (HTTP ${res.status})`);
        return res.json() as Promise<AirportData>;
      })
      .then((data) => {
        if (active) setAirport(data);
      })
      .catch((err: unknown) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unknown error loading RKSI data');
        }
      });

    return () => {
      active = false;
    };
  }, []);

  const groundGraph = useMemo(() => {
    if (!airport) return null;
    return buildGroundGraph(airport);
  }, [airport]);

  useEffect(() => {
    if (!groundGraph) return;
    const engine = new GroundSimulationEngine(groundGraph, 'SOUTH', 'EAST', 'NORMAL');
    engineRef.current = engine;
    const sync = () => setGroundSnapshot(engine.getSnapshot());
    sync();
    const unsub = engine.onImmediateChange(sync);
    return () => {
      unsub();
      engineRef.current = null;
    };
  }, [groundGraph]);

  const handleGroundTick = useCallback(() => {
    const engine = engineRef.current;
    if (engine) setGroundSnapshot(engine.getSnapshot());
  }, []);

  const toggleLayer = useCallback((key: keyof LayerVisibility) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleResetView = useCallback(() => {
    setResetSignal((n) => n + 1);
  }, []);

  const handleSelectAircraft = useCallback((id: string | null) => {
    engineRef.current?.selectAircraft(id);
  }, []);

  const handleStripSelect = useCallback((id: string) => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.selectAircraft(id);
    const snap = engine.getSnapshot();
    const ac = snap.aircraft.find((a) => a.id === id);
    if (ac) {
      setFocusTarget({ x: ac.x, y: ac.y, seq: focusSeqRef.current++ });
    }
  }, []);

  const handleAssignGateToSelected = useCallback((standId: string) => {
    const engine = engineRef.current;
    if (!engine) return;
    const sel = engine.getSnapshot().selectedAircraftId;
    if (sel) engine.assignGate(sel, standId);
  }, []);

  const handleAutoGate = useCallback((id: string) => {
    engineRef.current?.assignGate(id);
  }, []);

  const handlePushback = useCallback((id: string) => {
    engineRef.current?.commandPushback(id);
  }, []);

  const handleTaxiRunway = useCallback((id: string, runway: string) => {
    engineRef.current?.commandTaxiToRunway(id, runway);
  }, []);

  const handleCrossRunway = useCallback((id: string) => {
    engineRef.current?.approveCrossRunway(id);
  }, []);

  const handleTakeoff = useCallback((id: string) => {
    engineRef.current?.commandTakeoff(id);
  }, []);

  const handleToggleHold = useCallback((id: string) => {
    engineRef.current?.toggleHold(id);
  }, []);

  const handleSetFlow = useCallback((flow: FlowDirection) => {
    engineRef.current?.setFlow(flow);
  }, []);

  const handleSetSector = useCallback((sector: ControlSector) => {
    engineRef.current?.setSector(sector);
  }, []);

  const handleSetDifficulty = useCallback((difficulty: TrafficDifficulty) => {
    engineRef.current?.setDifficulty(difficulty);
  }, []);

  const handleToggleAutoGate = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setAutoGate(!engine.isAutoGateEnabled());
  }, []);

  const handleSetSpeed = useCallback((speed: SimSpeed) => {
    engineRef.current?.setSpeed(speed);
  }, []);

  const handleResetGround = useCallback(() => {
    engineRef.current?.reset();
  }, []);

  const scaleBar = useMemo(
    () => computeScaleBar(readout.pixelsPerMeter),
    [readout.pixelsPerMeter]
  );

  const activeSector: ControlSector = groundSnapshot?.sector ?? 'EAST';
  const activeFlow: FlowDirection = groundSnapshot?.flow ?? 'SOUTH';
  const flowCfg = getSectorRunways(activeFlow, activeSector);

  const sectorBounds = useMemo(() => {
    if (mode !== 'GROUND' || !groundGraph || !airport) return null;
    return computeSectorBounds(groundGraph, airport.meta.boundsMeters, activeSector);
  }, [mode, groundGraph, airport, activeSector]);

  return (
    <div className="app-shell">
      {/* Single-Row Docked Workstation Top Header */}
      <header className="topbar" aria-label="ATC Workstation Header">
        {/* Left: Airport Badge & Mode Toggle */}
        <div className="tb-section tb-left">
          <span className="tb-airport">
            <span className="tb-led" aria-hidden="true" />
            RKSI
          </span>
          <div className="tb-seg" role="tablist" aria-label="Mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'VIEWER'}
              className={`tb-seg-btn ${mode === 'VIEWER' ? 'is-active' : ''}`}
              onClick={() => setMode('VIEWER')}
            >
              VIEWER
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'GROUND'}
              className={`tb-seg-btn ${mode === 'GROUND' ? 'is-active' : ''}`}
              onClick={() => setMode('GROUND')}
            >
              GROUND
            </button>
          </div>
        </div>

        {/* Center: Ground Sector, Difficulty, Flow, Auto Gate */}
        {mode === 'GROUND' && groundSnapshot && (
          <div className="tb-section tb-center">
            <div className="tb-seg" aria-label="Sector">
              {SECTOR_OPTIONS.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  className={`tb-btn ${groundSnapshot.sector === sec ? 'is-cyan' : ''}`}
                  onClick={() => handleSetSector(sec)}
                >
                  {sec}
                </button>
              ))}
            </div>
            <span className="tb-sep" aria-hidden="true" />
            <div className="tb-seg" aria-label="Difficulty">
              {DIFFICULTY_OPTIONS.map((d) => (
                <button
                  key={d.value}
                  type="button"
                  className={`tb-btn ${groundSnapshot.difficulty === d.value ? 'is-amber' : ''}`}
                  onClick={() => handleSetDifficulty(d.value)}
                >
                  {d.label}
                </button>
              ))}
            </div>
            <span className="tb-sep" aria-hidden="true" />
            <div className="tb-seg" aria-label="Flow Direction">
              <button
                type="button"
                className={`tb-btn ${groundSnapshot.flow === 'SOUTH' ? 'is-green' : ''}`}
                onClick={() => handleSetFlow('SOUTH')}
              >
                SOUTH
              </button>
              <button
                type="button"
                className={`tb-btn ${groundSnapshot.flow === 'NORTH' ? 'is-green' : ''}`}
                onClick={() => handleSetFlow('NORTH')}
              >
                NORTH
              </button>
            </div>
            <span className="tb-flow-rwy hide-compact">
              {flowCfg.arrivalRunways.join('/')}·{flowCfg.departureRunways.join('/')}
            </span>
            <span className="tb-sep" aria-hidden="true" />
            <button
              type="button"
              className={`tb-btn tb-autogate ${groundSnapshot.autoGate ? 'is-cyan' : ''}`}
              aria-pressed={groundSnapshot.autoGate}
              onClick={handleToggleAutoGate}
              title="Auto-assign closest empty gate on landing"
            >
              <span className="tb-dot" aria-hidden="true" />
              <span className="hide-compact">AUTO </span>GATE
            </button>
          </div>
        )}

        {/* Right: Speed Controls & Stats */}
        {mode === 'GROUND' && groundSnapshot ? (
          <div className="tb-section tb-right">
            <div className="tb-seg" aria-label="Simulation Speed">
              {SPEED_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  title={opt.title}
                  aria-label={opt.title}
                  className={`tb-btn tb-spd ${groundSnapshot.speed === opt.value ? 'is-green' : ''}`}
                  onClick={() => handleSetSpeed(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
              <button
                type="button"
                className="tb-btn tb-spd"
                title="Restart Session"
                aria-label="Restart Session"
                onClick={handleResetGround}
              >
                ↺
              </button>
            </div>
            <span className="tb-sep" aria-hidden="true" />
            <div className="tb-stats" aria-label="Session Statistics">
              <span className="tb-stat">
                A<strong className="c-arr">{groundSnapshot.stats.arrivalsCompleted}</strong>
              </span>
              <span className="tb-stat">
                D<strong className="c-dep">{groundSnapshot.stats.departuresCompleted}</strong>
              </span>
              <span className="tb-stat">
                C
                <strong
                  className={
                    groundSnapshot.stats.conflicts + groundSnapshot.stats.incursions > 0
                      ? 'c-alert'
                      : ''
                  }
                >
                  {groundSnapshot.stats.conflicts + groundSnapshot.stats.incursions}
                </strong>
              </span>
              <span className="tb-stat tb-score">
                <strong className="c-score">{groundSnapshot.stats.score}</strong>
              </span>
            </div>
          </div>
        ) : (
          <div className="tb-section tb-right">
            <span className="tb-viewer-meta">
              INCHEON INT&apos;L · RWY {airport?.meta.counts.runways ?? 4} · TWY{' '}
              {airport?.meta.counts.taxiways ?? 0}
            </span>
          </div>
        )}
      </header>

      {/* Main Docked Workspace: Radar Canvas + Integrated Right Sidebar */}
      <main className="workspace">
        <div className="radar-pane">
          {airport && (
            <RadarCanvas
              airport={airport}
              layers={layers}
              resetSignal={resetSignal}
              onReadoutChange={setReadout}
              mode={mode}
              sector={activeSector}
              sectorBounds={sectorBounds}
              groundGraph={groundGraph}
              groundEngine={engineRef.current}
              onGroundSnapshotTick={handleGroundTick}
              onSelectAircraft={handleSelectAircraft}
              onAssignGate={handleAssignGateToSelected}
              focusTarget={focusTarget}
            />
          )}

          {!airport && !error && (
            <div className="status-overlay">
              <div className="status-card">LOADING RKSI VECTOR DATA...</div>
            </div>
          )}

          {error && (
            <div className="status-overlay">
              <div className="status-card status-error">DATA ERROR: {error}</div>
            </div>
          )}

          {/* Minimal Top-Right Canvas Utilities */}
          <div className="canvas-tools">
            <div ref={layersWrapRef} className="layers-wrap">
              <button
                type="button"
                className={`util-btn ${layersOpen ? 'is-open' : ''}`}
                aria-expanded={layersOpen}
                onClick={() => setLayersOpen((o) => !o)}
              >
                Layers ▾
              </button>
              {layersOpen && (
                <div className="layers-popover" role="menu" aria-label="Map Layers">
                  {LAYER_CONFIG.map(({ key, label }) => (
                    <label key={key} className="layer-check">
                      <input
                        type="checkbox"
                        checked={layers[key]}
                        onChange={() => toggleLayer(key)}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <button type="button" className="util-btn" onClick={handleResetView}>
              Reset
            </button>
          </div>

          {/* Minimal Bottom-Left Scale Bar & Subtle Telemetry */}
          {airport && (
            <div className="canvas-status" aria-label="Scale and Coordinates">
              <div className="scale-bar-wrap">
                <div className="scale-bar" style={{ width: `${scaleBar.widthPx}px` }} />
                <span className="scale-label">{scaleBar.label}</span>
              </div>
              <span className="cs-sep">·</span>
              <span className="cs-val">{readout.zoomFactor.toFixed(2)}×</span>
              <span className="cs-sep">·</span>
              <span className="cs-val">
                X {formatCompactMeters(readout.cursorX)} Y {formatCompactMeters(readout.cursorY)}
              </span>
              {mode === 'VIEWER' && layers.gates && !readout.gatesLodActive && (
                <span className="cs-hint">ZOOM IN FOR GATES</span>
              )}
            </div>
          )}
        </div>

        {/* Docked Right Ground Control Sidebar */}
        {mode === 'GROUND' && groundSnapshot && (
          <GroundControlPanel
            snapshot={groundSnapshot}
            onSelectAircraft={handleStripSelect}
            onAutoGate={handleAutoGate}
            onPushback={handlePushback}
            onTaxiRunway={handleTaxiRunway}
            onCrossRunway={handleCrossRunway}
            onTakeoff={handleTakeoff}
            onToggleHold={handleToggleHold}
          />
        )}
      </main>
    </div>
  );
}

export default App;
