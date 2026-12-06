// src/app/pages/team-selection/page.js

'use client';

import { useState, useEffect, useMemo, useCallback, memo } from 'react';
import { useAppContext } from '@/app/context/AppContext';
import useRoundOptions from '@/app/hooks/useRoundOptions';
import { useUserContext } from '../layout';
import useTeamSelection from '@/app/hooks/useTeamSelection';
import { USER_NAMES, POSITION_TYPES, BACKUP_POSITIONS } from '@/app/lib/constants';
import { useToast } from '@/app/components/Toast';
import SearchableSelect from '@/app/components/SearchableSelect';
import ScoreboardHeader from '@/app/components/ScoreboardHeader';
import AroundTheGrounds from '@/app/components/AroundTheGrounds';
import { findDuplicateSelections, positionsByPlayer } from '@/app/lib/uniqueSelection';

const INJURY_BADGES = {
  SEASON:  { icon: "🩹", color: "text-red-600",    tip: "OUT SEASON" },
  MONTHS:  { icon: "🩹", color: "text-orange-500", tip: "OUT MONTHS" },
  WEEKS:   { icon: "🩹", color: "text-yellow-500", tip: "OUT WEEKS" },
  DOUBT:   { icon: "🩹", color: "text-purple-500", tip: "DOUBT" },
  MANAGED: { icon: "🩹", color: "text-blue-400",   tip: "MANAGED" },
};

// Stable, shared empty fallbacks — so `team={teams[id] || EMPTY_TEAM}` etc. don't
// hand a freshly-allocated {}/[] to a memoized TeamCard on every render.
const EMPTY_TEAM = {};
const EMPTY_SQUAD = [];
const EMPTY_SCORES = {};

// Build a lookup from bare player name to injury once per `injuries` change,
// instead of scanning Object.keys(injuries) for every player rendered.
// Injury keys are "Name (Team)" — matching semantics preserved: strip
// everything from the first " (" onward to get the bare name.
function buildInjuryByName(injuries) {
  const map = {};
  Object.keys(injuries || {}).forEach(key => {
    const idx = key.indexOf(' (');
    const bareName = idx === -1 ? key : key.slice(0, idx);
    map[bareName] = injuries[key];
  });
  return map;
}

export default function TeamSelectionPage() {
  // Get just the current round from the app context for initial display
  const { currentRound, roundInfo, getSpecificRoundInfo, injuries } = useAppContext();
  const roundNumbers = useRoundOptions(29);
  
  // Get selected user context
  const { selectedUserId } = useUserContext();
  
  // Get team selection functionality from our hook
  const {
    teams,
    squads,
    playerScores,
    teamTotals,
    liveUserIds,
    lockUsers,
    lockStatus,
    isEditing,
    loading,
    error,
    localRound,
    isRoundLocked,
    isRoundPartiallyLocked,
    isForFunOnly,
    isLateSubmission,
    isPastYear,
    isPositionLocked,
    getPositionLockReason,
    isPlayerGameStarted,
    isFirmlyLocked,
    getNextLockoutTime,
    handleRoundChange,
    handlePlayerChange,
    handleBackupPositionChange,
    saveTeamSelections,
    cancelEditing,
    startEditing,
    copyFromPreviousRound,
    hasPreviousRound
  } = useTeamSelection();

  const { addToast } = useToast();

  // State for duplicate warnings
  const [duplicateWarnings, setDuplicateWarnings] = useState([]);

  // injuries comes from AppContext (fetched once globally)

  // Lookup injury by player name — keys are "Name (Team)". Built once per
  // `injuries` change rather than scanning Object.keys() on every lookup.
  const injuryByName = useMemo(() => buildInjuryByName(injuries), [injuries]);
  const getInjury = (name) => {
    if (!name) return null;
    return injuryByName[name] || null;
  };

  // Admin override state - separate from the hook's isEditing
  const [adminEditMode, setAdminEditMode] = useState(false);
  
  // Initialize with global current round on first render
  useEffect(() => {
    if (currentRound !== undefined && localRound === undefined) {
      handleRoundChange(currentRound);
    }
  }, [currentRound, localRound, handleRoundChange]);

  // Check for duplicate players in the team selections. Picking now swaps
  // rather than duplicates, so anything found here came from data saved before
  // that rule existed (or from copying a previous round that had them).
  useEffect(() => {
    if (teams && Object.keys(teams).length > 0) {
      // Only check duplicates for the selected user
      if (selectedUserId && selectedUserId !== 'admin' && teams[selectedUserId]) {
        setDuplicateWarnings(findDuplicateSelections(teams[selectedUserId]));
      } else if (selectedUserId === 'admin') {
        // For admin view, check all teams
        const allDuplicates = [];

        Object.entries(teams).forEach(([userId, userTeam]) => {
          findDuplicateSelections(userTeam).forEach(dupe => {
            allDuplicates.push({
              userId,
              userName: USER_NAMES[userId],
              ...dupe
            });
          });
        });

        setDuplicateWarnings(allDuplicates);
      } else {
        setDuplicateWarnings([]);
      }
    }
  }, [teams, selectedUserId]);

  // A pick that lands on someone already in the team swaps the two slots; the
  // hook says what it did so the change isn't a silent surprise.
  // Wrapped in useCallback so its identity is stable across renders — it's
  // handed to memoized TeamCard components as onPlayerChange.
  const handlePlayerSelect = useCallback((userId, position, playerName) => {
    const result = handlePlayerChange(userId, position, playerName);

    if (result?.reason === 'duplicate-locked') {
      addToast(
        `${result.playerName} is locked into ${result.heldAt} — they can't fill ${position} as well`,
        'error'
      );
      return result;
    }

    if (result?.swappedFrom) {
      addToast(
        result.displacedPlayer
          ? `Swapped ${result.playerName} and ${result.displacedPlayer} — ${result.displacedPlayer} is now ${result.swappedFrom}`
          : `Moved ${result.playerName} out of ${result.swappedFrom} — that position is now empty`,
        'info'
      );
    }

    return result;
  }, [handlePlayerChange, addToast]);

  // Admin edit handlers
  const handleAdminEditClick = () => {
    if (selectedUserId === 'admin') {
      setAdminEditMode(true);
    } else {
      startEditing(selectedUserId);
    }
  };

  const handleAdminSave = async () => {
    let success;
    if (selectedUserId === 'admin') {
      success = await saveTeamSelections();
      if (success) {
        setAdminEditMode(false);
      }
    } else {
      success = await saveTeamSelections();
    }
    if (success) {
      addToast('Team selection saved!', 'success');
    } else {
      addToast('Failed to save team selection', 'error');
    }
    return success;
  };

  const handleAdminCancel = () => {
    if (selectedUserId === 'admin') {
      setAdminEditMode(false);
    }
    cancelEditing();
  };

  // Handle save with confirmation for duplicates and overwrites
  const handleSaveWithWarning = async () => {
    const warnings = [];

    // Check for duplicates
    if (duplicateWarnings.length > 0) {
      warnings.push(`${duplicateWarnings.length} duplicate player selections`);
    }

    // Check if overwriting an existing selection
    const userId = selectedUserId === 'admin' ? null : selectedUserId;
    const hasExisting = userId && teams[userId] && Object.keys(teams[userId]).some(
      k => k !== '_lastUpdated' && teams[userId][k]?.player_name
    );
    if (hasExisting) {
      warnings.push('overwriting existing team selection');
    }

    if (warnings.length > 0) {
      const warningMessage = `Warning: You are ${warnings.join(' and ')}. Do you want to save anyway?`;

      if (confirm(warningMessage)) {
        return await handleAdminSave();
      }
      return false;
    } else {
      return await handleAdminSave();
    }
  };

  // Format date for display
  const formatDate = (date) => {
    if (!date) return 'Never';
    
    return new Date(date).toLocaleString('en-AU', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hour12: true
    });
  };

  // Get the most recent update time from the team data
  const getLastUpdateTime = () => {
    if (!selectedUserId || !teams[selectedUserId]) return null;
    
    // Check for the _lastUpdated property first (from our updated API)
    if (teams[selectedUserId]._lastUpdated) {
      return new Date(teams[selectedUserId]._lastUpdated);
    }
    
    // Fallback: look through all positions for last_updated values
    const teamData = teams[selectedUserId];
    const updateTimes = Object.values(teamData)
      .filter(entry => entry && entry.last_updated)
      .map(entry => new Date(entry.last_updated));
    
    if (updateTimes.length === 0) return null;
    
    // Return the most recent update time
    return new Date(Math.max(...updateTimes));
  };

  if (loading) return (
    <div className="p-4 sm:p-6 w-full mx-auto">
      <div className="flex justify-between items-start mb-6">
        <div>
          <div className="h-7 w-48 bg-gray-200 rounded animate-pulse mb-2"></div>
          <div className="h-4 w-32 bg-gray-200 rounded animate-pulse"></div>
        </div>
        <div className="flex gap-2">
          <div className="h-10 w-24 bg-gray-200 rounded animate-pulse"></div>
          <div className="h-10 w-28 bg-gray-200 rounded animate-pulse"></div>
        </div>
      </div>
      <div className="dz-surface p-4">
        <div className="h-6 w-40 bg-gray-200 rounded animate-pulse mb-4"></div>
        {[...Array(9)].map((_, i) => (
          <div key={i} className="mb-3">
            <div className="h-4 w-24 bg-gray-200 rounded animate-pulse mb-1"></div>
            <div className="h-10 w-full bg-gray-200 rounded animate-pulse"></div>
          </div>
        ))}
      </div>
    </div>
  );
  if (error) return (
    <div className="p-4 sm:p-6">
      <div className="bg-red-50 border border-red-300 rounded-2xl p-4">
        <h3 className="font-bold text-lg mb-2 text-red-800">Couldn&apos;t load team selections</h3>
        <p className="text-red-700 mb-3">{error}</p>
        <p className="text-red-600 text-sm mb-4">Check your internet connection and try again.</p>
        <button
          onClick={() => handleRoundChange(localRound)}
          className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700"
        >
          Retry
        </button>
      </div>
    </div>
  );

  if (!loading && !error && Object.keys(squads).length === 0) {
    return (
      <div className="text-center p-10">
        <h2 className="dz-title mb-4">No Squads Available</h2>
        <p className="dz-subtitle">
          The draft hasn&apos;t happened yet. Squads will appear here once the draft is complete.
        </p>
      </div>
    );
  }

  // If no user is selected and not admin, show a message
  if (!selectedUserId) {
    return (
      <div className="text-center p-10">
        <h2 className="dz-title mb-4">Please Select a Player</h2>
        <p className="dz-subtitle">
          Use the dropdown in the top right to select which player&apos;s team you want to view or edit.
        </p>
      </div>
    );
  }

  // Format the round name nicely
  const formatRoundName = (round) => {
    if (round === 0) return "Opening Round";
    return `Round ${round}`;
  };

  // Get last updated time
  const lastUpdatedTime = getLastUpdateTime();

  // Is admin flag for simplified checking
  const isAdmin = selectedUserId === 'admin';
  
  // Determine if we're in edit mode (either regular editing or admin edit mode)
  const inEditMode = isEditing || adminEditMode;
  
  // Editing is allowed while some game in the round is still to come — unless
  // this player got their team in before the first bounce, in which case the
  // round is committed and there's nothing left to change.
  const teamCommitted = !isAdmin && !!selectedUserId && isFirmlyLocked(selectedUserId);
  const canEdit = !isPastYear && (isAdmin || (!isRoundLocked && !teamCommitted));

  return (
    <div className="p-4 sm:p-6 w-full mx-auto">
      <style jsx>{`
        select option[value=""] {
          color: #DC2626;
        }
      `}</style>
      <ScoreboardHeader
        eyebrow={
          <span className={(isForFunOnly || isLateSubmission) && !isAdmin ? "text-orange-300" : undefined}>
            Showing {formatRoundName(localRound)}
            {isForFunOnly && !isAdmin && (
              <span className="ml-2">🎉 Round locked — for fun only</span>
            )}
            {isLateSubmission && !isAdmin && (() => {
              // Only show "Late submission" if user hasn't submitted, or submitted after lockout
              const localInfo = localRound !== undefined ? getSpecificRoundInfo(localRound) : null;
              const submittedOnTime = lastUpdatedTime && localInfo?.lockoutDate && lastUpdatedTime < new Date(localInfo.lockoutDate);
              if (submittedOnTime) return null;
              return <span className="ml-2">⚠️ Late submission</span>;
            })()}
            {isAdmin && (isForFunOnly || isLateSubmission) && (
              <span className="ml-2">(Admin Override)</span>
            )}
          </span>
        }
        title={
          selectedUserId && selectedUserId !== 'admin'
            ? `${USER_NAMES[selectedUserId]}'s Team`
            : 'Team Selection'
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center">
            <label htmlFor="round-select" className="text-[11px] font-medium text-slate-300 mr-2">Round:</label>
            <select
              id="round-select"
              value={localRound}
              onChange={(e) => handleRoundChange(Number(e.target.value))}
              className="dz-select-dark w-24 text-sm"
              disabled={inEditMode && !isAdmin} // Only disable for non-admin when editing
            >
              {roundNumbers.map((i) => (
                <option key={i} value={i}>
                  {i === 0 ? 'Opening' : i}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            {inEditMode ? (
              <>
                <button
                  onClick={handleSaveWithWarning}
                  className="w-full sm:w-auto px-4 py-2 bg-emerald-500 text-white rounded hover:bg-emerald-600"
                >
                  Save Changes
                </button>
                <button
                  onClick={handleAdminCancel}
                  className="dz-btn-ghost w-full sm:w-auto justify-center"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                onClick={handleAdminEditClick}
                disabled={!canEdit}
                className={`w-full sm:w-auto px-4 py-2 rounded text-white ${
                  !canEdit
                    ? 'bg-gray-400 cursor-not-allowed'
                    : 'bg-blue-500 hover:bg-blue-600'
                }`}
              >
                {!canEdit ? 'Locked' : 'Edit Teams'}
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-col items-end gap-0.5 text-[11px] text-slate-400">
          {/* Lockout time — per-game locking: show next lockout or fully locked */}
          {(() => {
            const localInfo = localRound !== undefined ? getSpecificRoundInfo(localRound) : null;
            if (!localInfo || !localInfo.lockoutTime) return null;
            if (teamCommitted) {
              return <span className="text-red-300 font-medium">Team submitted — locked for the round</span>;
            }
            if (isRoundLocked && !isAdmin) {
              return <span className="text-red-300 font-medium">All games started (Locked)</span>;
            }
            const nextLockout = getNextLockoutTime();
            if (isRoundPartiallyLocked && nextLockout && !isAdmin) {
              return (
                <div>
                  <span>Next lockout:</span>
                  <span className="font-medium text-orange-300 ml-1">
                    {nextLockout.toLocaleString('en-AU', {
                      timeZone: 'Australia/Melbourne',
                      day: 'numeric', month: 'short', hour: 'numeric', minute: 'numeric', hour12: true
                    })}
                  </span>
                </div>
              );
            }
            return (
              <div>
                <span>Lockout:</span>
                <span className="font-medium text-slate-200 ml-1">{localInfo.lockoutTime}</span>
              </div>
            );
          })()}

          {/* Last update info */}
          {lastUpdatedTime && (
            <div>
              <span>Last Submitted:</span>
              <span className="font-medium text-slate-200 ml-1">
                {formatDate(lastUpdatedTime)}
              </span>
            </div>
          )}
        </div>
      </ScoreboardHeader>
      
      {/* Display warning for duplicate players */}
      {duplicateWarnings.length > 0 && (
        <div className="mb-6 p-4 bg-yellow-50 border border-yellow-300 rounded-2xl">
          <div className="flex items-center gap-2 mb-2">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-yellow-600" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
            </svg>
            <h3 className="text-md font-semibold text-yellow-800">Warning: Duplicate Player Selections</h3>
          </div>
          
          <div className="text-yellow-700">
            <p className="mb-2">The following players are selected in multiple positions:</p>
            <ul className="list-disc pl-5 space-y-1">
              {selectedUserId && selectedUserId !== 'admin' ? (
                // Display duplicates for selected user
                duplicateWarnings.map((warning, idx) => (
                  <li key={idx}>
                    <strong>{warning.playerName}</strong> is selected in: {warning.positions.join(', ')}
                  </li>
                ))
              ) : (
                // Display duplicates for all users (admin view)
                duplicateWarnings.map((warning, idx) => (
                  <li key={idx}>
                    <strong>{warning.userName}</strong>: {warning.playerName} is selected in: {warning.positions.join(', ')}
                  </li>
                ))
              )}
            </ul>
            <p className="mt-3 font-medium">A player can only score once, so pick someone else in one of these positions before saving.</p>
          </div>
        </div>
      )}
      
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        {/* Check if we have a selected user, otherwise show all teams */}
        {selectedUserId && selectedUserId !== 'admin' ? (
          // Show only the selected user's team
          <TeamCard
            key={selectedUserId}
            userId={selectedUserId}
            userName={USER_NAMES[selectedUserId]}
            team={teams[selectedUserId] || EMPTY_TEAM}
            squad={squads[selectedUserId]?.players || EMPTY_SQUAD}
            isEditing={inEditMode}
            isAdmin={isAdmin}
            isPositionLocked={isPositionLocked}
            getPositionLockReason={getPositionLockReason}
            isPlayerGameStarted={isPlayerGameStarted}
            isRoundPartiallyLocked={isRoundPartiallyLocked}
            onPlayerChange={handlePlayerSelect}
            onBackupPositionChange={handleBackupPositionChange}
            onCopyFromPrevious={hasPreviousRound ? copyFromPreviousRound : undefined}
            duplicateWarnings={duplicateWarnings}
            injuries={injuries}
            playerScores={playerScores[selectedUserId] || EMPTY_SCORES}
          />
        ) : (
          // Show all teams (for admin or when no user is selected)
          Object.entries(USER_NAMES).map(([userId, userName]) => (
            <TeamCard
              key={userId}
              userId={userId}
              userName={userName}
              team={teams[userId] || EMPTY_TEAM}
              squad={squads[userId]?.players || EMPTY_SQUAD}
              isEditing={inEditMode}
              isAdmin={isAdmin}
              isPositionLocked={isPositionLocked}
              getPositionLockReason={getPositionLockReason}
              isPlayerGameStarted={isPlayerGameStarted}
              isRoundPartiallyLocked={isRoundPartiallyLocked}
              onPlayerChange={handlePlayerSelect}
              onBackupPositionChange={handleBackupPositionChange}
              onCopyFromPrevious={hasPreviousRound ? copyFromPreviousRound : undefined}
              duplicateWarnings={duplicateWarnings}
              playerScores={playerScores[userId] || EMPTY_SCORES}
            />
          ))
        )}
      </div>
      
      {/* Around the Grounds — who's locked in for the round, and how they're
          tracking. Lock state always shows; scores only once this player has
          earned them by getting their own team in. */}
      <AroundTheGrounds
        users={lockUsers}
        scoresByUser={teamTotals}
        liveUserIds={liveUserIds}
        meId={selectedUserId}
        scoresHidden={!isAdmin && Object.keys(teamTotals || {}).length <= 1}
        roundStarted={!!lockStatus?.roundStarted}
        nextLockout={(() => {
          const next = getNextLockoutTime();
          return next
            ? next.toLocaleString('en-AU', {
                timeZone: 'Australia/Melbourne',
                day: 'numeric', month: 'short', hour: 'numeric', minute: 'numeric', hour12: true,
              })
            : null;
        })()}
      />

      {/* Reserve Rules Info - Moved below the teams */}
      <div className="mt-8 p-4 bg-blue-50/70 border border-blue-200 rounded-2xl">
        <h3 className="text-lg font-semibold mb-2 text-blue-800">Reserve System</h3>
        <ul className="list-disc pl-5 text-blue-700 text-sm space-y-1">
          <li><strong>Reserve A</strong> automatically covers: Full Forward, Tall Forward, and Ruck positions if a player doesn&apos;t play</li>
          <li><strong>Reserve B</strong> automatically covers: Offensive, Midfielder, and Tackler positions if a player doesn&apos;t play</li>
          <li>Each reserve can only be used once if multiple players don&apos;t play</li>
          <li>Bench players with specific backup positions take priority over reserves</li>
        </ul>
      </div>
      
      {/* Admin Controls Section - Only shown when admin is active */}
      {isAdmin && (
        <div className="mt-8 p-4 bg-amber-50 border border-amber-200 rounded-2xl">
          <h3 className="text-lg font-semibold mb-2 text-amber-800">Admin Controls</h3>
          <p className="text-amber-700">
            As an admin user, you can edit and save team selections for any round, regardless of whether 
            it&apos;s locked for regular users. This allows you to fix issues or make adjustments as needed.
          </p>
          <div className="mt-4 bg-white p-3 rounded-lg border border-amber-200">
            <p className="font-medium text-amber-800">Current Admin Settings:</p>
            <ul className="list-disc pl-5 mt-2 text-sm space-y-1">
              <li><span className="font-medium">Round Status:</span> {isRoundLocked ? 'Locked for regular users' : 'Unlocked'}</li>
              <li><span className="font-medium">Admin Override:</span> Enabled</li>
              <li><span className="font-medium">Edit Capabilities:</span> Full access to all teams and rounds</li>
              <li><span className="font-medium">Current Mode:</span> {inEditMode ? 'Editing Mode' : 'View Mode'}</li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

// Team card component. Memoized: with 9 positions rendered per card and up to
// 8 cards on screen (admin view), re-running the squad sort/filter/map and
// re-rendering every card on every parent state change (e.g. another card's
// edit) was the main cost this component was hit with.
const TeamCard = memo(function TeamCard({
  userId,
  userName,
  team,
  squad,
  isEditing,
  isAdmin,
  isPositionLocked,
  getPositionLockReason,
  isPlayerGameStarted,
  isRoundPartiallyLocked,
  onPlayerChange,
  onBackupPositionChange,
  onCopyFromPrevious,
  duplicateWarnings,
  injuries = {},
  playerScores = {}
}) {
  // Lookup injury by player name — keys are "Name (Team)". Built once per
  // `injuries` change rather than scanning Object.keys() for every player.
  const injuryByName = useMemo(() => buildInjuryByName(injuries), [injuries]);
  const getInjury = (name) => {
    if (!name) return null;
    return injuryByName[name] || null;
  };

  // State for toggling visibility on mobile
  const [isExpanded, setIsExpanded] = useState(true);

  // Get display name for each position
  const getPositionDisplay = (position) => {
    if (position === 'Reserve A') return 'Reserve A - FF/TF/Ruck';
    if (position === 'Reserve B') return 'Reserve B - Off/Mid/Tackler';
    return position;
  };

  // Copy from previous with UI feedback. onCopyFromPrevious is the stable
  // handler from the hook — userId is applied here rather than the parent
  // wrapping it in a new closure on every render (which would defeat memo).
  const handleCopyFromPrevious = () => {
    console.log(`Copying previous round for user ${userId}`);
    onCopyFromPrevious(userId);
  };

  // Where each player already sits in this team. A pick from one of these
  // swaps the two slots rather than duplicating the player, so the dropdown
  // says so up front.
  const positionByPlayer = useMemo(() => positionsByPlayer(team), [team]);

  // Sort the squad once per squad change instead of re-sorting it for every
  // one of the 9 positions rendered below.
  const sortedSquad = useMemo(
    () => [...squad].sort((a, b) => a.name.localeCompare(b.name)),
    [squad]
  );

  // Check if a player is duplicated in this team
  const isDuplicatePlayer = (playerName, position) => {
    if (!playerName || !duplicateWarnings || duplicateWarnings.length === 0) return false;
    
    // For a single user view
    if (Array.isArray(duplicateWarnings) && duplicateWarnings[0] && !duplicateWarnings[0].userId) {
      const duplicate = duplicateWarnings.find(d => d.playerName === playerName);
      return duplicate && duplicate.positions.includes(position);
    }
    
    // For admin view
    return duplicateWarnings.some(d => 
      d.userId === userId && 
      d.playerName === playerName && 
      d.positions.includes(position)
    );
  };

  return (
    <div className="dz-surface p-3 sm:p-4">
      <div className="flex items-center justify-between mb-3 gap-2">
        <h2 className="text-lg sm:text-xl font-bold text-slate-900 min-w-0 truncate">{userName}</h2>
        <div className="flex items-center gap-2 shrink-0">
          {isEditing && onCopyFromPrevious && (
            <button
              onClick={handleCopyFromPrevious}
              className="text-xs bg-slate-100 hover:bg-slate-200 px-2 py-1 rounded"
            >
              Copy Previous
            </button>
          )}
          <button
            aria-label="Toggle team"
            aria-expanded={isExpanded}
            onClick={() => setIsExpanded(!isExpanded)}
            className="text-slate-900 hover:text-slate-900 sm:hidden"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={isExpanded ? "M5 15l7-7 7 7" : "M19 9l-7 7-7-7"} />
            </svg>
          </button>
        </div>
      </div>
      
      {isExpanded && (
        <div className="space-y-2">
          {POSITION_TYPES.map((position) => {
            // Add null check here - this is key to fixing the error
            const playerData = team[position] || null;
            const displayPosition = getPositionDisplay(position);
            // Use optional chaining to safely access player_name
            const isDuplicate = playerData?.player_name ?
              isDuplicatePlayer(playerData.player_name, position) : false;
            // Per-game locking: check if this specific position's player's game has started
            const posLocked = !isAdmin && isPositionLocked(userId, position);
            const lockReason = posLocked ? getPositionLockReason(userId, position) : null;

            return (
              <div key={position} className="flex flex-col gap-1">
                <label className={`text-sm font-medium ${posLocked ? 'text-slate-400' : 'text-slate-900'}`}>
                  {displayPosition}
                  {posLocked && isEditing && (
                    <span className="text-xs text-red-400 ml-1">
                      ({lockReason ?? 'locked'}{playerData?.player_name && isPlayerGameStarted(playerData.player_name, userId) && playerScores[playerData.player_name] !== undefined
                        ? ` · ${playerScores[playerData.player_name]} pts`
                        : ''})
                    </span>
                  )}
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  {isEditing ? (
                    <>
                      <SearchableSelect
                        value={playerData?.player_name || ''}
                        onChange={(val) => onPlayerChange(userId, position, val)}
                        options={sortedSquad
                          .filter(p => !posLocked ? !isPlayerGameStarted(p.name, userId) : true)
                          .map(p => {
                            const heldAt = positionByPlayer[p.name];
                            return {
                              value: p.name,
                              label: heldAt && heldAt !== position
                                ? `${p.name} (${p.team}) — in ${heldAt}`
                                : `${p.name} (${p.team})`
                            };
                          })}
                        placeholder="Select Player"
                        disabled={posLocked}
                        className={`w-full ${isDuplicate ? '[&>button]:border-red-500 [&>button]:bg-red-50' : ''}`}
                      />
                      {position === 'Bench' && (
                        <select
                          value={playerData?.backup_position || ''}
                          onChange={(e) => onBackupPositionChange(userId, position, e.target.value)}
                          className="dz-select w-full sm:w-1/3 text-sm"
                          disabled={posLocked || isRoundPartiallyLocked}
                        >
                          <option value="">Backup Position</option>
                          {BACKUP_POSITIONS.map(pos => (
                            <option key={pos} value={pos}>
                              {pos}
                            </option>
                          ))}
                        </select>
                      )}
                    </>
                  ) : (
                    <div className={`w-full p-2 text-sm border rounded ${
                      isDuplicate ? 'border-red-500 bg-red-50' :
                      posLocked ? 'bg-slate-100 border-slate-300 opacity-75' :
                      'bg-white border-slate-200'
                    }`}>
                      {playerData?.player_name ? (
                        <div className="flex justify-between items-center gap-2">
                          <span className={`min-w-0 truncate ${isDuplicate ? 'text-red-600 font-semibold' : posLocked ? 'text-slate-500' : 'text-slate-900'}`}>
                            {posLocked && <span className="mr-1 text-xs">🔒</span>}
                            {playerData.player_name}
                            {posLocked && lockReason && (
                              <span className="ml-1 text-xs text-slate-400">({lockReason})</span>
                            )}
                            {isDuplicate && " (Duplicate)"}
                            {(() => {
                              const inj = getInjury(playerData.player_name);
                              if (!inj) return null;
                              const badge = INJURY_BADGES[inj.status];
                              return badge ? (
                                <span title={`${badge.tip}: ${inj.detail}`} className={`ml-1 ${badge.color}`}>
                                  {badge.icon}
                                </span>
                              ) : null;
                            })()}
                            {posLocked && isPlayerGameStarted(playerData.player_name, userId) && playerScores[playerData.player_name] !== undefined && (
                              <span className="ml-1 text-xs font-semibold text-blue-600">
                                {playerScores[playerData.player_name]} pts
                              </span>
                            )}
                          </span>
                          {position === 'Bench' && playerData.backup_position && (
                            <span className={`text-xs shrink-0 ${posLocked ? 'text-slate-400' : 'text-slate-900'}`}>
                              {playerData.backup_position}
                            </span>
                          )}
                        </div>
                      ) : '-'}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});