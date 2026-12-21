import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { askApi, type AskConfig } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

/** Whether this person can ask Atrium, example questions for them, and asking one: it opens the page with the answer. */
export function useAsk(active = true) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [config, setConfig] = useState<AskConfig | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  useLoad(active && token ? token : null, async (isActive) => {
    const r = await askApi.config(token!);
    if (isActive() && r.success) setConfig(r.data ?? null);
  });

  const ask = async (question: string, followUpTo?: string): Promise<boolean> => {
    if (!token || asking || !question.trim()) return false;
    setAsking(true);
    setError('');
    const r = await askApi.ask(question.trim(), token, followUpTo);
    setAsking(false);
    if (!r.success || !r.data) {
      setError(r.message ?? 'Could not ask');
      return false;
    }
    navigate(`/ask/${r.data.id}`);
    return true;
  };
  return { loaded: config !== null, enabled: Boolean(config?.enabled), starters: config?.starters ?? [], ask, asking, error };
}
