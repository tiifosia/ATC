import { useEffect, useMemo, useRef } from 'react';
import {
  airportCrossCoord,
  getSectorRunways,
  type Aircraft,
  type GroundSnapshot,
} from '../types/ground';

interface GroundControlPanelProps {
  snapshot: GroundSnapshot;
  onSelectAircraft: (id: string) => void;
  onAutoGate: (id: string) => void;
  onPushback: (id: string) => void;
  onTaxiRunway: (id: string, runway: string) => void;
  onCrossRunway: (id: string) => void;
  onTakeoff: (id: string) => void;
  onToggleHold: (id: string) => void;
}

function formatClock(sec: number): string {
  const total = Math.floor(sec);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function actionPriority(ac: Aircraft): number {
  if (ac.incursionActive || ac.conflictLevel === 'conflict') return 0;
  if (ac.phase === 'HOLD_SHORT_CROSS' || ac.phase === 'HOLD_SHORT_DEP') return 1;
  if (ac.phase === 'WAIT_GATE' || ac.phase === 'WAIT_TAXI_OUT') return 2;
  if (ac.phase === 'REQ_PUSHBACK') return 3;
  if (ac.phase === 'LANDING_ROLL' || ac.phase === 'LINEUP_TAKEOFF') return 4;
  return 5;
}

function needsAttention(ac: Aircraft): boolean {
  return (
    ac.phase === 'WAIT_GATE' ||
    ac.phase === 'HOLD_SHORT_CROSS' ||
    ac.phase === 'REQ_PUSHBACK' ||
    ac.phase === 'WAIT_TAXI_OUT' ||
    ac.phase === 'HOLD_SHORT_DEP'
  );
}

interface QuickAction {
  label: string;
  tone: 'arr' | 'dep' | 'warn' | 'go' | 'hold';
  run: () => void;
}

export function GroundControlPanel({
  snapshot,
  onSelectAircraft,
  onAutoGate,
  onPushback,
  onTaxiRunway,
  onCrossRunway,
  onTakeoff,
  onToggleHold,
}: GroundControlPanelProps) {
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const sortedStrips = useMemo(() => {
    return [...snapshot.aircraft].sort((a, b) => {
      const pa = actionPriority(a);
      const pb = actionPriority(b);
      if (pa !== pb) return pa - pb;
      return a.callsign.localeCompare(b.callsign);
    });
  }, [snapshot.aircraft]);

  const selected = useMemo(
    () => snapshot.aircraft.find((a) => a.id === snapshot.selectedAircraftId) ?? null,
    [snapshot.aircraft, snapshot.selectedAircraftId]
  );

  const depRunways = getSectorRunways(snapshot.flow, snapshot.sector).departureRunways;

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [snapshot.radioLog.length]);

  const getQuickAction = (ac: Aircraft): QuickAction | null => {
    if (ac.role === 'ARR' && ac.phase === 'WAIT_GATE') {
      return { label: 'AUTO GATE', tone: 'arr', run: () => onAutoGate(ac.id) };
    }
    if (ac.phase === 'HOLD_SHORT_CROSS') {
      return {
        label: `CROSS ${ac.holdShortRunwayLabel ?? 'RWY'}`,
        tone: 'warn',
        run: () => onCrossRunway(ac.id),
      };
    }
    if (ac.role === 'DEP' && ac.phase === 'REQ_PUSHBACK') {
      return { label: 'PUSHBACK', tone: 'dep', run: () => onPushback(ac.id) };
    }
    if (ac.role === 'DEP' && ac.phase === 'WAIT_TAXI_OUT') {
      const bestDep =
        depRunways.length === 1
          ? depRunways[0]
          : airportCrossCoord(ac.x, ac.y) >= 0
            ? depRunways[0]
            : depRunways[1];
      return {
        label: `TAXI ${bestDep}`,
        tone: 'dep',
        run: () => onTaxiRunway(ac.id, bestDep),
      };
    }
    if (ac.role === 'DEP' && ac.phase === 'HOLD_SHORT_DEP') {
      return { label: 'TAKEOFF', tone: 'go', run: () => onTakeoff(ac.id) };
    }
    if (
      ac.manualHold &&
      (ac.phase === 'TAXI_IN' || ac.phase === 'TAXI_OUT' || ac.phase === 'VACATING')
    ) {
      return { label: 'CONTINUE', tone: 'go', run: () => onToggleHold(ac.id) };
    }
    if (
      ac.conflictLevel !== 'none' &&
      (ac.phase === 'TAXI_IN' || ac.phase === 'TAXI_OUT' || ac.phase === 'VACATING')
    ) {
      return { label: 'HOLD', tone: 'hold', run: () => onToggleHold(ac.id) };
    }
    return null;
  };

  const canAutoGate =
    selected?.role === 'ARR' &&
    (selected.phase === 'WAIT_GATE' ||
      selected.phase === 'TAXI_IN' ||
      selected.phase === 'HOLD_SHORT_CROSS');
  const canPushback = selected?.role === 'DEP' && selected.phase === 'REQ_PUSHBACK';
  const canTaxiDep =
    selected?.role === 'DEP' &&
    (selected.phase === 'WAIT_TAXI_OUT' || selected.phase === 'TAXI_OUT');
  const canCross = selected?.phase === 'HOLD_SHORT_CROSS';
  const canTakeoff = selected?.role === 'DEP' && selected.phase === 'HOLD_SHORT_DEP';
  const canHoldToggle =
    selected !== null &&
    (selected.phase === 'TAXI_IN' ||
      selected.phase === 'TAXI_OUT' ||
      selected.phase === 'VACATING');

  return (
    <>
      {/* Right Flight Strip Panel */}
      <aside className="hud-panel gc-strip-panel" aria-label="Flight Strips">
        <div className="gc-panel-header">
          <span>FLIGHT STRIPS</span>
          <span className="gc-count">{sortedStrips.length}</span>
        </div>
        <div className="gc-strip-list">
          {sortedStrips.length === 0 && (
            <div className="gc-empty">NO ACTIVE TRAFFIC</div>
          )}
          {sortedStrips.map((ac) => {
            const isSel = ac.id === snapshot.selectedAircraftId;
            const alert = ac.incursionActive || ac.conflictLevel === 'conflict';
            const awaiting = needsAttention(ac);
            const qa = getQuickAction(ac);
            return (
              <div
                key={ac.id}
                role="button"
                tabIndex={0}
                className={`gc-strip ${ac.role === 'ARR' ? 'is-arr' : 'is-dep'} ${
                  isSel ? 'is-selected' : ''
                } ${alert ? 'is-alert' : ''}`}
                onClick={() => onSelectAircraft(ac.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectAircraft(ac.id);
                  }
                }}
              >
                <div className="gc-strip-row">
                  <div className="gc-strip-main">
                    <div className="gc-strip-top">
                      <span className="gc-strip-cs">{ac.callsign}</span>
                      <span className="gc-strip-role">{ac.role}</span>
                      <span className="gc-strip-type">{ac.aircraftType}</span>
                    </div>
                    <div className="gc-strip-bottom">
                      <span className="gc-strip-route">
                        {ac.role === 'ARR'
                          ? `${ac.assignedRunway} → ${ac.assignedStandRef ?? 'GATE?'}`
                          : `${ac.assignedStandRef ?? 'TAXI'} → ${ac.assignedRunway}`}
                      </span>
                      <span
                        className={`gc-badge ${
                          alert
                            ? 'badge-alert'
                            : awaiting
                              ? 'badge-warn'
                              : ac.yieldingToTraffic && ac.speedMps < 1.5
                                ? 'badge-yield'
                                : 'badge-ok'
                        }`}
                      >
                        {ac.statusBadge}
                      </span>
                    </div>
                  </div>
                  {qa && (
                    <button
                      type="button"
                      className={`gc-qa-btn qa-${qa.tone}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectAircraft(ac.id);
                        qa.run();
                      }}
                    >
                      {qa.label}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </aside>

      {/* Bottom Dock: Command Bar + Radio Log */}
      <section className="gc-bottom-dock" aria-label="Ground Control Command Deck">
        <div className="hud-panel gc-cmd-panel">
          <div className="gc-cmd-header">
            {selected ? (
              <>
                <span
                  className={`gc-cmd-role ${selected.role === 'ARR' ? 'is-arr' : 'is-dep'}`}
                >
                  {selected.role}
                </span>
                <span className="gc-cmd-cs">{selected.callsign}</span>
                <span className="gc-cmd-meta">{selected.aircraftType}</span>
                <span className="gc-cmd-badge">{selected.statusBadge}</span>
                <span className="gc-cmd-spd">
                  {Math.round(selected.speedMps * 1.94384)} KT
                </span>
              </>
            ) : (
              <span className="gc-cmd-placeholder">SELECT AN AIRCRAFT</span>
            )}
          </div>

          <div className="gc-cmd-actions">
            <button
              type="button"
              className="gc-btn gc-btn-arr"
              disabled={!canAutoGate}
              onClick={() => selected && onAutoGate(selected.id)}
            >
              AUTO GATE
            </button>
            <button
              type="button"
              className="gc-btn gc-btn-dep"
              disabled={!canPushback}
              onClick={() => selected && onPushback(selected.id)}
            >
              PUSHBACK
            </button>
            {depRunways.map((rwy) => (
              <button
                key={rwy}
                type="button"
                className="gc-btn gc-btn-dep"
                disabled={!canTaxiDep}
                onClick={() => selected && onTaxiRunway(selected.id, rwy)}
              >
                TAXI {rwy}
              </button>
            ))}
            <button
              type="button"
              className="gc-btn gc-btn-warn"
              disabled={!canCross}
              onClick={() => selected && onCrossRunway(selected.id)}
            >
              CROSS {selected?.holdShortRunwayLabel ?? 'RWY'}
            </button>
            <button
              type="button"
              className="gc-btn gc-btn-go"
              disabled={!canTakeoff}
              onClick={() => selected && onTakeoff(selected.id)}
            >
              CLEARED TAKEOFF
            </button>
            <button
              type="button"
              className={`gc-btn ${selected?.manualHold ? 'gc-btn-go' : 'gc-btn-hold'}`}
              disabled={!canHoldToggle}
              onClick={() => selected && onToggleHold(selected.id)}
            >
              {selected?.manualHold ? 'CONTINUE' : 'HOLD'}
            </button>
          </div>

          {selected?.role === 'ARR' && selected.phase === 'WAIT_GATE' && (
            <div className="gc-cmd-hint">
              Click any highlighted empty gate on map, or press AUTO GATE
            </div>
          )}
        </div>

        <div className="hud-panel gc-radio-panel" aria-label="Radio Log">
          <div className="gc-panel-header">
            <span>RADIO LOG</span>
            <span className="gc-count">{formatClock(snapshot.stats.simTimeSec)}</span>
          </div>
          <div className="gc-radio-list">
            {snapshot.radioLog.map((entry) => (
              <div
                key={entry.id}
                className={`gc-radio-line speaker-${entry.speaker.toLowerCase()}`}
              >
                <span className="gc-radio-time">{formatClock(entry.simTimeSec)}</span>
                <span className="gc-radio-tag">
                  {entry.speaker === 'ALERT'
                    ? 'ALERT'
                    : entry.callsign ?? entry.speaker}
                </span>
                <span className="gc-radio-msg">{entry.message}</span>
              </div>
            ))}
            <div ref={logEndRef} />
          </div>
        </div>
      </section>
    </>
  );
}
