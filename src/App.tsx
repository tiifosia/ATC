import { useCallback, useEffect, useMemo, useState } from 'react';
import { RadarCanvas } from './components/RadarCanvas';
import type { AirportData, LayerVisibility, RadarReadout } from './types/airport';
import { formatLatLon, metersToLatLon } from './utils/projection';

const INITIAL_LAYERS: LayerVisibility = {
  runways: true,
  taxiways: true,
  terminals: true,
  gates: true,
  labels: true,
};

const LAYER_CONFIG: Array<{ key: keyof LayerVisibility; label: string }> = [
  { key: 'runways', label: 'Runways' },
  { key: 'taxiways', label: 'Taxiways' },
  { key: 'terminals', label: 'Terminals' },
  { key: 'gates', label: 'Gates' },
  { key: 'labels', label: 'Labels' },
];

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
  const [layers, setLayers] = useState<LayerVisibility>(INITIAL_LAYERS);
  const [resetSignal, setResetSignal] = useState(0);
  const [readout, setReadout] = useState<RadarReadout>({
    zoomFactor: 1,
    pixelsPerMeter: 0.1,
    cursorX: null,
    cursorY: null,
    gatesLodActive: false,
  });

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

  const toggleLayer = useCallback((key: keyof LayerVisibility) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleResetView = useCallback(() => {
    setResetSignal((n) => n + 1);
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

  return (
    <div className="app-shell">
      {airport && (
        <RadarCanvas
          airport={airport}
          layers={layers}
          resetSignal={resetSignal}
          onReadoutChange={setReadout}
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

      {/* Top HUD Bar: prevents overlap between left telemetry & right layer controls at any viewport width */}
      <div className="hud-top-bar">
        {/* Top-Left HUD: Airport ID, Zoom, Cursor Coordinates */}
        <header className="hud-panel hud-top-left" aria-label="Radar Telemetry">
          <div className="hud-title-row">
            <span className="hud-pulse" aria-hidden="true" />
            <h1 className="hud-title">RKSI — INCHEON INT&apos;L</h1>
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
          </div>
          {cursorGeo && <div className="hud-subline">{cursorGeo}</div>}
        </header>

        {/* Top-Right HUD: Layer Toggles & Reset View */}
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

      {/* Bottom-Left HUD: Scale Bar & Gate LOD Indicator */}
      {airport && (
        <footer className="hud-panel hud-bottom-left" aria-label="Map Scale">
          <div className="scale-bar-wrap">
            <div className="scale-bar" style={{ width: `${scaleBar.widthPx}px` }} />
            <span className="scale-label">{scaleBar.label}</span>
          </div>
          <span className="hud-meta-chip">
            RWY {airport.meta.counts.runways} · TWY {airport.meta.counts.taxiways} · GATES{' '}
            {airport.meta.counts.parkings}
          </span>
          {layers.gates && !readout.gatesLodActive && (
            <span className="hud-lod-hint">ZOOM IN FOR GATES</span>
          )}
        </footer>
      )}
    </div>
  );
}

export default App;
