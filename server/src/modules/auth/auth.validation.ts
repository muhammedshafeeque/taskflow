import { z } from 'zod';

export const registerSchema = z.object({
  body: z.object({
    email: z.string().email(),
    password: z.string().min(1).max(256), // the password rules (AUT-175) check the rest
    name: z.string().min(1),
    // role is never accepted from public signup — always 'user'
  }),
});

export const loginSchema = z.object({
  body: z.object({
    email: z.string().email(),
    password: z.string().min(1),
  }),
});

export const logoutSchema = z.object({
  body: z.object({
    refreshToken: z.string().max(4000).optional(),
  }),
});

export const refreshSchema = z.object({
  body: z.object({
    refreshToken: z.string().min(1),
  }),
});

export const changePasswordSchema = z.object({
  body: z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(1).max(256), // the password rules (AUT-175) check the rest
  }),
});

export const setPasswordSchema = z.object({
  body: z.object({
    newPassword: z.string().min(1).max(256), // the password rules (AUT-175) check the rest
    currentPassword: z.string().min(1).optional(),
  }),
});

export const forgotPasswordSchema = z.object({
  body: z.object({
    email: z.string().trim().email().transform((s) => s.toLowerCase()),
  }),
});

export const resetPasswordSchema = z.object({
  body: z.object({
    token: z.string().min(1),
    newPassword: z.string().min(1).max(256), // the password rules (AUT-175) check the rest
  }),
});

export const updateProfileSchema = z.object({
  body: z.object({
    name: z.string().min(1).optional(),
    avatarUrl: z
      .string()
      .optional()
      .refine((v) => !v || v === '' || v.startsWith('/api/uploads/'), {
        message: 'avatarUrl must be empty or a valid upload path',
      }),
  }),
});

export const microsoftSsoSchema = z.object({
  body: z.object({
    code: z.string().min(1),
    redirectUri: z.string().url().optional(),
    state: z.string().min(8).optional(),
  }),
});

export const microsoftSsoAuthorizeUrlQuerySchema = z.object({
  query: z.object({
    redirectUri: z.string().url().optional(),
  }),
});

export const ideAuthStartSchema = z.object({
  body: z.object({
    redirectUri: z.string().min(1),
    state: z.string().min(8),
  }),
});

export const ideAuthApproveSchema = z.object({
  body: z.object({
    sid: z.string().min(1),
  }),
});

export const ideAuthExchangeSchema = z.object({
  body: z.object({
    code: z.string().min(1),
    state: z.string().min(8),
  }),
});

export type RegisterInput = z.infer<typeof registerSchema>['body'];
export type LoginInput = z.infer<typeof loginSchema>['body'];
export type RefreshInput = z.infer<typeof refreshSchema>['body'];
export type MicrosoftSsoInput = z.infer<typeof microsoftSsoSchema>['body'];
export type MicrosoftSsoAuthorizeUrlQuery = z.infer<typeof microsoftSsoAuthorizeUrlQuerySchema>['query'];
export type IdeAuthStartInput = z.infer<typeof ideAuthStartSchema>['body'];
export type IdeAuthApproveInput = z.infer<typeof ideAuthApproveSchema>['body'];
export type IdeAuthExchangeInput = z.infer<typeof ideAuthExchangeSchema>['body'];
