import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const sendPaWhatsappText = jest.fn().mockResolvedValue(undefined);
jest.mock('../../services/paWhatsapp.service', () => ({
  paWhatsappEnabled: () => true,
  sendPaWhatsappText: (...a: unknown[]) => sendPaWhatsappText(...a),
}));

import { Organization } from '../organizations/organization.model';
import { MonitorAlertDelivery, MonitorProject } from './monitor.models';
import { getWhatsappAlertSettings, sendWhatsappAlert, updateWhatsappAlertSettings } from './whatsappAlerts.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let projectId = '';
const alertManager = { id: String(new mongoose.Types.ObjectId()), permissions: ['taskflow.monitor.alert.manage'] };
const projectManager = { id: String(new mongoose.Types.ObjectId()), permissions: ['taskflow.monitor.project.manage'] };

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  sendPaWhatsappText.mockClear();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  ws = String(org._id);
  const p = await MonitorProject.create({ taskflowOrganizationId: org._id, name: 'Super 20', key: 'S20' });
  projectId = String(p._id);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('WhatsApp alerts (AUT-421)', () => {
  it('saves per-project settings and reads them back the same way the UI and MCP do', async () => {
    const saved = await updateWhatsappAlertSettings(
      ws,
      projectId,
      { enabled: true, recipients: [{ label: 'Ops', number: '+91 98765 43210', triggers: ['uptime_down'] }], maxPerHourPerRecipient: 5 },
      alertManager
    );
    expect(saved).toMatchObject({ enabled: true, maxPerHourPerRecipient: 5, maxPerHourProject: 30, canEdit: true });
    expect(saved.recipients[0]).toMatchObject({ label: 'Ops', chatId: '919876543210@c.us', number: '+919876543210', triggers: ['uptime_down'] });
    const read = await getWhatsappAlertSettings(ws, projectId, { id: 'v', permissions: ['taskflow.monitor.alert.read'] });
    expect(read.canEdit).toBe(false);
    expect(read.recipients).toHaveLength(1);
  });

  it('refuses bad numbers, unknown triggers and editor changes by non-managers', async () => {
    await expect(updateWhatsappAlertSettings(ws, projectId, { recipients: [{ number: '123' }] }, alertManager)).rejects.toThrow(/country code/);
    await expect(updateWhatsappAlertSettings(ws, projectId, { defaultTriggers: ['nope'] }, alertManager)).rejects.toThrow(/Unknown trigger/);
    await expect(updateWhatsappAlertSettings(ws, projectId, { editors: 'project_managers' }, alertManager)).rejects.toThrow(/manage this Monitor project/);
    await updateWhatsappAlertSettings(ws, projectId, { editors: 'project_managers' }, projectManager);
    await expect(updateWhatsappAlertSettings(ws, projectId, { enabled: true }, alertManager)).rejects.toThrow(/cannot change/);
  });

  it('keeps to the hourly cap and reports what it held back in the next message', async () => {
    await updateWhatsappAlertSettings(
      ws,
      projectId,
      { enabled: true, recipients: [{ number: '+919876543210' }], maxPerHourPerRecipient: 2, reportHeldBack: true },
      alertManager
    );
    const send = () => sendWhatsappAlert({ projectId, trigger: 'uptime_down', summary: 'down', link: 'https://x' });
    expect(await send()).toEqual({ sent: 1, heldBack: 0, failed: 0 });
    expect(await send()).toEqual({ sent: 1, heldBack: 0, failed: 0 });
    expect(await send()).toEqual({ sent: 0, heldBack: 1, failed: 0 });
    expect(sendPaWhatsappText).toHaveBeenCalledTimes(2);
    expect(await sendWhatsappAlert({ projectId, trigger: 'log_level', summary: 'x', link: 'https://x' })).toEqual({ sent: 0, heldBack: 0, failed: 0 });
    const deliveries = await MonitorAlertDelivery.find({ projectId, channel: 'whatsapp' }).lean();
    expect(deliveries.filter((d) => d.ok && !d.heldBack)).toHaveLength(2);
    expect(deliveries.find((d) => d.heldBack === 1)).toBeTruthy();
  });
});
