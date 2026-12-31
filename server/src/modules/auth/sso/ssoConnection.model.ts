import mongoose, { Schema } from 'mongoose';

/**
 * AUT-177: a workspace's own single sign-on, set up in Core → Security instead of server settings.
 * OpenID Connect works with Okta, OneLogin, Entra ID, Google Workspace, Auth0, Keycloak and others.
 */
export interface ISsoConnection {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** In the sign-in address: /api/auth/sso/<slug>/start. */
  slug: string;
  name: string;
  protocol: 'oidc' | 'saml';
  enabled: boolean;
  /** OpenID Connect: the provider's discovery address (…/.well-known/openid-configuration) or its issuer. */
  issuer?: string;
  clientId?: string;
  /** SAML 2.0 (AUT-324): the provider's sign-in address, its signing certificates (base64) and optionally its entity id. */
  samlEntryPoint?: string | null;
  samlCerts?: string[];
  samlIdpEntityId?: string | null;
  /** Encrypted. */
  clientSecret?: string | null;
  scopes: string[];
  /** Emails that may sign in here, by domain; empty: any email the provider vouches for. */
  allowedDomains: string[];
  /** Entra ID directories (tid) that may sign in; empty: any. */
  allowedTenants: string[];
  /** Staff of this workspace must sign in here; passwords stop working for them except the break-glass people. */
  ssoOnly: boolean;
  breakGlassUserIds: mongoose.Types.ObjectId[];
  /** Create an account on first sign-in (just in time). */
  autoCreate: boolean;
  /** The ID token claim that lists groups. */
  groupsClaim: string;
  /** Provider group → role, first match wins; no match: defaultRoleId, else the platform default. */
  groupRoles: Array<{ group: string; roleId: mongoose.Types.ObjectId }>;
  defaultRoleId?: mongoose.Types.ObjectId | null;
  /** SCIM 2.0 provisioning: a hashed bearer token. */
  scimTokenHash?: string | null;
  scimTokenHint?: string | null;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ISsoConnection>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    protocol: { type: String, enum: ['oidc', 'saml'], default: 'oidc' },
    enabled: { type: Boolean, default: false },
    issuer: { type: String, trim: true, required: function (this: { protocol?: string }) { return this.protocol !== 'saml'; } },
    clientId: { type: String, trim: true, required: function (this: { protocol?: string }) { return this.protocol !== 'saml'; } },
    samlEntryPoint: { type: String, default: null },
    samlCerts: { type: [String], default: undefined },
    samlIdpEntityId: { type: String, default: null },
    clientSecret: { type: String, default: null, select: false },
    scopes: { type: [String], default: ['openid', 'email', 'profile'] },
    allowedDomains: { type: [String], default: [] },
    allowedTenants: { type: [String], default: [] },
    ssoOnly: { type: Boolean, default: false },
    breakGlassUserIds: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    autoCreate: { type: Boolean, default: true },
    groupsClaim: { type: String, default: 'groups' },
    groupRoles: { type: [new Schema({ group: String, roleId: { type: Schema.Types.ObjectId, ref: 'Role' } }, { _id: false })], default: [] },
    defaultRoleId: { type: Schema.Types.ObjectId, ref: 'Role', default: null },
    scimTokenHash: { type: String, default: null, select: false, index: true },
    scimTokenHint: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const SsoConnection = mongoose.model<ISsoConnection>('SsoConnection', schema);
