import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { aiApi, type AiNote, type AiOutcome } from '../../lib/api';
import { GhostButton, PrimaryButton, TextArea } from '../moduleKit';
import { heldBack } from './aiStatus';

/** "Why?": what an AI text was made from, who processed it and what was held back. */
export function AiWhy({ ai, label }: { ai: AiNote; label?: string }) {
  const held = heldBack(ai.masked);
  return (
    <details className="text-xs text-[color:var(--text-muted)]">
      <summary className="cursor-pointer">{label ? `${label} Why?` : 'Why?'}</summary>
      <div className="mt-1 space-y-1">
        <p>Made from:</p>
        <ul className="list-disc pl-5">{ai.used.map((u) => <li key={u}>{u}</li>)}</ul>
        {held && <p>Not shown to the AI: {held}.</p>}
        <p>Written by {ai.model} ({ai.provider}).{ai.regionNote ? ` ${ai.regionNote}.` : ''} It can be wrong.</p>
      </div>
    </details>
  );
}

/**
 * Every AI text is shown like this (AUT-111): nothing happens until the person accepts it, as it is or after a change.
 * Give it `key={ai.id}` so a new suggestion starts fresh.
 */
export function AiSuggestion({ text, ai, token, heading, markdown = false, acceptLabel, acceptedLabel, onAccept, onDismiss }: {
  text: string;
  ai: AiNote;
  token: string;
  heading?: string;
  markdown?: boolean;
  acceptLabel: string;
  acceptedLabel?: string;
  onAccept: (text: string) => void;
  onDismiss: () => void;
}) {
  const [value, setValue] = useState(text);
  const [editing, setEditing] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const tell = (outcome: AiOutcome) => void aiApi.outcome(ai.id, outcome, token);
  const accept = () => {
    tell(value === text ? 'accepted' : 'edited');
    setAccepted(true);
    onAccept(value);
  };
  return (
    <section aria-label="AI suggestion" className="space-y-3 rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-3">
      {heading && <p className="text-sm font-semibold">{heading}</p>}
      {editing ? (
        <TextArea aria-label="Suggested text" rows={8} value={value} onChange={(e) => { setValue(e.target.value); setAccepted(false); }} />
      ) : markdown ? (
        <div className="prose prose-sm max-w-none text-[color:var(--text-primary)] dark:prose-invert [&_ul]:my-1 [&_h2]:text-sm [&_h3]:text-sm"><ReactMarkdown remarkPlugins={[remarkGfm]}>{value}</ReactMarkdown></div>
      ) : (
        <p className="whitespace-pre-wrap text-sm">{value}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <PrimaryButton type="button" onClick={accept}>{accepted && acceptedLabel ? acceptedLabel : acceptLabel}</PrimaryButton>
        <GhostButton type="button" onClick={() => setEditing(!editing)}>{editing ? 'Done editing' : 'Edit'}</GhostButton>
        <GhostButton type="button" onClick={() => { if (!accepted) tell('dismissed'); onDismiss(); }}>Dismiss</GhostButton>
      </div>
      <AiWhy ai={ai} />
    </section>
  );
}
