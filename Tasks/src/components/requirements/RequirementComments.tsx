import { useState } from 'react';
import { GhostButton, TextArea } from '../moduleKit';

/** The conversation with the customer about a requirement (AUT-113), on our side and in the portal. */
export function RequirementComments({ comments, placeholder, onSend }: {
  comments: Array<{ id: string; who: string; body: string; at: string }>;
  placeholder: string;
  /** Returns what went wrong, or null. Absent when the person may only read. */
  onSend?: (body: string) => Promise<string | null>;
}) {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!comments.length && !onSend) return null;
  const send = async () => {
    setBusy(true);
    const e = await onSend!(body.trim());
    setBusy(false);
    setError(e ?? '');
    if (!e) setBody('');
  };
  return (
    <div className="space-y-2">
      {comments.map((c) => (
        <div key={c.id} className="rounded-lg bg-[color:var(--bg-page)] p-2 text-xs">
          <p className="text-[color:var(--text-muted)]"><strong>{c.who}</strong> {new Date(c.at).toLocaleString()}</p>
          <p className="mt-1 whitespace-pre-wrap">{c.body}</p>
        </div>
      ))}
      {onSend && (
        <div className="flex items-end gap-2">
          <TextArea rows={2} aria-label={placeholder} placeholder={placeholder} value={body} onChange={(e) => setBody(e.target.value)} />
          <GhostButton type="button" disabled={busy || !body.trim()} onClick={() => void send()}>Send</GhostButton>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
    </div>
  );
}
