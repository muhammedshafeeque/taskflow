import express from 'express';
import request from 'supertest';

// AUT-223: logging time from My work needs the same permission as the issue's own work log route.
const perms: { current: string[] } = { current: [] };
const projectWritable = jest.fn().mockResolvedValue(undefined);
const createWorkLog = jest.fn().mockResolvedValue({ _id: 'log1' });

jest.mock('../../middleware/auth.middleware', () => ({
  authMiddleware: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: 'u1', permissions: [] };
    req.activeOrganizationId = 'o1';
    next();
  },
}));
jest.mock('../../middleware/requireTaskflowUser', () => ({ requireTaskflowUser: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../issues/issue.model', () => ({
  Issue: { findById: () => ({ select: () => ({ lean: async () => ({ project: 'p1' }) }) }) },
}));
jest.mock('../../middleware/requireProjectPermission', () => ({
  ...jest.requireActual('../../middleware/requireProjectPermission'),
  getProjectPermissionsForUser: jest.fn(async () => perms.current),
}));
jest.mock('../projects/projectArchiveGuard', () => ({
  ...jest.requireActual('../projects/projectArchiveGuard'),
  assertProjectWritable: (id: unknown) => projectWritable(id),
}));
// The issue's workspace check (AUT-338): the project is in the active workspace.
jest.mock('../projects/project.model', () => ({ Project: { exists: jest.fn().mockResolvedValue({ _id: 'p1' }) } }));
jest.mock('../workLogs/workLogs.service', () => ({ create: (...args: unknown[]) => createWorkLog(...args) }));
const updateIssue = jest.fn().mockResolvedValue({ _id: 'i1', status: 'Done' });
jest.mock('../issues/issues.service', () => ({ update: (...args: unknown[]) => updateIssue(...args) }));

import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { ApiError } from '../../utils/ApiError';
import { errorHandler } from '../../middleware/errorHandler';
import { meRoutes } from './me.routes';

const app = express();
app.use(express.json());
app.use('/me', meRoutes);
app.use(errorHandler);

const READ = PROJECT_PERMISSIONS.ISSUE.ISSUE.READ;
const LOG = PROJECT_PERMISSIONS.WORK_LOG.WORK_LOG.CREATE;

beforeEach(() => {
  createWorkLog.mockClear();
  updateIssue.mockClear();
  projectWritable.mockReset().mockResolvedValue(undefined);
});

describe('POST /me/work/:issueId/time', () => {
  it('refuses someone who can only read the issue', async () => {
    perms.current = [READ];
    const res = await request(app).post('/me/work/i1/time').send({ minutes: 30 });
    expect(res.status).toBe(403);
    expect(createWorkLog).not.toHaveBeenCalled();
  });

  it('logs time with the work log create permission', async () => {
    perms.current = [READ, LOG];
    const res = await request(app).post('/me/work/i1/time').send({ minutes: 30 });
    expect(res.status).toBe(201);
    expect(createWorkLog).toHaveBeenCalledWith('i1', 'u1', 30, expect.any(Date), undefined, expect.objectContaining({ memberPermissions: [READ, LOG] }));
  });

  it('keeps archived projects read-only, like the issue route', async () => {
    perms.current = [READ, LOG];
    projectWritable.mockRejectedValue(new ApiError(409, 'Project is archived'));
    const res = await request(app).post('/me/work/i1/time').send({ minutes: 30 });
    expect(res.status).toBe(409);
    expect(createWorkLog).not.toHaveBeenCalled();
  });
});

// AUT-352: the status change from My work goes through the same checks as the issue route.
describe('PATCH /me/work/:issueId/status', () => {
  const UPDATE = PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE;
  it('refuses someone who can only read the issue', async () => {
    perms.current = [READ];
    const res = await request(app).patch('/me/work/i1/status').send({ status: 'Done' });
    expect(res.status).toBe(403);
    expect(updateIssue).not.toHaveBeenCalled();
  });

  it('changes the status with issue update', async () => {
    perms.current = [READ, UPDATE];
    const res = await request(app).patch('/me/work/i1/status').send({ status: 'Done' });
    expect(res.status).toBe(200);
    expect(updateIssue).toHaveBeenCalledWith('i1', { status: 'Done' }, 'u1');
  });

  it('keeps archived projects read-only', async () => {
    perms.current = [READ, UPDATE];
    projectWritable.mockRejectedValue(new ApiError(409, 'Project is archived'));
    const res = await request(app).patch('/me/work/i1/status').send({ status: 'Done' });
    expect(res.status).toBe(409);
    expect(updateIssue).not.toHaveBeenCalled();
  });
});
