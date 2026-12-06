'use client';

import React, { useState, useEffect } from 'react';
import ScoreboardHeader from '@/app/components/ScoreboardHeader';
import { useUserContext } from '../layout';
import { useAppContext } from '@/app/context/AppContext';
import useRoundOptions from '@/app/hooks/useRoundOptions';

function UpdateStatsPage() {
  const { selectedUserId } = useUserContext();
  const { currentRound, selectedYear } = useAppContext();
  const roundNumbers = useRoundOptions();
  const [round, setRound] = useState(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [status, setStatus] = useState('idle'); // 'idle', 'loading', 'success', 'error'
  const [result, setResult] = useState(null);

  // Update round state if currentRound from context changes
  useEffect(() => {
    if (currentRound !== null) {
      setRound(currentRound);
    }
  }, [currentRound]);

  // A season with no Opening Round has no round 0 to sit on.
  useEffect(() => {
    if (round === 0 && roundNumbers[0] > 0) setRound(roundNumbers[0]);
  }, [round, roundNumbers]);

  // Auto-refresh stats on page visit (10-min cooldown via ifStale)
  const [autoRefreshDone, setAutoRefreshDone] = useState(false);
  useEffect(() => {
    if (currentRound == null || autoRefreshDone) return;
    setAutoRefreshDone(true);

    (async () => {
      try {
        setStatus('loading');
        setMessage(`Checking for fresh Round ${currentRound} stats...`);
        const res = await fetch(`/api/update-round-stats?round=${currentRound}&ifStale=1`);
        const data = await res.json();

        if (data.skipped) {
          setStatus('success');
          setMessage(`Round ${currentRound} stats already fresh (updated ${data.ageMinutes}m ago)`);
        } else if (res.ok) {
          setStatus('success');
          setMessage(`Round ${currentRound} auto-refreshed from ${(data.source || '?').toUpperCase()}`);
          setResult(data.stats || null);
        } else {
          setStatus('error');
          setMessage(`Auto-refresh failed: ${data.error || 'Unknown error'}`);
        }
      } catch {
        // Silent fail for auto-refresh — user can still click the button
        setStatus('idle');
        setMessage('');
      }
    })();
  }, [currentRound, autoRefreshDone]);

  const handleUpdateStats = async () => {
    if (round == null) {
      setMessage('Please select a round');
      setStatus('error');
      return;
    }

    try {
      setLoading(true);
      setStatus('loading');
      setMessage(`Fetching stats for Round ${round} from AFL API...`);

      const response = await fetch(`/api/update-round-stats?round=${round}`);
      const data = await response.json();

      if (response.ok) {
        setStatus('success');
        setMessage(`Round ${round} updated from AFL API`);
        setResult(data.stats);
      } else {
        setStatus('error');
        setMessage(`Error: ${data.error || 'Failed to update stats'}${data.details ? ` — ${data.details}` : ''}`);
        setResult(null);
      }
    } catch (error) {
      setStatus('error');
      setMessage(`Error: ${error.message || 'Something went wrong'}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6">
      <ScoreboardHeader eyebrow={`${selectedYear} Season`} title="Update Stats" />

      <div className="dz-surface p-6">
        <div className="mb-4">
          <label className="block text-sm font-medium mb-1">Select Round:</label>
          <div className="flex gap-2">
            <select
              value={round}
              onChange={(e) => setRound(Number(e.target.value))}
              className="dz-select w-32"
              disabled={loading}
            >
              {roundNumbers.map((i) => (
                <option key={i} value={i}>
                  Round {i}
                </option>
              ))}
            </select>

            <button
              onClick={handleUpdateStats}
              disabled={loading}
              className={`${
                loading
                  ? 'dz-btn-ghost cursor-not-allowed'
                  : 'dz-btn-primary'
              }`}
            >
              {loading ? 'Updating...' : 'Update Stats'}
            </button>
          </div>
        </div>
        
        {message && (
          <div className={`p-4 rounded-2xl mt-4 ${
            status === 'success' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' :
            status === 'error' ? 'bg-red-50 text-red-800 border border-red-200' :
            status === 'loading' ? 'bg-blue-50 text-blue-800 border border-blue-200' :
            'bg-slate-50 text-slate-800 border border-slate-200'
          }`}>
            <p className="font-medium">{message}</p>
            
            {result && (
              <div className="mt-3 text-sm">
                <h3 className="font-semibold mb-1">Update Details:</h3>
                <ul className="list-disc pl-5">
                  <li>Round: {result.roundProcessed}</li>
                  <li>Records processed: {result.recordsProcessed}</li>
                  <li>Records inserted: {result.recordsInserted}</li>
                </ul>
              </div>
            )}
          </div>
        )}
        
        <div className="mt-6 text-sm text-slate-600">
          <p className="mb-2">
            Fetches player stats from the official AFL API and saves them to the database.
          </p>
          <p>
            Note: This will replace all existing data for the selected round.
          </p>
        </div>
      </div>
    </div>
  );
}

export default UpdateStatsPage;