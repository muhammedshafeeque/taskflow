import { z } from 'zod';

export const createOrganizationBody = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  /** What the new workspace starts with (AUT-344); missing ones come from the creator's current workspace. */
  baseCurrencyCode: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Use a three-letter currency code').optional(),
  country: z.string().trim().max(100).optional(),
  countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
  timezone: z.string().trim().max(64).optional(),
});

export const organizationIdParam = z.object({
  id: z.string().min(1),
});

export type CreateOrganizationInput = z.infer<typeof createOrganizationBody>;

export const inviteTfOrgMemberBody = z.object({
  email: z.string().email(),
  role: z.enum(['org_admin', 'org_member']).optional(),
});

export const updateTfOrgMemberBody = z
  .object({
    role: z.enum(['org_admin', 'org_member']).optional(),
    /** A role held in this workspace only (AUT-347). */
    roleId: z.string().min(1).optional(),
  })
  .refine((b) => b.role !== undefined || b.roleId !== undefined, { message: 'Send role or roleId' });

export const updateOrganizationBody = z
  .object({
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    status: z.enum(['active', 'archived']).optional(),
    slug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/, 'Use letters, numbers and dashes').optional(),
    logoUrl: z.string().trim().max(2000).nullable().optional(),
    /** Platform admins only (AUT-349). */
    seatLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'At least one field is required',
  });

export type InviteTfOrgMemberInput = z.infer<typeof inviteTfOrgMemberBody>;
export type UpdateTfOrgMemberInput = z.infer<typeof updateTfOrgMemberBody>;
export type UpdateOrganizationInput = z.infer<typeof updateOrganizationBody>;
