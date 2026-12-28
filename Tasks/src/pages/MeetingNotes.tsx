import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { MeetingReview } from '../components/meetings/MeetingReview';
import { ACCEPTED_FILES } from '../components/meetings/meetingFormat';
import { Field, GhostButton, PrimaryButton, SectionPage, TextArea, TextInput } from '../components/moduleKit';
import { useAuth } from '../contexts/useAuth';
import { aiApi, meetingsApi, type AiStatus, type Meeting, type MeetingListItem } from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { APP_NAME } from '../brand';

const KIND = { internal: 'Internal meeting', client: 'Client meeting', one_to_one: 'One-to-one' } as const;

/** Meeting notes to work (AUT-108): paste notes, review the proposals, create what you ticked. */
export default function MeetingNotesPage() {
  const { id } = useParams<{ id: string }>();
  return id ? <Review key={id} id={id} /> : <Start />;
}

function Start() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [type, about] = [params.get('type'), params.get('id')];
  const [notes, setNotes] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ai, setAi] = useState<AiStatus | null>(null);
  const [recent, setRecent] = useState<MeetingListItem[]>([]);
  useLoad(token, async (active) => {
    const [status, list] = await Promise.all([aiApi.status(token!), meetingsApi.list(token!)]);
    if (!active()) return;
    setAi(status.data ?? null);
    if (list.success && list.data) setRecent(list.data);
  });

  const read = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1_000_000) return setError('That file is too big. Use a text transcript under 1 MB.');
    setError('');
    setNotes(await file.text());
  };
  const propose = async () => {
    setBusy(true);
    setError('');
    const r = await meetingsApi.propose({ notes, date: date || undefined, context: type && about ? { type, id: about } : undefined }, token!);
    setBusy(false);
    if (r.success && r.data) navigate(`/meetings/${r.data.id}`);
    else setError(r.message ?? 'Could not read the notes');
  };

  return (
    <SectionPage title="Meeting notes" subtitle={`Paste notes or a transcript. ${APP_NAME} proposes issues, follow-ups, decisions, risks and a doc page. You choose what gets created.`}>
      <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
        <div className="min-w-0 space-y-4">
          {ai?.features.meeting_notes && <p className="text-sm text-[color:var(--text-muted)]">{ai.features.meeting_notes}.</p>}
          {type && about && <p className="text-sm text-[color:var(--text-muted)]">What you create is linked to the {type} you came from. <Link to="/meetings" className="text-[color:var(--accent)] hover:underline">Start without it</Link></p>}
          <Field label="Notes or transcript">
            <TextArea rows={16} value={notes} disabled={busy} onChange={(e) => setNotes(e.target.value)} placeholder={'Call with Northwind, present: Priya, Dev, Sam (Northwind)\nDev will check the API by Friday…'} />
          </Field>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Meeting date (optional)"><TextInput type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
            <Field label="Or a file (.txt, .md, .vtt, .srt)">
              <input type="file" accept={ACCEPTED_FILES} disabled={busy} onChange={(e) => void read(e.target.files?.[0])} className="block py-1.5 text-sm" />
            </Field>
            <PrimaryButton className="ml-auto" disabled={busy || ai?.features.meeting_notes !== null || notes.trim().length < 20} onClick={() => void propose()}>{busy ? 'Reading the notes…' : 'Propose work'}</PrimaryButton>
          </div>
          {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
          <p className="text-xs text-[color:var(--text-muted)]">The notes go to the AI provider{ai?.provider ? ` (${ai.provider})` : ''}, with the names of the projects and customers they mention. Email addresses, phone numbers, pay and bank details it recognises are replaced first. {ai?.regionNote ? `${ai.regionNote}. ` : ''}{APP_NAME} doesn't keep the notes. Proposals are visible only to you and are deleted after 30 days.</p>
        </div>
        <aside className="space-y-2">
          <h2 className="text-sm font-semibold">Recent</h2>
          {recent.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">Nothing yet.</p>}
          <ul className="space-y-1">
            {recent.map((r) => (
              <li key={r.id}>
                <Link to={`/meetings/${r.id}`} className="block rounded-lg px-2 py-1.5 -mx-2 text-sm hover:bg-[color:var(--bg-elevated)]">
                  <span className="block truncate">{r.title}</span>
                  <span className="text-xs text-[color:var(--text-muted)]">{r.date} · {r.created} of {r.proposed} created</span>
                </Link>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </SectionPage>
  );
}

function Review({ id }: { id: string }) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [error, setError] = useState('');
  useLoad(token ? id : null, async (active) => {
    const r = await meetingsApi.get(id, token!);
    if (!active()) return;
    if (r.success && r.data) setMeeting(r.data);
    else setError(r.message ?? 'Could not load these notes');
  });
  const remove = async () => {
    const r = await meetingsApi.remove(id, token!);
    if (r.success) navigate('/meetings');
    else setError(r.message ?? 'Could not delete the proposals');
  };
  if (!meeting || !token) return <div className="p-8 text-sm text-[color:var(--text-muted)]">{error || 'Loading…'}</div>;
  return (
    <SectionPage
      title={meeting.title}
      subtitle={[KIND[meeting.kind], meeting.date, meeting.attendees.join(', ')].filter(Boolean).join(' · ')}
      toolbar={
        <>
          {meeting.context && <Link to={meeting.context.link} className="text-sm text-[color:var(--accent)] hover:underline">{meeting.context.title}</Link>}
          <GhostButton onClick={() => void remove()}>Delete proposals</GhostButton>
          <GhostButton onClick={() => navigate('/meetings')}>New notes</GhostButton>
        </>
      }
    >
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      <MeetingReview meeting={meeting} token={token} onChange={setMeeting} />
    </SectionPage>
  );
}
