// src/app/pages/tipping-ladder/page.jsx

'use client';

import { useState, useEffect } from 'react';
import { useAppContext } from '@/app/context/AppContext';
import useRoundOptions from '@/app/hooks/useRoundOptions';
import { USER_NAMES, CURRENT_YEAR } from '@/app/lib/constants';
import ScoreboardHeader from '@/app/components/ScoreboardHeader';
import useIsMobile from '@/app/hooks/useIsMobile';

export default function TippingLadderPage() {
  const { currentRound, selectedYear } = useAppContext();
  const roundNumbers = useRoundOptions();
  const [selectedRound, setSelectedRound] = useState(null);
  const [userChangedRound, setUserChangedRound] = useState(false);
  const [ladderData, setLadderData] = useState([]);
  const [roundResults, setRoundResults] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [isLive, setIsLive] = useState(false);

  // undefined until mounted (keeps SSR markup stable), then true/false — once
  // known we only mount the matching table instead of both.
  const isMobile = useIsMobile();
  const showMobile = isMobile !== false;
  const showDesktop = isMobile !== true;

  // Sync selected round when currentRound loads (unless user manually changed it)
  useEffect(() => {
    if (currentRound !== null && !userChangedRound) {
      setSelectedRound(currentRound);
    }
  }, [currentRound]);

  // A season with no Opening Round has no round 0 to sit on (e.g. after
  // switching from a season that has one).
  useEffect(() => {
    if (selectedRound === 0 && roundNumbers[0] > 0) setSelectedRound(roundNumbers[0]);
  }, [selectedRound, roundNumbers]);

  // Load tipping ladder data when round or year changes
  useEffect(() => {
    if (selectedRound !== undefined && selectedRound !== null) {
      loadTippingLadder(selectedRound);
    }
  }, [selectedRound, selectedYear]);

  // Auto-refresh while a round is live so the ladder stays current as games
  // play — but pause the poll when the tab is hidden (no point recomputing the
  // ladder + hitting the AFL API for a backgrounded tab), and refetch
  // immediately when it becomes visible again so it's never stale on return.
  useEffect(() => {
    if (!isLive || selectedRound === undefined || selectedRound === null) return;
    let interval = null;
    const tick = () => loadTippingLadder(selectedRound, { silent: true });
    const start = () => { if (!interval) interval = setInterval(tick, 60000); };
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
  }, [isLive, selectedRound, selectedYear]);

  const loadTippingLadder = async (round, { silent = false } = {}) => {
    try {
      if (!silent) setLoading(true);
      setError(null);

      console.log(`Loading tipping ladder data for round ${round}`);

      // Use consolidated API for much faster loading
      const response = await fetch(`/api/consolidated-tipping-ladder?upToRound=${Math.min(round, 24)}&year=${selectedYear}`);
      
      if (!response.ok) {
        throw new Error(`Failed to load tipping ladder: ${response.status}`);
      }

      const data = await response.json();
      
      // Transform data to match existing UI format
      const transformedLadder = data.ladder.map(user => ({
        userId: user.userId,
        userName: user.userName,
        yearCorrectTips: user.correctTips,
        yearTotalDCCount: user.totalDCCount,
        yearCorrectDCCount: user.correctDCCount,
        yearWrongDCCount: user.wrongDCCount,
        yearNetDCScore: user.netDCScore,
        roundCorrectTips: data.roundResults[round]?.[user.userId]?.correctTips || 0,
        roundTotalDCCount: 0, // Not calculated separately per round in new API
        roundCorrectDCCount: 0,
        roundWrongDCCount: 0,
        roundNetDCScore: data.roundResults[round]?.[user.userId]?.deadCertScore || 0
      }));
      
      setLadderData(transformedLadder);
      setRoundResults(data.roundResults);
      setIsLive(Boolean(data.live));
      const formatDate = (d) => new Date(d).toLocaleString('en-AU', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
      setLastUpdated(data.cached ?
        `Cached: ${formatDate(data.cachedAt)}` :
        formatDate(new Date())
      );

      console.log(`Loaded tipping ladder (${data.cached ? 'cached' : 'fresh'}) with ${data.ladder.length} users`);

    } catch (err) {
      console.error('Error loading tipping ladder:', err);
      setError(err.message);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const handleRoundChange = (e) => {
    setSelectedRound(Number(e.target.value));
    setUserChangedRound(true);
  };

  const formatRoundName = (round) => {
    if (round === 0) return "Opening Round";
    return `Round ${round}`;
  };

  if (loading) {
    return (
      <div className="p-4 sm:p-6">
        <div className="flex items-center justify-center min-h-64">
          <div className="text-center">
            <div className="animate-spin h-8 w-8 border-4 border-blue-500 rounded-full border-t-transparent mx-auto mb-4"></div>
            <div className="text-lg font-medium">Loading tipping ladder...</div>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 sm:p-6">
        <div className="bg-red-50 border border-red-300 rounded-lg p-4">
          <h3 className="font-bold text-lg mb-2 text-red-800">Error Loading Tipping Ladder</h3>
          <p className="text-red-700">{error}</p>
          <button 
            onClick={() => loadTippingLadder(selectedRound)}
            className="mt-4 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6">
      {/* Header */}
      <ScoreboardHeader
        eyebrow={`Season standings ${isLive ? 'including' : 'after'} ${formatRoundName(selectedRound)}`}
        title={
          <span className="inline-flex items-center gap-3">
            Tipping Ladder {selectedYear}
            {isLive && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/20 px-2.5 py-1 text-xs font-semibold text-red-300">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-75"></span>
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500"></span>
                </span>
                LIVE
              </span>
            )}
          </span>
        }
      >
        <select
          id="round-select"
          value={selectedRound ?? roundNumbers[0]}
          onChange={handleRoundChange}
          className="dz-select-dark"
        >
          {roundNumbers.map((i) => (
            <option key={i} value={i}>
              {formatRoundName(i)}
            </option>
          ))}
        </select>
        {lastUpdated && (
          <span className="text-[11px] text-slate-400">
            {isLive ? 'Updating live · ' : ''}Last updated: {lastUpdated.toLocaleString()}
          </span>
        )}
      </ScoreboardHeader>

      {/* Desktop Ladder Table */}
      {showDesktop && (
      <div className="hidden md:block">
        <div className="dz-surface overflow-hidden">
          <div className="overflow-x-auto">
            <table className="dz-table">
              <thead>
                <tr>
                  <th className="!text-center">Pos</th>
                  <th>Tipper</th>
                  <th className="!text-center !bg-blue-50/70 !text-blue-700">Season Tips</th>
                  {selectedRound > 0 && (
                    <th className="!text-center !bg-blue-50/70 !text-blue-700">Round {selectedRound} Tips</th>
                  )}
                  <th className="!text-center !bg-orange-50/70 !text-orange-700">Season DCs</th>
                  {selectedRound > 0 && (
                    <th className="!text-center !bg-orange-50/70 !text-orange-700">Round DCs</th>
                  )}
                  <th className="!text-center !bg-orange-50/70 !text-orange-700">Season Correct</th>
                  <th className="!text-center !bg-orange-50/70 !text-orange-700">Season Wrong</th>
                  <th className="!text-center !bg-orange-50/70 !text-orange-700">Season Net</th>
                </tr>
              </thead>
              <tbody>
                {ladderData.map((tipper, index) => {
                  const isLeader = index === 0;
                  const isTop3 = index < 3;

                  return (
                    <tr
                      key={tipper.userId}
                      className={isLeader ? 'bg-amber-50/60' : isTop3 ? 'bg-emerald-50/50' : ''}
                    >
                      <td className="!text-center">
                        <div className={`flex items-center justify-center gap-1.5 font-bold ${
                          isLeader ? 'text-amber-600' : isTop3 ? 'text-emerald-700' : 'text-slate-900'
                        }`}>
                          {index + 1}
                          {isLeader && <span className="text-base">👑</span>}
                          {index === 1 && <span className="text-base">🥈</span>}
                          {index === 2 && <span className="text-base">🥉</span>}
                        </div>
                      </td>
                      <td className="font-medium text-slate-900">{tipper.userName}</td>
                      <td className="!text-center font-bold text-slate-900 bg-blue-50/50">{tipper.yearCorrectTips}</td>
                      {selectedRound > 0 && (
                        <td className="!text-center bg-blue-50/50">{tipper.roundCorrectTips}</td>
                      )}
                      <td className="!text-center bg-orange-50/40">{tipper.yearTotalDCCount}</td>
                      {selectedRound > 0 && (
                        <td className="!text-center bg-orange-50/40">{tipper.roundTotalDCCount}</td>
                      )}
                      <td className="!text-center font-medium text-emerald-600 bg-orange-50/40">{tipper.yearCorrectDCCount}</td>
                      <td className="!text-center font-medium text-red-600 bg-orange-50/40">{tipper.yearWrongDCCount}</td>
                      <td className="!text-center bg-orange-50/40">
                        <span className={`font-semibold ${
                          tipper.yearNetDCScore > 0 ? 'text-emerald-600' :
                          tipper.yearNetDCScore < 0 ? 'text-red-600' : 'text-slate-500'
                        }`}>
                          {tipper.yearNetDCScore > 0 ? '+' : ''}{tipper.yearNetDCScore}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      )}

      {/* Mobile Ladder Cards */}
      {showMobile && (
      <div className="block md:hidden space-y-3">
        {ladderData.map((tipper, index) => {
          const isLeader = index === 0;
          const isTop3 = index < 3;
          
          return (
            <div
              key={tipper.userId}
              className={`rounded-2xl border p-4 shadow-sm ${
                isLeader ? 'bg-amber-50 border-amber-200' :
                isTop3 ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-slate-200'
              }`}
            >
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-3">
                  <div className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold ${
                    isLeader ? 'bg-yellow-500 text-white' : 
                    isTop3 ? 'bg-green-500 text-white' : 'bg-gray-100 text-gray-600'
                  }`}>
                    {index + 1}
                    {isLeader && <span className="ml-1">👑</span>}
                  </div>
                  <div>
                    <div className="font-medium text-gray-900">{tipper.userName}</div>
                    <div className="text-sm text-gray-500">
                      Season: {tipper.yearCorrectTips} tips{selectedRound > 0 ? ` • Round: ${tipper.roundCorrectTips}` : ''}
                    </div>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-lg font-bold text-gray-900">{tipper.yearCorrectTips}</div>
                  <div className="text-sm text-gray-500">
                    {tipper.yearTotalDCCount} DCs
                  </div>
                </div>
              </div>
              
              <div className="grid grid-cols-2 gap-4 text-center text-sm mb-3">
                <div className="bg-blue-50 p-3 rounded">
                  <div className="text-blue-700 font-medium">Season Tips</div>
                  <div className="font-bold text-lg text-blue-900">{tipper.yearCorrectTips}</div>
                </div>
                {selectedRound > 0 && (
                  <div className="bg-blue-50 p-3 rounded">
                    <div className="text-blue-700 font-medium">Round {selectedRound} Tips</div>
                    <div className="font-bold text-lg text-blue-900">{tipper.roundCorrectTips}</div>
                  </div>
                )}
                {selectedRound === 0 && (
                  <div className="bg-orange-50 p-3 rounded">
                    <div className="text-orange-700 font-medium">Season DCs</div>
                    <div className="font-bold text-lg text-orange-900">{tipper.yearTotalDCCount}</div>
                  </div>
                )}
              </div>
              
              <div className="grid grid-cols-2 gap-4 text-center text-sm mb-3">
                <div className="bg-orange-50 p-3 rounded">
                  <div className="text-orange-700 font-medium">Season DCs</div>
                  <div className="font-medium text-orange-900">{tipper.yearTotalDCCount}</div>
                </div>
                {selectedRound > 0 && (
                  <div className="bg-orange-50 p-3 rounded">
                    <div className="text-orange-700 font-medium">Round DCs</div>
                    <div className="font-medium text-orange-900">{tipper.roundTotalDCCount}</div>
                  </div>
                )}
              </div>
              
              <div className="bg-orange-50 p-3 rounded">
                <div className="text-orange-700 font-medium text-center mb-2">Dead Cert Performance</div>
                <div className="grid grid-cols-3 gap-2 text-center text-xs">
                  <div>
                    <div className="text-orange-600">Season Correct</div>
                    <div className="font-medium text-green-600">{tipper.yearCorrectDCCount}</div>
                  </div>
                  <div>
                    <div className="text-orange-600">Season Wrong</div>
                    <div className="font-medium text-red-600">{tipper.yearWrongDCCount}</div>
                  </div>
                  <div>
                    <div className="text-orange-600">Season Net</div>
                    <div className={`font-medium ${
                      tipper.yearNetDCScore > 0 ? 'text-green-600' : 
                      tipper.yearNetDCScore < 0 ? 'text-red-600' : 'text-gray-600'
                    }`}>
                      {tipper.yearNetDCScore > 0 ? '+' : ''}{tipper.yearNetDCScore}
                    </div>
                  </div>
                </div>
              </div>
              
              {selectedRound > 0 && (
                <div className="mt-3 pt-3 border-t border-gray-200">
                  <div className="text-sm text-gray-600 text-center mb-2">
                    Round {selectedRound} Performance
                  </div>
                  <div className="grid grid-cols-5 gap-1 text-center text-xs">
                    <div>
                      <div className="text-gray-500">Tips</div>
                      <div className="font-medium">{tipper.roundCorrectTips}</div>
                    </div>
                    <div>
                      <div className="text-gray-500">DCs</div>
                      <div className="font-medium">{tipper.roundTotalDCCount}</div>
                    </div>
                    <div>
                      <div className="text-gray-500">✓</div>
                      <div className="font-medium text-green-600">{tipper.roundCorrectDCCount}</div>
                    </div>
                    <div>
                      <div className="text-gray-500">✗</div>
                      <div className="font-medium text-red-600">{tipper.roundWrongDCCount}</div>
                    </div>
                    <div>
                      <div className="text-gray-500">Net</div>
                      <div className={`font-medium ${
                        tipper.roundNetDCScore > 0 ? 'text-green-600' : 
                        tipper.roundNetDCScore < 0 ? 'text-red-600' : 'text-gray-600'
                      }`}>
                        {tipper.roundNetDCScore > 0 ? '+' : ''}{tipper.roundNetDCScore}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}

      {/* Scoring Rules Info */}
      <div className="mt-8 rounded-2xl border border-blue-200 bg-blue-50/70 p-4">
        <h3 className="text-blue-900 font-semibold mb-2">Tipping Scoring Rules</h3>
        <ul className="list-disc pl-5 text-blue-800 text-sm space-y-1">
          <li><strong>Correct Tips:</strong> 1 point per correct tip</li>
          <li><strong>Dead Cert Correct:</strong> +6 points (instead of +1)</li>
          <li><strong>Dead Cert Incorrect:</strong> -12 points (instead of 0)</li>
          <li><strong>Net DC Score:</strong> Total points gained/lost from Dead Certs</li>
          <li><strong>Finals:</strong> Tipping continues through all rounds including finals (Rounds 22-24)</li>
          <li>The ladder is sorted by Correct Tips, with Net DC Score as tiebreaker</li>
        </ul>
      </div>
    </div>
  );
}