/**
 * Job titles (AUT-265): suggestions while typing, the company's own titles first, then the standard list. Any text
 * can still be saved. Suggestions only: a title never gives access or a role.
 */
import { useEffect, useId, useState, type InputHTMLAttributes } from 'react';
import { useAuth } from '../contexts/useAuth';
import { api } from '../lib/api';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'list'> & { value: string; onChange: (v: string) => void };

export function JobTitleInput({ value, onChange, ...rest }: Props) {
  const { token } = useAuth();
  const listId = useId();
  const [found, setFound] = useState<{ q: string; titles: string[] }>({ q: '', titles: [] });
  const q = value.trim();
  useEffect(() => {
    if (!token || q.length < 2) return;
    const t = setTimeout(() => {
      void api.get<Array<{ title: string; own: boolean }>>(`/core/job-titles/suggest?q=${encodeURIComponent(q)}`, token).then((r) => {
        setFound({ q, titles: r.success && Array.isArray(r.data) ? r.data.map((x) => x.title) : [] });
      });
    }, 200);
    return () => clearTimeout(t);
  }, [q, token]);
  const titles = found.q === q ? found.titles.filter((t) => t !== value) : [];
  return (
    <>
      <input {...rest} value={value} onChange={(e) => onChange(e.target.value)} list={listId} autoComplete="off" />
      <datalist id={listId}>
        {titles.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
    </>
  );
}
