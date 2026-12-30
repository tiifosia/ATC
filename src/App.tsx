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
import { formatLatLon, metersToLatLon } from './utils/projection';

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

const SPEED_OPTIONS: Array<{ value: SimSpeed; label: string }> = [
  { value: 0, label: 'PAUSE' },
  { value: 1, label: '1×' },
  { value: 2, label: '2×' },
  { value: 4, label: '4×' },
];

const SECTOR_OPTIONS: ControlSector[] = ['EAST', 'WEST', 'FULL'];
const DIFFICULTY_OPTIONS: TrafficDifficulty[] = ['CALM', 'NORMAL', 'RUSH'];

function computeScaleBar(pixelsPerMeter: number): { label: string; widthPx: number } {
  const candidates = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
  let best = candidates[0];
  for (const m of candidates) {
    const px = m * pixelsPerMeter;
    if (px >= 64 && px <= 160) {
      best = m;
      break;
    }
    if (px < 160) best = m;
  }
  return {
    label: best >= 1000 ? `${best / 1000} km` : `${best} m`,
    widthPx: Math.max(40, Math.min(180, Math.round(best * pixelsPerMeter))),
  };
}

function formatSignedMeters(v: number | null): string {
  if (v === null) return '---';
  const sign = v >= 0 ? '+' : '-';
  return `${sign}${Math.abs(v).toFixed(1)} m`;
}

export function App() {
  const [airport, setAirport] = useState<AirportData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<AppMode>('VIEWER');
  const [layers, setLayers] = useState<LayerVisibility>(INITIAL_LAYERS);
  const [resetSignal, setResetSignal] = useState(0);
  const [focusTarget, setFocusTarget] = useState<{ x: number; y: number; seq: number } | null>(
    null
  );
  const focusSeqRef = useRef(1);

  const [readout, setReadout] = useState<RadarReadout>({
    zoomFactor: 1,
    pixelsPerMeter: 0.1,
    cursorX: null,
    cursorY: null,
    gatesLodActive: false,
  });

  const [groundSnapshot, setGroundSnapshot] = useState<GroundSnapshot | null>(null);
  const engineRef = useRef<GroundSimulationEngine | null>(null);
  const topBarRef = useRef<HTMLDivElement | null>(null);
  const [topHudBottom, setTopHudBottom] = useState(116);

  useEffect(() => {
    const el = topBarRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setTopHudBottom(Math.ceil(rect.bottom + 12));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('resize', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [mode]);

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

  const cursorGeo = useMemo(() => {
    if (!airport || readout.cursorX === null || readout.cursorY === null) return null;
    const { lat, lon } = metersToLatLon(
      readout.cursorX,
      readout.cursorY,
      airport.meta.refLat,
      airport.meta.refLon
    );
    return formatLatLon(lat, lon);
  }, [airport, readout.cursorX, readout.cursorY]);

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
    <div
      className="app-shell"
      style={{ '--top-hud-bottom': `${topHudBottom}px` } as React.CSSProperties}
    >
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

      {/* Top HUD Bar */}
      <div ref={topBarRef} className="hud-top-bar">
        {/* Top-Left: Airport ID, Mode Switcher, Telemetry */}
        <header className="hud-panel hud-top-left" aria-label="Radar Telemetry">
          <div className="hud-title-row">
            <span className="hud-pulse" aria-hidden="true" />
            <h1 className="hud-title">RKSI — INCHEON INT&apos;L</h1>
            <nav className="mode-tabs" aria-label="Simulation Mode">
              <button
                type="button"
                className={`mode-tab ${mode === 'VIEWER' ? 'is-active' : ''}`}
                onClick={() => setMode('VIEWER')}
              >
                VIEWER
              </button>
              <button
                type="button"
                className={`mode-tab ${mode === 'GROUND' ? 'is-active' : ''}`}
                onClick={() => setMode('GROUND')}
              >
                GROUND
              </button>
              <button type="button" className="mode-tab is-disabled" disabled title="Phase 3">
                APPROACH <span className="soon-tag">Soon</span>
              </button>
            </nav>
          </div>
          <div className="hud-metrics">
            <div className="hud-metric">
              <span className="hud-label">ZOOM</span>
              <span className="hud-value">{readout.zoomFactor.toFixed(2)}×</span>
            </div>
            <div className="hud-divider" />
            <div className="hud-metric">
              <span className="hud-label">X (E)</span>
              <span className="hud-value">{formatSignedMeters(readout.cursorX)}</span>
            </div>
            <div className="hud-metric">
              <span className="hud-label">Y (N)</span>
              <span className="hud-value">{formatSignedMeters(readout.cursorY)}</span>
            </div>
            {cursorGeo && (
              <>
                <div className="hud-divider" />
                <span className="hud-geo-inline">{cursorGeo}</span>
              </>
            )}
          </div>
        </header>

        {/* Ground Mode Control Bar (Sector, Difficulty, Flow, Auto Gate, Speed, Stats) */}
        {mode === 'GROUND' && groundSnapshot && (
          <div className="hud-panel hud-ground-bar" aria-label="Ground Simulation Controls">
            <div className="gc-group" aria-label="Sector">
              {SECTOR_OPTIONS.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  className={`gc-mini-btn gc-sector-btn ${
                    groundSnapshot.sector === sec ? 'is-active' : ''
                  }`}
                  onClick={() => handleSetSector(sec)}
                >
                  {sec}
                </button>
              ))}
            </div>
            <div className="hud-divider-v" />
            <div className="gc-group" aria-label="Traffic Difficulty">
              {DIFFICULTY_OPTIONS.map((diff) => (
                <button
                  key={diff}
                  type="button"
                  className={`gc-mini-btn gc-diff-btn ${
                    groundSnapshot.difficulty === diff ? 'is-active' : ''
                  }`}
                  onClick={() => handleSetDifficulty(diff)}
                >
                  {diff}
                </button>
              ))}
            </div>
            <div className="hud-divider-v" />
            <div className="gc-flow-group">
              <button
                type="button"
                className={`gc-mini-btn ${groundSnapshot.flow === 'SOUTH' ? 'is-active' : ''}`}
                onClick={() => handleSetFlow('SOUTH')}
              >
                SOUTH
              </button>
              <button
                type="button"
                className={`gc-mini-btn ${groundSnapshot.flow === 'NORTH' ? 'is-active' : ''}`}
                onClick={() => handleSetFlow('NORTH')}
              >
                NORTH
              </button>
              <span className="gc-flow-info">
                ARR {flowCfg.arrivalRunways.join('/')} · DEP {flowCfg.departureRunways.join('/')}
              </span>
            </div>
            <div className="hud-divider-v" />
            <button
              type="button"
              className={`gc-mini-btn gc-autogate-btn ${
                groundSnapshot.autoGate ? 'is-active' : ''
              }`}
              aria-pressed={groundSnapshot.autoGate}
              onClick={handleToggleAutoGate}
            >
              AUTO GATE: {groundSnapshot.autoGate ? 'ON' : 'OFF'}
            </button>
            <div className="hud-divider-v" />
            <div className="gc-speed-group">
              {SPEED_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`gc-mini-btn ${groundSnapshot.speed === opt.value ? 'is-active' : ''}`}
                  onClick={() => handleSetSpeed(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
              <button type="button" className="gc-mini-btn" onClick={handleResetGround}>
                RESTART
              </button>
            </div>
            <div className="hud-divider-v" />
            <div className="gc-stats-group">
              <span className="gc-stat">
                ARR <strong className="stat-arr">{groundSnapshot.stats.arrivalsCompleted}</strong>
              </span>
              <span className="gc-stat">
                DEP <strong className="stat-dep">{groundSnapshot.stats.departuresCompleted}</strong>
              </span>
              <span className="gc-stat">
                CONF{' '}
                <strong
                  className={
                    groundSnapshot.stats.conflicts + groundSnapshot.stats.incursions > 0
                      ? 'stat-alert'
                      : ''
                  }
                >
                  {groundSnapshot.stats.conflicts + groundSnapshot.stats.incursions}
                </strong>
              </span>
              <span className="gc-stat">
                SCORE <strong className="stat-score">{groundSnapshot.stats.score}</strong>
              </span>
            </div>
          </div>
        )}

        {/* Top-Right: Layer Toggles & Reset View */}
        <aside className="hud-panel hud-top-right" aria-label="Layer Controls">
          <div className="layer-group">
            {LAYER_CONFIG.map(({ key, label }) => {
              const active = layers[key];
              return (
                <button
                  key={key}
                  type="button"
                  className={`layer-btn ${active ? 'is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => toggleLayer(key)}
                >
                  <span className="layer-led" aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
          <div className="hud-divider-v" />
          <button type="button" className="reset-btn" onClick={handleResetView}>
            Reset View
          </button>
        </aside>
      </div>

      {/* Ground Control Panels */}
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

      {/* Scale Bar (shifts up above bottom dock in GROUND mode) */}
      {airport && (
        <footer
          className={`hud-panel hud-bottom-left ${mode === 'GROUND' ? 'in-ground-mode' : ''}`}
          aria-label="Map Scale"
        >
          <div className="scale-bar-wrap">
            <div className="scale-bar" style={{ width: `${scaleBar.widthPx}px` }} />
            <span className="scale-label">{scaleBar.label}</span>
          </div>
          <span className="hud-meta-chip">
            RWY {airport.meta.counts.runways} · TWY {airport.meta.counts.taxiways} · GATES{' '}
            {groundGraph ? groundGraph.stands.length : airport.meta.counts.parkings}
          </span>
          {mode === 'VIEWER' && layers.gates && !readout.gatesLodActive && (
            <span className="hud-lod-hint">ZOOM IN FOR GATES</span>
          )}
        </footer>
      )}
    </div>
  );
}

export default App;
