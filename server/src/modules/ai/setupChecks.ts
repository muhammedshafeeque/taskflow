import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { registerSetupCheck } from '../core/setupRegistry';
import { providerOf, settingsOf } from './layer/ai.layer';

registerSetupCheck({
  id: 'ai.limit',
  module: 'core',
  label: 'AI limits',
  link: '/core/ai',
  permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.AI.MANAGE],
  async run(orgId) {
    const s = await settingsOf(orgId);
    if (!s.enabled) return { status: 'ok' };
    if (!providerOf(s)) return s.provider ? { status: 'missing', message: 'The AI provider chosen for this workspace has no key, so AI features do not work.' } : { status: 'ok' };
    return s.monthlyTokens === null ? { status: 'warning', message: 'AI is on without a monthly limit, so nothing stops its cost from growing.' } : { status: 'ok' };
  },
});
