import { useState } from 'react';
import DateInputDDMMYYYY from '../DateInputDDMMYYYY';
import { todayIsoDate } from '../../lib/dateFormat';
import { dayMeaning, parseDuration } from './workLogFormat';
import type { RemainingAdjust } from '../../lib/api';

interface WorkLogInputProps {
  onAdd: (payload: { minutesSpent: number; date: string; description?: string; remaining?: RemainingAdjust }) => void;
  submitting: boolean;
}

export default function WorkLogInput({ onAdd, submitting }: WorkLogInputProps) {
  const [duration, setDuration] = useState('');
  const [date, setDate] = useState(() => todayIsoDate());
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  // How the remaining estimate changes (AUT-127), as in Jira.
  const [remainingMode, setRemainingMode] = useState<RemainingAdjust['mode']>('auto');
  const [remainingValue, setRemainingValue] = useState('');

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const minutes = parseDuration(duration);
    if (!minutes) {
      setError('Enter time like 1h 30m, 2d, 45m, 1h 2m 10s');
      return;
    }
    let remaining: RemainingAdjust | undefined;
    if (remainingMode === 'set') {
      const raw = remainingValue.trim();
      const left = raw === '0' ? 0 : parseDuration(raw);
      if (left == null) {
        setError('Enter the remaining time, like 3h, or 0');
        return;
      }
      remaining = { mode: 'set', minutes: Math.round(left) };
    } else if (remainingMode === 'leave') remaining = { mode: 'leave' };
    setError(null);
    onAdd({
      minutesSpent: minutes,
      date,
      description: description.trim() || undefined,
      ...(remaining ? { remaining } : {}),
    });
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="flex-1">
          <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">
            Time spent
          </label>
          <input
            type="text"
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
            placeholder="e.g. 2h 30m, 1d, 1h 2m 10s"
            className="w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs placeholder-[color:var(--text-muted)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40"
          />
          <p className="mt-0.5 text-[10px] text-[color:var(--text-muted)]">{dayMeaning()}</p>
        </div>
        <div className="w-full sm:w-40">
          <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">
            Date
          </label>
          <DateInputDDMMYYYY
            value={date}
            onChange={setDate}
            className="w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40"
          />
        </div>
      </div>
      <div>
        <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">
          Description (optional)
        </label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          placeholder="What did you work on?"
          className="w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs placeholder-[color:var(--text-muted)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 resize-none"
        />
      </div>
      <fieldset className="text-xs text-[color:var(--text-primary)]">
        <legend className="font-medium mb-1">Remaining estimate</legend>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <label className="inline-flex items-center gap-1.5">
            <input type="radio" name="remaining" checked={remainingMode === 'auto'} onChange={() => setRemainingMode('auto')} />
            Reduce by the time spent
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input type="radio" name="remaining" checked={remainingMode === 'set'} onChange={() => setRemainingMode('set')} />
            Set to
          </label>
          {remainingMode === 'set' && (
            <input
              aria-label="New remaining time"
              value={remainingValue}
              onChange={(e) => setRemainingValue(e.target.value)}
              placeholder="e.g. 3h"
              className="w-24 px-2 py-1 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)]"
            />
          )}
          <label className="inline-flex items-center gap-1.5">
            <input type="radio" name="remaining" checked={remainingMode === 'leave'} onChange={() => setRemainingMode('leave')} />
            Leave as it is
          </label>
        </div>
      </fieldset>
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex justify-end">
        <button
          type="submit"
          disabled={submitting}
          className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs text-[color:var(--text-primary)] font-medium hover:bg-[color:var(--bg-surface)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {submitting ? 'Adding…' : 'Add work log'}
        </button>
      </div>
    </form>
  );
}

