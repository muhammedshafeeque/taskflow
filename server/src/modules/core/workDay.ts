/**
 * AUT-244: how many hours make a working day in a workspace, for "1d" in work logs and estimates. The company's own
 * choice, else HR's expected weekly hours spread over the working days of the week, else 8.
 */
import mongoose from 'mongoose';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { HrmsSettings } from '../hrms/models/hrmsPolicy.model';
import { DEFAULT_HOURS_PER_DAY } from '../../shared/workDuration';

const quarter = (h: number) => Math.round(h * 4) / 4;

export function hoursPerDayFrom(company: { hoursPerDay?: number | null } | null | undefined, hr: { expectedWeeklyHours?: number | null; weekendDays?: number[] | null } | null | undefined): number {
  if (company?.hoursPerDay && company.hoursPerDay > 0) return company.hoursPerDay;
  const workingDays = 7 - new Set((hr?.weekendDays ?? [0, 6]).filter((d) => d >= 0 && d <= 6)).size;
  if (hr?.expectedWeeklyHours && hr.expectedWeeklyHours > 0 && workingDays > 0) {
    const h = quarter(hr.expectedWeeklyHours / workingDays);
    if (h >= 1 && h <= 24) return h;
  }
  return DEFAULT_HOURS_PER_DAY;
}

export async function hoursPerDayOf(orgId: unknown): Promise<number> {
  if (!orgId || !mongoose.Types.ObjectId.isValid(String(orgId))) return DEFAULT_HOURS_PER_DAY;
  const oid = new mongoose.Types.ObjectId(String(orgId));
  const [company, hr] = await Promise.all([
    CoreCompanySettings.findOne({ taskflowOrganizationId: oid }).select('hoursPerDay').lean(),
    HrmsSettings.findOne({ taskflowOrganizationId: oid }).select('expectedWeeklyHours weekendDays').lean(),
  ]);
  return hoursPerDayFrom(company, hr as never);
}
