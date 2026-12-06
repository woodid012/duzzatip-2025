'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import ScoreboardHeader from '@/app/components/ScoreboardHeader';
import { useUserContext } from '../layout';
import { USER_NAMES } from '@/app/lib/constants';
import { ROUNDS_PER_DRAFT, USERS_PER_DRAFT, TOTAL_PICKS } from '@/app/lib/draft_constants';
import { useAppContext } from '@/app/context/AppContext';
import { INJURIES as STATIC_INJURIES, INJURY_CONFIG, injuriesByPlayerName } from '@/app/lib/injuriesStatic';

// A status the config doesn't know (the scraper can grow new ones) still gets a badge.
const injuryCfg = (inj) => INJURY_CONFIG[inj?.status] || INJURY_CONFIG.WEEKS;

function InjuryBadge({ playerName, injuries }) {
  const inj = injuries[playerName];
  const cfg = inj ? injuryCfg(inj) : INJURY_CONFIG.HEALTHY;
  const label = inj ? `${cfg.label}: ${inj.detail}` : 'Fit';
  return (
    <span
      title={label}
      className={`inline-flex items-center gap-1 text-xs px-1 py-0.5 rounded border font-medium whitespace-nowrap ${cfg.badge}`}
    >
      <span className={`inline-block w-2 h-2 rounded-full ${cfg.dot}`} />
      {inj ? cfg.label : 'Fit'}
    </span>
  );
}

// Color palette for 8 users
const USER_COLORS = {
  1: 'bg-red-100 border-red-300',
  2: 'bg-blue-100 border-blue-300',
  3: 'bg-green-100 border-green-300',
  4: 'bg-yellow-100 border-yellow-300',
  5: 'bg-purple-100 border-purple-300',
  6: 'bg-pink-100 border-pink-300',
  7: 'bg-orange-100 border-orange-300',
  8: 'bg-teal-100 border-teal-300',
};

const USER_HEADER_COLORS = {
  1: 'bg-red-200',
  2: 'bg-blue-200',
  3: 'bg-green-200',
  4: 'bg-yellow-200',
  5: 'bg-purple-200',
  6: 'bg-pink-200',
  7: 'bg-orange-200',
  8: 'bg-teal-200',
};

export default function DraftPage() {
  const { selectedUserId, isAdminAuthenticated } = useUserContext();
  // Injuries: the live scraped list (this season's, from MongoDB) when there is
  // one, else the static fallback — which is itself empty outside its season.
  const { injuries: liveInjuries } = useAppContext();
  const INJURIES = useMemo(() => {
    const live = injuriesByPlayerName(liveInjuries);
    return Object.keys(live).length > 0 ? live : STATIC_INJURIES;
  }, [liveInjuries]);

  const [draftState, setDraftState] = useState(null);
  const [players, setPlayers] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Pick UI state
  const [teamFilter, setTeamFilter] = useState('');
  const [selectedPlayer, setSelectedPlayer] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  // Admin edit state
  const [editingPick, setEditingPick] = useState(null);
  const [editPlayerName, setEditPlayerName] = useState('');
  const [editTeamName, setEditTeamName] = useState('');
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(null);

  // Fetch draft state
  const fetchDraftState = useCallback(async () => {
    try {
      const res = await fetch('/api/draft');
      if (!res.ok) throw new Error('Failed to fetch draft state');
      const data = await res.json();
      setDraftState(data);
      setError(null);
    } catch (err) {
      console.error('Error fetching draft state:', err);
      setError('Failed to load draft data');
    }
  }, []);

  // Fetch players
  const fetchPlayers = useCallback(async () => {
    try {
      const res = await fetch('/api/players');
      if (!res.ok) throw new Error('Failed to fetch players');
      const data = await res.json();
      setPlayers(data);
    } catch (err) {
      console.error('Error fetching players:', err);
    }
  }, []);

  // Initial load
  useEffect(() => {
    Promise.all([fetchDraftState(), fetchPlayers()]).then(() => setLoading(false));
  }, [fetchDraftState, fetchPlayers]);

  // Poll for updates every 3 seconds while draft is in progress — but pause
  // the poll when the tab is hidden (no point hitting the API for a
  // backgrounded tab), and refetch immediately when it becomes visible again
  // so it's never stale on return. Mirrors the tipping-ladder page's pattern.
  useEffect(() => {
    if (draftState?.status !== 'in_progress') return;
    let interval = null;
    const tick = () => fetchDraftState();
    const start = () => { if (!interval) interval = setInterval(tick, 3000); };
    const stop = () => { if (interval) { clearInterval(interval); interval = null; } };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        stop();
      } else {
        tick();   // catch up immediately on return
        start();
      }
    };
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') start();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchDraftState, draftState?.status]);

  // Get picked player names for filtering
  const pickedPlayerNames = useMemo(() => new Set(
    (draftState?.picks || []).map(p => p.playerName.toLowerCase())
  ), [draftState?.picks]);

  // Flatten all players and filter available ones
  const allPlayers = useMemo(() => Object.entries(players).flatMap(([team, teamPlayers]) =>
    teamPlayers.map(p => ({ ...p, teamName: team }))
  ), [players]);

  const availablePlayers = useMemo(() => allPlayers.filter(
    p => !pickedPlayerNames.has(p.name.toLowerCase())
  ), [allPlayers, pickedPlayerNames]);

  // Filter by team
  const filteredPlayers = useMemo(() => availablePlayers
    .filter(p => !teamFilter || p.teamName === teamFilter)
    .sort((a, b) => a.name.localeCompare(b.name)), [availablePlayers, teamFilter]);

  const teams = Object.keys(players).sort();

  // Determine if it's current user's turn
  const isMyTurn =
    draftState?.status !== 'completed' &&
    draftState?.nextPick &&
    selectedUserId &&
    selectedUserId !== 'admin' &&
    draftState.nextPick.userId === parseInt(selectedUserId);

  const isAdmin = selectedUserId === 'admin' && isAdminAuthenticated;

  // Submit a pick
  const handleSubmitPick = async () => {
    if (!selectedPlayer || submitting) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: parseInt(selectedUserId),
          playerName: selectedPlayer.name,
          teamName: selectedPlayer.teamName,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to submit pick');
      } else {
        setDraftState(data);
        setSelectedPlayer(null);
      }
    } catch (err) {
      alert('Failed to submit pick');
    } finally {
      setSubmitting(false);
    }
  };

  // Admin: delete pick and all subsequent
  const handleDeletePick = async (pickNumber) => {
    try {
      const res = await fetch('/api/draft', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', pickNumber }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to delete pick');
      } else {
        setDraftState(data);
        setShowDeleteConfirm(null);
      }
    } catch (err) {
      alert('Failed to delete pick');
    }
  };

  // Admin: edit pick
  const handleEditPick = async () => {
    if (!editingPick || !editPlayerName || !editTeamName) return;
    try {
      const res = await fetch('/api/draft', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'edit',
          pickNumber: editingPick.pickNumber,
          playerName: editPlayerName,
          teamName: editTeamName,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to edit pick');
      } else {
        setDraftState(data);
        setEditingPick(null);
        setEditPlayerName('');
        setEditTeamName('');
      }
    } catch (err) {
      alert('Failed to edit pick');
    }
  };

  // Admin: reset draft
  const handleResetDraft = async () => {
    try {
      const res = await fetch('/api/draft', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reset' }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to reset draft');
      } else {
        setDraftState(data);
        setShowResetConfirm(false);
      }
    } catch (err) {
      alert('Failed to reset draft');
    }
  };

  // Build the draft board grid data
  // Columns are ordered by DRAFT_ORDER, rows are rounds
  const boardData = useMemo(() => {
    if (!draftState) return [];
    const pickMap = {};
    draftState.picks.forEach(p => {
      pickMap[p.pickNumber] = p;
    });

    const board = [];
    const pickOrder = draftState.pickOrder || [];
    for (let round = 1; round <= ROUNDS_PER_DRAFT; round++) {
      const row = {};
      // Get the picks for this round in column order
      const roundPicks = pickOrder.filter(p => p.round === round);
      roundPicks.forEach(rp => {
        row[rp.userId] = {
          pickNumber: rp.pickNumber,
          pick: pickMap[rp.pickNumber] || null,
          isNext: rp.pickNumber === draftState.nextPickNumber,
        };
      });
      board.push({ round, picks: row });
    }
    return board;
  }, [draftState]);

  if (loading) {
    return (
      <div className="p-4">
        <div className="text-center text-slate-500">Loading draft...</div>
      </div>
    );
  }

  if (error && !draftState) {
    return (
      <div className="p-4">
        <div className="text-center text-red-500">{error}</div>
      </div>
    );
  }

  const currentRound = draftState?.nextPick?.round || (draftState?.status === 'completed' ? ROUNDS_PER_DRAFT : 1);
  const currentPickUser = draftState?.nextPick ? USER_NAMES[draftState.nextPick.userId] : null;

  const draftStatusLabel =
    draftState?.status === 'not_started' ? 'Not Started' :
    draftState?.status === 'in_progress' ? 'In Progress' :
    draftState?.status === 'completed' ? 'Complete' : 'Draft';

  return (
    <div className="p-2 md:p-4 space-y-4">
      <ScoreboardHeader eyebrow={draftStatusLabel} title="Draft" />

      {/* Status Banner */}
      <div className="bg-slate-800 text-white rounded-2xl p-3 md:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs uppercase tracking-wide text-slate-400 font-semibold">Player Draft</div>
            <div className="text-sm text-slate-300">
              {draftState?.status === 'not_started' && 'Draft has not started yet'}
              {draftState?.status === 'in_progress' && (
                <>
                  Round {currentRound} of {ROUNDS_PER_DRAFT} — Pick #{draftState.nextPickNumber} of {TOTAL_PICKS}
                </>
              )}
              {draftState?.status === 'completed' && 'Draft Complete!'}
            </div>
          </div>
          {draftState?.status !== 'completed' && currentPickUser && (
            <div className="text-right">
              <div className="text-xs text-slate-400">On the clock</div>
              <div className="text-sm md:text-base font-semibold text-emerald-400">{currentPickUser}</div>
            </div>
          )}
        </div>
      </div>

      {/* Pick UI — shown when it's the user's turn */}
      {isMyTurn && (
        <div className="bg-emerald-50 border-2 border-emerald-400 rounded-2xl p-3 md:p-4">
          <h2 className="text-base font-bold text-emerald-800 mb-2">
            Your pick! (#{draftState.nextPickNumber})
          </h2>
          <div className="flex flex-col md:flex-row gap-2 mb-3">
            {/* Team filter */}
            <select
              value={teamFilter}
              onChange={e => { setTeamFilter(e.target.value); setSelectedPlayer(null); }}
              className="dz-select text-sm md:w-48"
            >
              <option value="">All Teams</option>
              {teams.map(t => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>

            {/* Player dropdown */}
            <select
              value={selectedPlayer ? `${selectedPlayer.name}||${selectedPlayer.teamName}` : ''}
              onChange={e => {
                if (!e.target.value) { setSelectedPlayer(null); return; }
                const [name, team] = e.target.value.split('||');
                const player = filteredPlayers.find(p => p.name === name && p.teamName === team);
                setSelectedPlayer(player || null);
              }}
              className="dz-select text-sm flex-1 min-w-0"
            >
              <option value="">Select a player...</option>
              {filteredPlayers.map(p => {
                const inj = INJURIES[p.name];
                const injLabel = inj ? ` ⚠ ${injuryCfg(inj).label}` : ' ✓';
                return (
                  <option key={p.id || `${p.name}-${p.teamName}`} value={`${p.name}||${p.teamName}`}>
                    {p.name} ({p.teamName}){injLabel}
                  </option>
                );
              })}
            </select>

            {/* Injury warning for selected player */}
            {selectedPlayer && (
              <div className="flex items-center gap-2">
                <InjuryBadge playerName={selectedPlayer.name} injuries={INJURIES} />
                {INJURIES[selectedPlayer.name] && (
                  <span className="text-xs text-slate-600">{INJURIES[selectedPlayer.name].detail}</span>
                )}
              </div>
            )}

            {/* Submit button */}
            <button
              onClick={handleSubmitPick}
              disabled={!selectedPlayer || submitting}
              className="dz-btn-primary bg-emerald-600 hover:bg-emerald-700 text-sm disabled:opacity-40 disabled:cursor-not-allowed md:w-32"
            >
              {submitting ? 'Submitting...' : 'Submit Pick'}
            </button>
          </div>
        </div>
      )}

      {/* Admin Controls */}
      {isAdmin && (
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-amber-800">Admin Controls</h3>
            <button
              onClick={() => setShowResetConfirm(true)}
              className="px-3 py-1 bg-red-600 text-white rounded text-xs hover:bg-red-700"
            >
              Reset Draft
            </button>
          </div>
          <p className="text-xs text-amber-700 mt-1">Click any pick on the board to edit or delete it.</p>
        </div>
      )}

      {/* Reset Confirmation Modal */}
      {showResetConfirm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4">
          <div className="dz-surface p-6 w-full max-w-sm">
            <h3 className="text-lg font-bold mb-2">Reset Draft?</h3>
            <p className="text-sm text-slate-600 mb-4">This will delete ALL picks. This cannot be undone.</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowResetConfirm(false)}
                className="dz-btn-ghost text-sm"
              >
                Cancel
              </button>
              <button
                onClick={handleResetDraft}
                className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 text-sm"
              >
                Reset
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4">
          <div className="dz-surface p-6 w-full max-w-sm">
            <h3 className="text-lg font-bold mb-2">Delete Pick #{showDeleteConfirm}?</h3>
            <p className="text-sm text-slate-600 mb-4">
              This will also delete all picks after #{showDeleteConfirm}, since they may have been influenced by this pick.
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowDeleteConfirm(null)}
                className="dz-btn-ghost text-sm"
              >
                Cancel
              </button>
              <button
                onClick={() => handleDeletePick(showDeleteConfirm)}
                className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 text-sm"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Pick Modal */}
      {editingPick && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4">
          <div className="dz-surface p-6 w-full max-w-md">
            <h3 className="text-lg font-bold mb-2">Edit Pick #{editingPick.pickNumber}</h3>
            <p className="text-sm text-slate-600 mb-3">
              Current: {editingPick.playerName} ({editingPick.teamName})
            </p>
            <div className="space-y-2 mb-4">
              <select
                value={editTeamName}
                onChange={e => setEditTeamName(e.target.value)}
                className="dz-select w-full text-sm"
              >
                <option value="">Select Team</option>
                {teams.map(t => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
              <select
                value={editPlayerName}
                onChange={e => setEditPlayerName(e.target.value)}
                className="dz-select w-full text-sm"
              >
                <option value="">Select Player</option>
                {(editTeamName ? (players[editTeamName] || []) : allPlayers)
                  .filter(p => !pickedPlayerNames.has(p.name.toLowerCase()) || p.name === editingPick.playerName)
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map(p => {
                    const inj = INJURIES[p.name];
                    const injLabel = inj ? ` ⚠ ${injuryCfg(inj).label}` : ' ✓';
                    return (
                      <option key={p.id || p.name} value={p.name}>
                        {p.name} {!editTeamName ? `(${p.teamName})` : ''}{injLabel}
                      </option>
                    );
                  })}
              </select>
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setEditingPick(null);
                  setEditPlayerName('');
                  setEditTeamName('');
                }}
                className="dz-btn-ghost text-sm"
              >
                Cancel
              </button>
              <button
                onClick={handleEditPick}
                disabled={!editPlayerName || !editTeamName}
                className="dz-btn-primary text-sm disabled:opacity-50"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Draft Board */}
      <div className="overflow-x-auto">
        <table className="w-full text-xs md:text-sm border-collapse min-w-[700px]">
          <thead>
            <tr>
              <th className="p-1 md:p-2 bg-slate-100 border text-left w-12">Rd</th>
              {(draftState?.draftOrder || []).map(userId => (
                <th
                  key={userId}
                  className={`p-1 md:p-2 border text-center ${USER_HEADER_COLORS[userId]}`}
                >
                  <div className="truncate text-xs" title={USER_NAMES[userId]}>
                    {USER_NAMES[userId]}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {boardData.map(row => (
              <tr key={row.round}>
                <td className="p-1 md:p-2 bg-slate-50 border font-medium text-center">
                  {row.round}
                </td>
                {(draftState?.draftOrder || []).map(userId => {
                  const cell = row.picks[userId];
                  if (!cell) return <td key={userId} className="border p-1" />;

                  const pick = cell.pick;
                  const isNext = cell.isNext;
                  const cellClass = pick
                    ? `${USER_COLORS[userId]} border`
                    : isNext
                    ? 'bg-emerald-200 border-2 border-emerald-500 animate-pulse'
                    : 'bg-white border';

                  return (
                    <td
                      key={userId}
                      className={`p-1 md:p-2 ${cellClass} ${isAdmin && pick ? 'cursor-pointer hover:opacity-75' : ''}`}
                      onClick={() => {
                        if (isAdmin && pick) {
                          setEditingPick(pick);
                          setEditPlayerName(pick.playerName);
                          setEditTeamName(pick.teamName);
                        }
                      }}
                      onContextMenu={e => {
                        if (isAdmin && pick) {
                          e.preventDefault();
                          setShowDeleteConfirm(pick.pickNumber);
                        }
                      }}
                    >
                      {pick ? (
                        <div className="min-w-0">
                          <div className="font-medium truncate" title={pick.playerName}>
                            {pick.playerName}
                          </div>
                          <div className="text-slate-500 text-xs truncate">{pick.teamName}</div>
                          <div className="mt-0.5">
                            <InjuryBadge playerName={pick.playerName} injuries={INJURIES} />
                          </div>
                        </div>
                      ) : isNext ? (
                        <div className="text-center text-emerald-700 font-medium text-xs">
                          #{cell.pickNumber}
                        </div>
                      ) : (
                        <div className="text-center text-slate-300 text-xs">
                          #{cell.pickNumber}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {isAdmin && (
        <p className="text-xs text-slate-500">
          Admin: Click a pick to edit. Right-click a pick to delete it and all subsequent picks.
        </p>
      )}

      {/* Recent Picks */}
      {draftState?.picks?.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-bold mb-2">Recent Picks</h3>
          <div className="space-y-1 max-h-48 overflow-y-auto">
            {[...draftState.picks].reverse().slice(0, 20).map(pick => (
              <div
                key={pick.pickNumber}
                className={`flex items-center gap-2 text-xs p-1 rounded ${USER_COLORS[pick.userId]}`}
              >
                <span className="font-mono w-8 text-right shrink-0">#{pick.pickNumber}</span>
                <span className="font-medium min-w-0 truncate">{pick.playerName}</span>
                <span className="text-slate-500 shrink-0">({pick.teamName})</span>
                <InjuryBadge playerName={pick.playerName} injuries={INJURIES} />
                <span className="text-slate-400 ml-auto shrink-0">{USER_NAMES[pick.userId]}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Available Players count */}
      <div className="text-xs text-slate-500 mt-2">
        {availablePlayers.length} players available — {draftState?.picks?.length || 0} / {TOTAL_PICKS} picks made
      </div>
    </div>
  );
}
