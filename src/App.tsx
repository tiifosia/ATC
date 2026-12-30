import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GroundControlPanel } from './components/GroundControlPanel';
import { RadarCanvas } from './components/RadarCanvas';
import {
  AIRPORTS,
  getActiveFlowRunways,
  getAirportConfig,
  type AirportConfig,
  type AirportRegion,
} from './config/airports';
import { GroundSimulationEngine } from './sim/groundEngine';
import { buildGroundGraph, computeSectorBounds } from './sim/groundGraph';
import type { AirportData, AppMode, LayerVisibility, RadarReadout } from './types/airport';
import type {
  ControlSector,
  FlowDirection,
  GroundGraph,
  GroundSnapshot,
  SimSpeed,
  TrafficDifficulty,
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
  const [selectedIcao, setSelectedIcao] = useState<string>('RKSI');
  const [airportMenuOpen, setAirportMenuOpen] = useState(false);
  const [airportSearch, setAirportSearch] = useState('');
  const [airport, setAirport] = useState<AirportData | null>(null);
  const [groundGraph, setGroundGraph] = useState<GroundGraph | null>(null);
  const [loadingIcao, setLoadingIcao] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<AppMode>('VIEWER');
  const [layers, setLayers] = useState<LayerVisibility>(INITIAL_LAYERS);
  const [layersOpen, setLayersOpen] = useState(false);
  const [resetSignal, setResetSignal] = useState(0);
  const [focusTarget, setFocusTarget] = useState<{ x: number; y: number; seq: number } | null>(
    null
  );

  const focusSeqRef = useRef(1);
  const loadReqIdRef = useRef(0);
  const layersWrapRef = useRef<HTMLDivElement | null>(null);
  const airportWrapRef = useRef<HTMLDivElement | null>(null);
  const airportSearchRef = useRef<HTMLInputElement | null>(null);
  const airportCacheRef = useRef<Map<string, AirportData>>(new Map());
  const graphCacheRef = useRef<Map<string, GroundGraph>>(new Map());

  const [readout, setReadout] = useState<RadarReadout>({
    zoomFactor: 1,
    pixelsPerMeter: 0.1,
    cursorX: null,
    cursorY: null,
    gatesLodActive: false,
  });

  const [groundSnapshot, setGroundSnapshot] = useState<GroundSnapshot | null>(null);
  const engineRef = useRef<GroundSimulationEngine | null>(null);

  const airportConfig: AirportConfig = useMemo(
    () => getAirportConfig(selectedIcao),
    [selectedIcao]
  );

  const loadedAirportConfig: AirportConfig = useMemo(
    () => (airport ? getAirportConfig(airport.meta.icao) : airportConfig),
    [airport, airportConfig]
  );

  const airportsByRegion = useMemo(() => {
    const q = airportSearch.trim().toLowerCase();
    const groups = new Map<AirportRegion, AirportConfig[]>();
    for (const a of AIRPORTS) {
      if (q) {
        const hay = `${a.icao} ${a.localName} ${a.name} ${a.region} ${a.badgeText}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const list = groups.get(a.region);
      if (list) list.push(a);
      else groups.set(a.region, [a]);
    }
    return Array.from(groups.entries());
  }, [airportSearch]);

  useEffect(() => {
    if (airportMenuOpen) {
      setTimeout(() => airportSearchRef.current?.focus(), 0);
    } else {
      setAirportSearch('');
    }
  }, [airportMenuOpen]);

  // Close popovers on outside click or Escape
  useEffect(() => {
    if (!layersOpen && !airportMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (layersOpen && layersWrapRef.current && !layersWrapRef.current.contains(target)) {
        setLayersOpen(false);
      }
      if (
        airportMenuOpen &&
        airportWrapRef.current &&
        !airportWrapRef.current.contains(target)
      ) {
        setAirportMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLayersOpen(false);
        setAirportMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [layersOpen, airportMenuOpen]);

  // Lazy-load airport JSON + cache data & built GroundGraph per ICAO (with AbortController race guard)
  useEffect(() => {
    const reqId = ++loadReqIdRef.current;
    const controller = new AbortController();
    const cfg = getAirportConfig(selectedIcao);

    const activateAirport = (data: AirportData) => {
      if (reqId !== loadReqIdRef.current) return;
      let graph = graphCacheRef.current.get(cfg.icao);
      if (!graph) {
        graph = buildGroundGraph(data, cfg);
        graphCacheRef.current.set(cfg.icao, graph);
      }
      setAirport(data);
      setGroundGraph(graph);
      setError(null);
      setLoadingIcao(null);
    };

    const cached = airportCacheRef.current.get(cfg.icao);
    if (cached) {
      activateAirport(cached);
      return () => {
        controller.abort();
      };
    }

    setLoadingIcao(cfg.icao);
    setError(null);
    const dataUrl = `${import.meta.env.BASE_URL}${cfg.dataFile}`;

    fetch(dataUrl, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load ${cfg.icao} data (HTTP ${res.status})`);
        return res.json() as Promise<AirportData>;
      })
      .then((data) => {
        if (reqId !== loadReqIdRef.current) return;
        airportCacheRef.current.set(cfg.icao, data);
        activateAirport(data);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (reqId !== loadReqIdRef.current) return;
        setLoadingIcao(null);
        setError(err instanceof Error ? err.message : `Unknown error loading ${cfg.icao}`);
      });

    return () => {
      controller.abort();
    };
  }, [selectedIcao]);

  // Rebuild simulation engine when airport or graph changes
  useEffect(() => {
    if (!groundGraph || !airport) return;
    const cfg = getAirportConfig(airport.meta.icao);
    const engine = new GroundSimulationEngine(groundGraph, cfg, 'NORMAL');
    engineRef.current = engine;
    const sync = () => setGroundSnapshot(engine.getSnapshot());
    sync();
    const unsub = engine.onImmediateChange(sync);
    return () => {
      unsub();
      engineRef.current = null;
    };
  }, [groundGraph, airport]);

  const handleGroundTick = useCallback(() => {
    const engine = engineRef.current;
    if (engine) setGroundSnapshot(engine.getSnapshot());
  }, []);

  const handleSelectAirport = useCallback((icao: string) => {
    setAirportMenuOpen(false);
    setFocusTarget(null);
    setSelectedIcao(icao);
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
    setFocusTarget(null);
    engineRef.current?.setFlow(flow);
  }, []);

  const handleSetSector = useCallback((sector: ControlSector) => {
    setFocusTarget(null);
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
    setFocusTarget(null);
    engineRef.current?.reset();
  }, []);

  const scaleBar = useMemo(
    () => computeScaleBar(readout.pixelsPerMeter),
    [readout.pixelsPerMeter]
  );

  const isSnapshotCurrent = groundSnapshot?.icao === airportConfig.icao;
  const activeSector: ControlSector =
    airportConfig.supportsSector && isSnapshotCurrent
      ? groundSnapshot.sector
      : airportConfig.defaultSector;
  const activeFlowId = isSnapshotCurrent
    ? groundSnapshot.flowId
    : airportConfig.flows[0].id;
  const flowCfg = getActiveFlowRunways(airportConfig, activeFlowId, activeSector);

  const isMixedMode =
    flowCfg.arrivalRunways.length === 1 &&
    flowCfg.departureRunways.length === 1 &&
    flowCfg.arrivalRunways[0] === flowCfg.departureRunways[0];
  const flowReadout = isMixedMode
    ? `MIX ${flowCfg.arrivalRunways[0]}`
    : `${flowCfg.arrivalRunways.join('/')}·${flowCfg.departureRunways.join('/')}`;

  const sectorBounds = useMemo(() => {
    if (
      mode !== 'GROUND' ||
      !loadedAirportConfig.supportsSector ||
      !groundGraph ||
      !airport
    ) {
      return null;
    }
    const sec =
      groundSnapshot?.icao === loadedAirportConfig.icao
        ? groundSnapshot.sector
        : loadedAirportConfig.defaultSector;
    return computeSectorBounds(
      groundGraph,
      airport.meta.boundsMeters,
      sec,
      loadedAirportConfig
    );
  }, [mode, loadedAirportConfig, groundGraph, airport, groundSnapshot?.icao, groundSnapshot?.sector]);

  return (
    <div className="app-shell">
      {/* Single-Row Docked Workstation Top Header */}
      <header className="topbar" aria-label="ATC Workstation Header">
        {/* Left: Airport Selector Dropdown & Mode Toggle */}
        <div className="tb-section tb-left">
          <div ref={airportWrapRef} className="tb-airport-wrap">
            <button
              type="button"
              className={`tb-airport-btn ${airportMenuOpen ? 'is-open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={airportMenuOpen}
              onClick={() => setAirportMenuOpen((o) => !o)}
            >
              <span className="tb-led" aria-hidden="true" />
              <span>{airportConfig.icao}</span>
              <span className="tb-caret" aria-hidden="true">▾</span>
            </button>

            {airportMenuOpen && (
              <div className="airport-popover" role="menu" aria-label="Select Airport">
                <input
                  ref={airportSearchRef}
                  type="text"
                  className="ap-search"
                  placeholder="Search ICAO, city, region..."
                  value={airportSearch}
                  onChange={(e) => setAirportSearch(e.target.value)}
                  aria-label="Search airports"
                />
                <div className="ap-list">
                  {airportsByRegion.length === 0 && (
                    <div className="ap-empty">No matching airports</div>
                  )}
                  {airportsByRegion.map(([region, list]) => (
                    <div key={region} className="ap-group">
                      <div className="ap-region">{region}</div>
                      {list.map((a) => {
                        const active = a.icao === selectedIcao;
                        const badgeCls =
                          a.badgeText === 'MIXED'
                            ? 'is-mixed'
                            : a.badgeText === 'SECTOR'
                              ? 'is-sector'
                              : '';
                        return (
                          <button
                            key={a.icao}
                            type="button"
                            role="menuitem"
                            className={`ap-item ${active ? 'is-active' : ''}`}
                            onClick={() => handleSelectAirport(a.icao)}
                          >
                            <span className="ap-icao">{a.icao}</span>
                            <span className="ap-name">{a.localName}</span>
                            <span className={`ap-badge ${badgeCls}`}>{a.badgeText}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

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

        {/* Center: Ground Sector (RKSI only), Difficulty, Flow, Auto Gate */}
        {mode === 'GROUND' && groundSnapshot && isSnapshotCurrent && (
          <div className="tb-section tb-center">
            {airportConfig.supportsSector && (
              <>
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
              </>
            )}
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
              {airportConfig.flows.map((fl) => (
                <button
                  key={fl.id}
                  type="button"
                  className={`tb-btn ${groundSnapshot.flowId === fl.id ? 'is-green' : ''}`}
                  onClick={() => handleSetFlow(fl.id)}
                >
                  {fl.label}
                </button>
              ))}
            </div>
            <span className="tb-flow-rwy hide-compact">{flowReadout}</span>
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
        {mode === 'GROUND' && groundSnapshot && isSnapshotCurrent ? (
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
              {loadedAirportConfig.localName} · {loadedAirportConfig.name.toUpperCase()} · RWY{' '}
              {airport?.meta.counts.runways ?? '-'} · TWY {airport?.meta.counts.taxiways ?? '-'}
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
              airportConfig={loadedAirportConfig}
              layers={layers}
              resetSignal={resetSignal}
              onReadoutChange={setReadout}
              mode={mode}
              sector={
                loadedAirportConfig.supportsSector && groundSnapshot?.icao === loadedAirportConfig.icao
                  ? groundSnapshot.sector
                  : loadedAirportConfig.defaultSector
              }
              sectorBounds={sectorBounds}
              groundGraph={groundGraph}
              groundEngine={groundSnapshot?.icao === loadedAirportConfig.icao ? engineRef.current : null}
              onGroundSnapshotTick={handleGroundTick}
              onSelectAircraft={handleSelectAircraft}
              onAssignGate={handleAssignGateToSelected}
              focusTarget={focusTarget}
            />
          )}

          {((!airport && !error) || loadingIcao !== null) && (
            <div className="status-overlay">
              <div className="status-card">
                LOADING {loadingIcao ?? airportConfig.icao} VECTOR DATA...
              </div>
            </div>
          )}

          {error && (
            <div className="status-overlay">
              <div className="status-card status-error">DATA ERROR: {error}</div>
            </div>
          )}

          {/* Minimal Top-Right Canvas Utilities ([Layers ▾] + [Reset]) */}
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
        {mode === 'GROUND' && groundSnapshot && isSnapshotCurrent && (
          <GroundControlPanel
            airportConfig={airportConfig}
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
