// src/app/pages/ladder/page.jsx

'use client';

import { useState, useEffect, useMemo } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAppContext } from '@/app/context/AppContext';
import { USER_NAMES, TEAM_LOGOS } from '@/app/lib/constants';
import { calculateFinalsFixtures, getFinalsResults } from '@/app/lib/finals_utils';
import { useUserContext } from '../layout';
import ScoreboardHeader from '@/app/components/ScoreboardHeader';
import useIsMobile from '@/app/hooks/useIsMobile';
import useRoundOptions from '@/app/hooks/useRoundOptions';
import { firstRoundNumber } from '@/app/lib/roundOptions';

export default function LadderConsolidatedPage() {
  const { currentRound, selectedYear, fixtures } = useAppContext();
  const { authedUserId, isAdminAuthenticated } = useUserContext();
  const isLoggedIn = isAdminAuthenticated || authedUserId !== null;

  // Public visitors are locked to the live/last started round.
  const publicRound = useMemo(() => {
    if (!fixtures || fixtures.length === 0) return currentRound ?? 0;
    const now = Date.now();
    const started = fixtures.filter((f) => new Date(f.DateUtc).getTime() <= now);
    if (started.length === 0) return firstRoundNumber(fixtures);
    return Math.max(...started.map((f) => Number(f.RoundNumber)));
  }, [fixtures, currentRound]);
  const roundNumbers = useRoundOptions();
  const [selectedRound, setSelectedRound] = useState(null);
  const [userChangedRound, setUserChangedRound] = useState(false);
  const [ladderData, setLadderData] = useState([]);
  const [roundResults, setRoundResults] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [finalsStandings, setFinalsStandings] = useState([]);
  const [savingStandings, setSavingStandings] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState('');

  // Track the previous year so we can detect year changes
  const [prevYear, setPrevYear] = useState(selectedYear);

  // undefined until mounted (keeps SSR markup stable), then true/false — once
  // known we only mount the matching table instead of both.
  const isMobile = useIsMobile();
  const showMobile = isMobile !== false;
  const showDesktop = isMobile !== true;

  // Sync selected round when currentRound loads or year changes
  useEffect(() => {
    if (!isLoggedIn) return; // public visitors are pinned below
    if (selectedYear !== prevYear) {
      setPrevYear(selectedYear);
      setUserChangedRound(false);
      if (currentRound !== null) {
        setSelectedRound(currentRound);
      }
    } else if (currentRound !== null && !userChangedRound) {
      setSelectedRound(currentRound);
    }
  }, [currentRound, selectedYear, prevYear, isLoggedIn]);

  // Public visitors: pin to the live/last round.
  useEffect(() => {
    if (isLoggedIn) return;
    if (selectedRound !== publicRound) setSelectedRound(publicRound);
  }, [isLoggedIn, publicRound, selectedRound]);

  // A season with no Opening Round has no round 0 to sit on (e.g. after
  // switching from a season that has one).
  useEffect(() => {
    if (selectedRound === 0 && roundNumbers[0] > 0) setSelectedRound(roundNumbers[0]);
  }, [selectedRound, roundNumbers]);

  // Calculate finals standings when viewing round 21+
  useEffect(() => {
    if (selectedRound < 21 || ladderData.length < 8) {
      setFinalsStandings([]);
      return;
    }

    async function buildFinalsStandings() {
      try {
        const standings = [];

        // Positions 5-8: non-finalists in reverse ladder order (8th gets 1st pick)
        for (let pos = 8; pos >= 5; pos--) {
          const team = ladderData[pos - 1];
          if (team) {
            standings.push({
              pick: standings.length + 1,
              team: team.userName,
              userId: team.userId,
              finished: `${pos}th`,
            });
          }
        }

        // Fetch all three rounds' results in parallel
        const [sfResults, prelimResults, gfResults] = await Promise.all([
          getFinalsResults(22, selectedYear),
          getFinalsResults(23, selectedYear),
          getFinalsResults(24, selectedYear),
        ]);

        // Fetch fixtures in parallel (only where results exist)
        const [sfFixtures, pfFixtures, gfFixtures] = await Promise.all([
          sfResults && Object.keys(sfResults).length > 0 ? calculateFinalsFixtures(22, selectedYear) : Promise.resolve([]),
          prelimResults && Object.keys(prelimResults).length > 0 ? calculateFinalsFixtures(23, selectedYear) : Promise.resolve([]),
          gfResults && Object.keys(gfResults).length > 0 ? calculateFinalsFixtures(24, selectedYear) : Promise.resolve([]),
        ]);

        // Process SF results (round 22)
        let sf1Result = null;
        let sf2Result = null;
        if (sfFixtures.length >= 2) {
          const homeScore0 = sfFixtures[0].home !== 'TBD' ? (sfResults[sfFixtures[0].home]?.totalScore || 0) : 0;
          const awayScore0 = sfFixtures[0].away !== 'TBD' ? (sfResults[sfFixtures[0].away]?.totalScore || 0) : 0;
          const homeScore1 = sfFixtures[1].home !== 'TBD' ? (sfResults[sfFixtures[1].home]?.totalScore || 0) : 0;
          const awayScore1 = sfFixtures[1].away !== 'TBD' ? (sfResults[sfFixtures[1].away]?.totalScore || 0) : 0;

          if (homeScore0 > 0 || awayScore0 > 0) {
            sf1Result = {
              winner: homeScore0 > awayScore0 ? sfFixtures[0].home : sfFixtures[0].away,
              loser: homeScore0 > awayScore0 ? sfFixtures[0].away : sfFixtures[0].home,
            };
          }
          if (homeScore1 > 0 || awayScore1 > 0) {
            sf2Result = {
              winner: homeScore1 > awayScore1 ? sfFixtures[1].home : sfFixtures[1].away,
              loser: homeScore1 > awayScore1 ? sfFixtures[1].away : sfFixtures[1].home,
            };
          }
        }

        if (sf2Result) {
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[sf2Result.loser] || 'Unknown',
            userId: sf2Result.loser,
            finished: 'SF Loser',
          });
        }

        // Process PF results (round 23)
        let pfResult = null;
        if (pfFixtures.length >= 1 && !pfFixtures[0].pending) {
          const homeScore = pfFixtures[0].home !== 'TBD' ? (prelimResults[pfFixtures[0].home]?.totalScore || 0) : 0;
          const awayScore = pfFixtures[0].away !== 'TBD' ? (prelimResults[pfFixtures[0].away]?.totalScore || 0) : 0;
          if (homeScore > 0 || awayScore > 0) {
            pfResult = {
              winner: homeScore > awayScore ? pfFixtures[0].home : pfFixtures[0].away,
              loser: homeScore > awayScore ? pfFixtures[0].away : pfFixtures[0].home,
            };
          }
        }

        if (pfResult) {
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[pfResult.loser] || 'Unknown',
            userId: pfResult.loser,
            finished: 'PF Loser',
          });
        }

        // Process GF results (round 24)
        let gfResult = null;
        if (gfFixtures.length >= 1 && !gfFixtures[0].pending) {
          const homeScore = gfFixtures[0].home !== 'TBD' ? (gfResults[gfFixtures[0].home]?.totalScore || 0) : 0;
          const awayScore = gfFixtures[0].away !== 'TBD' ? (gfResults[gfFixtures[0].away]?.totalScore || 0) : 0;
          if (homeScore > 0 || awayScore > 0) {
            gfResult = {
              winner: homeScore > awayScore ? gfFixtures[0].home : gfFixtures[0].away,
              loser: homeScore > awayScore ? gfFixtures[0].away : gfFixtures[0].home,
            };
          }
        }

        // Positions 1-2: GF result or TBD grand finalists
        if (gfResult) {
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[gfResult.loser] || 'Unknown',
            userId: gfResult.loser,
            finished: 'Runner Up',
          });
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[gfResult.winner] || 'Unknown',
            userId: gfResult.winner,
            finished: 'Champion',
          });
        } else if (sf1Result && pfResult) {
          // We know both grand finalists but no result yet
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[sf1Result.winner] || 'Unknown',
            userId: sf1Result.winner,
            finished: 'Grand Finalist (TBD)',
          });
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[pfResult.winner] || 'Unknown',
            userId: pfResult.winner,
            finished: 'Grand Finalist (TBD)',
          });
        } else if (sf1Result) {
          // Only SF1 winner known for GF so far
          standings.push({
            pick: standings.length + 1,
            team: USER_NAMES[sf1Result.winner] || 'Unknown',
            userId: sf1Result.winner,
            finished: 'Grand Finalist (TBD)',
          });
        }

        setFinalsStandings(standings);
      } catch (err) {
        console.error('Error building finals standings:', err);
        setFinalsStandings([]);
      }
    }

    buildFinalsStandings();
  }, [selectedRound, ladderData, selectedYear]);

  // Load ladder data when round changes
  useEffect(() => {
    if (selectedRound !== undefined && selectedRound !== null) {
      loadLadderData(selectedRound);
    }
  }, [selectedRound, selectedYear]);

  const loadLadderData = async (round) => {
    try {
      setLoading(true);
      setError(null);

      console.log(`Loading ladder data for round ${round}`);

      // Get ladder from our new simple API
      const ladderResponse = await fetch(`/api/simple-ladder?round=${round}&year=${selectedYear}`);
      if (!ladderResponse.ok) {
        throw new Error('Failed to load ladder data');
      }

      const ladderResult = await ladderResponse.json();
      setLadderData(ladderResult.ladder || []);
      setLastUpdated(ladderResult.lastUpdated ? new Date(ladderResult.lastUpdated) : null);

      // If we loaded round 0 but there's real data for later rounds, jump to that round
      if (round === 0 && ladderResult.upToRound > 0 && !userChangedRound) {
        setSelectedRound(ladderResult.upToRound);
        return;
      }

    } catch (err) {
      console.error('Error loading ladder data:', err);
      setError(err.message);
    } finally {
      setLoading(false);
    }

    // Fetch round results in the background (slow API — don't block the main ladder render)
    if (round > 0) {
      try {
        const roundResultsResponse = await fetch(`/api/consolidated-round-results?round=${round}&year=${selectedYear}`);
        if (roundResultsResponse.ok) {
          const data = await roundResultsResponse.json();
          setRoundResults(data.results || {});
        }
      } catch (err) {
        console.warn('Could not load round results:', err.message);
      }
    }
  };

  const handleRoundChange = (e) => {
    setSelectedRound(Number(e.target.value));
    setUserChangedRound(true);
  };

  // Force-rebuild the ladder. The ladder reads the `simple_round_results`
  // snapshot, which a results-page refresh does NOT touch — so this POSTs
  // refreshAll to re-pull every round from the live consolidated results and
  // overwrite the snapshot, then reloads the table.
  const handleForceRefresh = async () => {
    try {
      setRefreshing(true);
      setRefreshMsg('');
      const res = await fetch('/api/simple-ladder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshAll: true, year: selectedYear }),
      });
      if (!res.ok) throw new Error('Refresh failed');
      await loadLadderData(selectedRound);
      setRefreshMsg('Ladder refreshed');
      setTimeout(() => setRefreshMsg(''), 3000);
    } catch (err) {
      setRefreshMsg(`Error: ${err.message}`);
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveStandings = async () => {
    if (finalsStandings.length !== 8) return;
    try {
      setSavingStandings(true);
      setSaveMessage('');
      const res = await fetch('/api/final-standings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          standings: finalsStandings,
          year: selectedYear,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveMessage(`Error: ${data.error}`);
      } else {
        setSaveMessage('Draft order saved!');
        setTimeout(() => setSaveMessage(''), 3000);
      }
    } catch (err) {
      setSaveMessage(`Error: ${err.message}`);
    } finally {
      setSavingStandings(false);
    }
  };

  const formatTimeAgo = (date) => {
    const now = new Date();
    const diffMs = now - date;
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin} min ago`;
    const diffHrs = Math.floor(diffMin / 60);
    if (diffHrs < 24) return `${diffHrs}h ago`;
    return date.toLocaleDateString('en-AU', { day: '2-digit', month: '2-digit', year: 'numeric' });
  };

  const formatRoundName = (round) => {
    if (round === 0) return "Opening Round";
    if (round >= 22 && round <= 24) {
      if (round === 22) return 'Qualifying Finals';
      if (round === 23) return 'Preliminary Final';
      if (round === 24) return 'Grand Final';
    }
    return `Round ${round}`;
  };

  const getTeamCurrentRoundResult = (userId) => {
    const result = roundResults[userId];
    if (!result) return null;
    
    return {
      matchResult: result.matchResult,
      opponent: result.opponent,
      score: result.totalScore,
      opponentScore: result.opponentScore,
      isHome: result.isHome,
      hasStar: result.hasStar,
      hasCrab: result.hasCrab
    };
  };

  if (loading) {
    return (
      <div className="p-4 sm:p-6">
        {/* Skeleton header */}
        <div className="flex justify-between items-center mb-6">
          <div>
            <div className="h-7 w-40 bg-gray-200 rounded animate-pulse mb-2"></div>
            <div className="h-4 w-56 bg-gray-200 rounded animate-pulse"></div>
          </div>
          <div className="flex gap-2">
            <div className="h-10 w-24 bg-gray-200 rounded animate-pulse"></div>
            <div className="h-10 w-28 bg-gray-200 rounded animate-pulse"></div>
          </div>
        </div>
        {/* Skeleton table */}
        <div className="dz-surface overflow-hidden">
          <div className="h-10 bg-slate-100 animate-pulse"></div>
          {[...Array(8)].map((_, i) => (
            <div key={i} className="flex items-center gap-4 px-6 py-4 border-b">
              <div className="h-5 w-6 bg-gray-200 rounded animate-pulse"></div>
              <div className="h-5 w-40 bg-gray-200 rounded animate-pulse"></div>
              <div className="h-5 w-8 bg-gray-200 rounded animate-pulse ml-auto"></div>
              <div className="h-5 w-8 bg-gray-200 rounded animate-pulse"></div>
              <div className="h-5 w-8 bg-gray-200 rounded animate-pulse"></div>
              <div className="h-5 w-12 bg-gray-200 rounded animate-pulse"></div>
              <div className="h-5 w-12 bg-gray-200 rounded animate-pulse"></div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 sm:p-6">
        <div className="bg-red-50 border border-red-300 rounded-lg p-4">
          <h3 className="font-bold text-lg mb-2 text-red-800">Error Loading Ladder</h3>
          <p className="text-red-700">{error}</p>
          <button 
            onClick={() => loadLadderData(selectedRound)}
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
        eyebrow={`${selectedRound === 0 ? 'Opening Round' : `After ${formatRoundName(selectedRound)}`} · ${selectedYear} Season`}
        title="Season Ladder"
      >
        {isLoggedIn && (
          <div className="flex items-center gap-2">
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
            <button
              onClick={handleForceRefresh}
              disabled={refreshing}
              title="Recalculate every round from the live results"
              className="inline-flex items-center gap-1.5 rounded-[11px] border border-white/[0.16] bg-white/[0.07] px-3 py-2 text-xs font-semibold text-slate-200 transition-colors hover:bg-white/[0.12] disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        )}
        {(refreshMsg || lastUpdated) && (
          <span className={`text-[11px] ${refreshMsg.startsWith('Error') ? 'text-red-400' : 'text-slate-400'}`}>
            {refreshMsg || `Updated ${formatTimeAgo(lastUpdated)}`}
          </span>
        )}
      </ScoreboardHeader>

      {/* Opening Round Message */}
      {selectedRound === 0 && (
        <div className="bg-blue-50/70 border border-blue-200 rounded-2xl p-4 mb-6">
          <h3 className="text-blue-800 font-semibold mb-2">Opening Round</h3>
          <p className="text-blue-700">
            The season ladder will begin after Round 1. The Opening Round is used for initial team rankings.
          </p>
        </div>
      )}

      {/* Desktop Ladder Table */}
      {showDesktop && (
      <div className="hidden md:block">
          <div className="dz-surface overflow-hidden">
            <div className="overflow-x-auto">
              <table className="min-w-full">
                <thead className="bg-slate-50/80">
                  <tr>
                    <th className="px-6 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      Pos
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      Team
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      P
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      W
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      L
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      D
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      PF
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      PA
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      %
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      Pts
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      High/Low
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      <div className="flex flex-col items-center leading-tight">
                        <span>Form</span>
                        <span className="text-[10px] font-medium normal-case tracking-normal text-slate-400">→ latest</span>
                      </div>
                    </th>
                    <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      ⭐/🦀
                    </th>
                    {selectedRound > 0 && (
                      <th className="px-6 py-3 text-center text-xs font-semibold text-slate-500 uppercase tracking-wider">
                        {formatRoundName(selectedRound)}
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-gray-200">
                  {ladderData.map((team, index) => {
                    const currentRoundResult = getTeamCurrentRoundResult(team.userId);
                    const isTopFour = index < 4;
                    
                    return (
                      <tr 
                        key={team.userId} 
                        className={`hover:bg-gray-50 ${isTopFour ? 'bg-green-50' : ''}`}
                      >
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className={`text-sm font-bold ${isTopFour ? 'text-green-700' : 'text-gray-900'}`}>
                            {index + 1}
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span className="text-lg">{TEAM_LOGOS[team.userId]}</span>
                            <span className="text-sm font-medium text-gray-900">{team.userName}</span>
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.played}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.wins}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.losses}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.draws}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.pointsFor} <span className="text-gray-400 text-xs">({team.played > 0 ? (team.pointsFor / team.played).toFixed(1) : '0'})</span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.pointsAgainst} <span className="text-gray-400 text-xs">({team.played > 0 ? (team.pointsAgainst / team.played).toFixed(1) : '0'})</span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          {team.percentage}%
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center">
                          <span className="text-sm font-bold text-gray-900">{team.points}</span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-900">
                          <span className="text-green-700">{team.highScore || '-'}</span>
                          <span className="text-gray-400 mx-0.5">/</span>
                          <span className="text-red-600">{team.lowScore || '-'}</span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center">
                          <div className="flex justify-center gap-0.5">
                            {(team.form || []).slice().reverse().map((result, i) => (
                              <span key={i} className={`text-xs font-bold px-1 py-0.5 rounded ${
                                result === 'W' ? 'bg-green-100 text-green-700' :
                                result === 'L' ? 'bg-red-100 text-red-700' :
                                'bg-gray-100 text-gray-500'
                              }`}>{result}</span>
                            ))}
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-center text-sm">
                          {(team.starsTotal > 0 || team.crabsTotal > 0) ? (
                            <span>{team.starsTotal > 0 ? `${team.starsTotal}⭐` : ''}{team.starsTotal > 0 && team.crabsTotal > 0 ? ' ' : ''}{team.crabsTotal > 0 ? `${team.crabsTotal}🦀` : ''}</span>
                          ) : (
                            <span className="text-gray-400">-</span>
                          )}
                        </td>
                        {selectedRound > 0 && (
                          <td className="px-6 py-4 whitespace-nowrap text-center">
                            {currentRoundResult ? (
                              <div className="text-sm">
                                <div className="flex items-center justify-center gap-1">
                                  <span className={`font-medium ${
                                    currentRoundResult.matchResult === 'W' ? 'text-green-600' :
                                    currentRoundResult.matchResult === 'L' ? 'text-red-600' : 'text-gray-600'
                                  }`}>
                                    {currentRoundResult.matchResult}
                                  </span>
                                  <span className="text-gray-600">
                                    {currentRoundResult.score}
                                  </span>
                                  {currentRoundResult.hasStar && <span className="text-yellow-500">⭐</span>}
                                  {currentRoundResult.hasCrab && <span className="text-red-500">🦀</span>}
                                </div>
                                <div className="text-xs text-gray-500">
                                  vs {currentRoundResult.opponent} ({currentRoundResult.opponentScore})
                                </div>
                              </div>
                            ) : (
                              <span className="text-gray-400">-</span>
                            )}
                          </td>
                        )}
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
          {ladderData.map((team, index) => {
            const currentRoundResult = getTeamCurrentRoundResult(team.userId);
            const isTopFour = index < 4;
            
            return (
              <div
                key={team.userId}
                className={`rounded-2xl border p-4 shadow-sm ${isTopFour ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-slate-200'}`}
              >
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-3">
                    <div className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold ${
                      isTopFour ? 'bg-green-500 text-white' : 'bg-gray-100 text-gray-600'
                    }`}>
                      {index + 1}
                    </div>
                    <div>
                      <div className="flex items-center gap-1">
                        <span>{TEAM_LOGOS[team.userId]}</span>
                        <span className="font-medium text-gray-900">{team.userName}</span>
                      </div>
                      <div className="text-sm text-gray-500">
                        {team.played} games • {team.points} points
                      </div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-lg font-bold text-gray-900">{team.percentage}%</div>
                    <div className="text-sm text-gray-500">{team.pointsFor} ({team.played > 0 ? (team.pointsFor / team.played).toFixed(1) : '0'}) / {team.pointsAgainst} ({team.played > 0 ? (team.pointsAgainst / team.played).toFixed(1) : '0'})</div>
                  </div>
                </div>
                
                <div className="grid grid-cols-3 gap-4 text-center text-sm">
                  <div>
                    <div className="text-gray-500">W-L-D</div>
                    <div className="font-medium">{team.wins}-{team.losses}-{team.draws}</div>
                  </div>
                  <div>
                    <div className="text-gray-500">Points</div>
                    <div className="font-bold">{team.points}</div>
                  </div>
                  {selectedRound > 0 && currentRoundResult && (
                    <div>
                      <div className="text-gray-500">{formatRoundName(selectedRound)}</div>
                      <div className="flex items-center justify-center gap-1">
                        <span className={`font-medium ${
                          currentRoundResult.matchResult === 'W' ? 'text-green-600' :
                          currentRoundResult.matchResult === 'L' ? 'text-red-600' : 'text-gray-600'
                        }`}>
                          {currentRoundResult.matchResult} {currentRoundResult.score}
                        </span>
                        {currentRoundResult.hasStar && <span className="text-yellow-500">⭐</span>}
                        {currentRoundResult.hasCrab && <span className="text-red-500">🦀</span>}
                      </div>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-4 text-center text-sm mt-3 pt-3 border-t border-gray-100">
                  <div>
                    <div className="text-gray-500">High/Low</div>
                    <div className="font-medium">
                      <span className="text-green-700">{team.highScore || '-'}</span>
                      <span className="text-gray-400">/</span>
                      <span className="text-red-600">{team.lowScore || '-'}</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-gray-500 mb-1">Form <span className="text-[10px] text-gray-400">→ latest</span></div>
                    <div className="flex justify-center gap-0.5">
                      {(team.form || []).slice().reverse().map((result, i) => (
                        <span key={i} className={`text-xs font-bold px-1 py-0.5 rounded ${
                          result === 'W' ? 'bg-green-100 text-green-700' :
                          result === 'L' ? 'bg-red-100 text-red-700' :
                          'bg-gray-100 text-gray-500'
                        }`}>{result}</span>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="font-medium text-xs">
                      {team.starsTotal > 0 ? `${team.starsTotal}⭐` : ''}
                      {team.starsTotal > 0 && team.crabsTotal > 0 ? ' ' : ''}
                      {team.crabsTotal > 0 ? `${team.crabsTotal}🦀` : ''}
                      {!team.starsTotal && !team.crabsTotal ? <span className="text-slate-400">-</span> : ''}
                    </div>
                  </div>
                </div>
                
                {selectedRound > 0 && currentRoundResult && (
                  <div className="mt-3 pt-3 border-t border-gray-200">
                    <div className="text-sm text-gray-600 text-center">
                      vs {currentRoundResult.opponent} ({currentRoundResult.opponentScore})
                      {currentRoundResult.isHome ? ' (H)' : ' (A)'}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Finals Info */}
      {selectedRound >= 21 && ladderData.length > 0 && (
        <div className="mt-8 bg-blue-50/70 border border-blue-200 rounded-2xl p-4">
          <h3 className="text-blue-800 font-semibold mb-2">Finals Qualification</h3>
          <div className="text-blue-700">
            <p className="mb-2">Top 4 teams qualify for finals:</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {ladderData.slice(0, 4).map((team, index) => (
                <div key={team.userId} className="flex items-center gap-2">
                  <span className="font-medium">{index + 1}.</span>
                  <span>{TEAM_LOGOS[team.userId]}</span>
                  <span>{team.userName}</span>
                  <span className="text-sm">({team.points} pts)</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Final Standings & Draft Order */}
      {finalsStandings.length > 0 && (
        <div className="mt-4 bg-blue-50/70 border border-blue-200 rounded-2xl p-4">
          <h3 className="text-blue-800 font-semibold mb-3">Final Standings & Draft Order</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-blue-200">
                  <th className="text-left py-2 pr-4 text-blue-800 font-medium">Draft Pick</th>
                  <th className="text-left py-2 pr-4 text-blue-800 font-medium">Team</th>
                  <th className="text-left py-2 text-blue-800 font-medium">Finished</th>
                </tr>
              </thead>
              <tbody className="text-blue-700">
                {finalsStandings.map((entry) => (
                  <tr key={entry.pick} className="border-b border-blue-100 last:border-b-0">
                    <td className="py-2 pr-4 font-bold">{entry.pick}</td>
                    <td className="py-2 pr-4">
                      <span className="mr-1">{TEAM_LOGOS[entry.userId]}</span>
                      {entry.team}
                    </td>
                    <td className="py-2">
                      <span className={
                        entry.finished === 'Champion' ? 'font-bold text-yellow-600' :
                        entry.finished === 'Runner Up' ? 'font-semibold text-blue-800' :
                        ''
                      }>
                        {entry.finished}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <button
              onClick={handleSaveStandings}
              disabled={finalsStandings.length !== 8 || savingStandings}
              className="px-4 py-2 bg-blue-600 text-white rounded text-sm font-medium hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed"
            >
              {savingStandings ? 'Saving...' : 'Save Draft Order'}
            </button>
            {finalsStandings.length !== 8 && (
              <span className="text-xs text-blue-600">All 8 positions must be determined to save</span>
            )}
            {saveMessage && (
              <span className={`text-sm ${saveMessage.startsWith('Error') ? 'text-red-600' : 'text-green-600'}`}>
                {saveMessage}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}