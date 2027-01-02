import { useEffect, useState } from 'react';
import { FiEdit2, FiTrash2 } from 'react-icons/fi';
import { useParams, Link } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { testCasesApi, projectsApi, type TestCase, type Project } from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { useProjectPermissions } from '../hooks/useProjectPermissions';
import { PROJECT_PERMISSIONS } from '@shared/constants/permissions';

/** Choices offered when editing a test case (AUT-443); a value saved before is kept as a choice. */
const CASE_STATUSES = ['draft', 'ready', 'deprecated'];
const CASE_PRIORITIES = ['low', 'medium', 'high', 'critical'];
const CASE_TYPES = ['functional', 'regression', 'smoke', 'integration', 'performance', 'security', 'usability'];
const withCurrent = (list: string[], current?: string) => (current && !list.includes(current) ? [current, ...list] : list);

type CaseDraft = { id: string; title: string; steps: string; expectedResult: string; status: string; priority: string; type: string };
const inputCls = 'px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm w-full';

export default function TestCasesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const [project, setProject] = useState<Project | null>(null);
  const [testCases, setTestCases] = useState<TestCase[]>([]);
  const [newTitle, setNewTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<CaseDraft | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const { can } = useProjectPermissions(projectId);
  const canEdit = can(PROJECT_PERMISSIONS.TEST_MANAGEMENT.SUITE.UPDATE);

  useEffect(() => {
    if (!token || !projectId) return;
    projectsApi.get(projectId, token).then((res) => {
      if (res.success && res.data) setProject(res.data);
    });
  }, [token, projectId]);

  const { loading } = useLoad((!token || !projectId) ? null : `${token}|${projectId}`, async (active) => {
    if (!token || !projectId) return;
    await testCasesApi.list(projectId, token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setTestCases(Array.isArray(res.data) ? res.data : []);
    });
  });

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !projectId || !newTitle.trim()) return;
    setSaving(true);
    const res = await testCasesApi.create(projectId, { title: newTitle.trim() }, token);
    setSaving(false);
    if (res.success && res.data) {
      setTestCases((prev) => [res.data!, ...prev]);
      setNewTitle('');
    }
  }

  async function handleDelete(tc: TestCase) {
    if (!token || !projectId || !confirm(`Delete test case "${tc.title}"?`)) return;
    const res = await testCasesApi.delete(projectId, tc._id, token);
    if (res.success) setTestCases((prev) => prev.filter((x) => x._id !== tc._id));
  }

  function startEdit(tc: TestCase) {
    setEditError(null);
    setEditing({ id: tc._id, title: tc.title, steps: tc.steps ?? '', expectedResult: tc.expectedResult ?? '', status: tc.status, priority: tc.priority, type: tc.type });
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !projectId || !editing) return;
    if (!editing.title.trim()) return setEditError('Give the test case a title.');
    setSaving(true);
    const { id, ...body } = editing;
    const res = await testCasesApi.update(projectId, id, { ...body, title: body.title.trim() }, token);
    setSaving(false);
    if (!res.success || !res.data) return setEditError(res.message || 'Could not save the test case.');
    setTestCases((prev) => prev.map((x) => (x._id === id ? res.data! : x)));
    setEditing(null);
  }

  if (!projectId) return null;

  return (
    <div className="flex-1 min-h-0 flex flex-col p-6">
      <div className="mb-4 flex shrink-0 items-center justify-between">
        <h1 className="text-lg font-semibold text-[color:var(--text-primary)]">
          Test cases {project ? `· ${project.name}` : ''}
        </h1>
      </div>

      <div className="rounded-2xl bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] overflow-hidden">
        <div className="p-6 border-b border-[color:var(--border-subtle)]">
          <h2 className="text-sm font-semibold text-[color:var(--text-primary)]">Test cases</h2>
          <p className="text-[color:var(--text-muted)] text-xs mt-0.5">
            Manage test cases and link them to issues for traceability.
          </p>
        </div>
        <div className="p-6 space-y-6">
          {canEdit && (
          <form onSubmit={handleCreate} className="flex flex-wrap gap-2 items-end">
            <div>
              <label className="block text-xs text-[color:var(--text-muted)] mb-1">Title</label>
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Test case title"
                className="px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm w-64"
              />
            </div>
            <button
              type="submit"
              disabled={saving || !newTitle.trim()}
              className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs font-medium disabled:opacity-50"
            >
              {saving ? 'Adding…' : 'Add test case'}
            </button>
          </form>
          )}

          {loading ? (
            <div className="text-[color:var(--text-muted)] animate-pulse">Loading…</div>
          ) : testCases.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[color:var(--border-subtle)] p-8 text-center text-[color:var(--text-muted)] text-xs">
              No test cases yet. Add one above.
            </div>
          ) : (
            <ul className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden divide-y divide-[color:var(--border-subtle)]/70">
              {testCases.map((tc) =>
                editing?.id === tc._id ? (
                  <li key={tc._id} className="px-4 py-3 bg-[color:var(--bg-elevated)]">
                    <form onSubmit={handleSaveEdit} className="space-y-3" aria-label={`Edit ${tc.title}`}>
                      <div>
                        <label htmlFor="tc-edit-title" className="block text-xs text-[color:var(--text-muted)] mb-1">Title</label>
                        <input id="tc-edit-title" value={editing.title} onChange={(e) => setEditing((d) => d && { ...d, title: e.target.value })} className={inputCls} />
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div>
                          <label htmlFor="tc-edit-steps" className="block text-xs text-[color:var(--text-muted)] mb-1">Steps</label>
                          <textarea id="tc-edit-steps" rows={4} value={editing.steps} onChange={(e) => setEditing((d) => d && { ...d, steps: e.target.value })} className={inputCls} />
                        </div>
                        <div>
                          <label htmlFor="tc-edit-expected" className="block text-xs text-[color:var(--text-muted)] mb-1">Expected result</label>
                          <textarea id="tc-edit-expected" rows={4} value={editing.expectedResult} onChange={(e) => setEditing((d) => d && { ...d, expectedResult: e.target.value })} className={inputCls} />
                        </div>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-3">
                        {(
                          [
                            ['status', 'Status', CASE_STATUSES],
                            ['priority', 'Priority', CASE_PRIORITIES],
                            ['type', 'Type', CASE_TYPES],
                          ] as const
                        ).map(([field, label, list]) => (
                          <div key={field}>
                            <label htmlFor={`tc-edit-${field}`} className="block text-xs text-[color:var(--text-muted)] mb-1">{label}</label>
                            <select id={`tc-edit-${field}`} value={editing[field]} onChange={(e) => setEditing((d) => d && { ...d, [field]: e.target.value })} className={inputCls}>
                              {withCurrent([...list], editing[field]).map((v) => (
                                <option key={v} value={v}>
                                  {v}
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>
                      {editError && <p className="text-xs text-red-500">{editError}</p>}
                      <div className="flex gap-2">
                        <button type="submit" disabled={saving} className="px-3 py-1.5 rounded-md bg-[color:var(--accent)] text-white text-xs font-medium disabled:opacity-50">
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button type="button" onClick={() => setEditing(null)} className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs font-medium">
                          Cancel
                        </button>
                      </div>
                    </form>
                  </li>
                ) : (
                <li key={tc._id} className="flex items-center justify-between gap-3 px-4 py-3 bg-[color:var(--bg-surface)] hover:bg-[color:var(--bg-elevated)] group">
                  <div className="min-w-0">
                    <span className="font-medium text-[color:var(--text-primary)] text-sm">{tc.title}</span>
                    {tc.linkedIssueId && (
                      <Link
                        to={`/projects/${projectId}/issues/${encodeURIComponent(tc.linkedIssueId.key)}`}
                        className="ml-2 text-xs text-[color:var(--accent)] hover:underline"
                      >
                        {tc.linkedIssueId.key}
                      </Link>
                    )}
                  </div>
                  <span className="ml-auto text-[color:var(--text-muted)] text-xs shrink-0">{tc.status}</span>
                  {canEdit && (
                    <>
                      <button
                        type="button"
                        onClick={() => startEdit(tc)}
                        className="p-1 rounded text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] opacity-0 group-hover:opacity-100 focus:opacity-100"
                        title="Edit"
                        aria-label={`Edit ${tc.title}`}
                      >
                        <FiEdit2 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(tc)}
                        className="p-1 rounded text-[color:var(--text-muted)] hover:text-red-500 opacity-0 group-hover:opacity-100 focus:opacity-100"
                        title="Delete"
                        aria-label={`Delete ${tc.title}`}
                      >
                        <FiTrash2 className="w-4 h-4" />
                      </button>
                    </>
                  )}
                </li>
                )
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
