import mongoose, { Document, Schema } from 'mongoose';

const orgIdx = { taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } };

export interface IMonitorProject extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  key: string;
  sourceProjectId?: mongoose.Types.ObjectId;
  /** Rotation: whoever is on call gets paged for new errors, regressions and outages. */
  onCall?: { userIds: mongoose.Types.ObjectId[]; rotationDays: number; startsAt: Date; enabled: boolean };
  /** WhatsApp alert settings for the whole project (AUT-421). */
  whatsappAlerts?: IMonitorWhatsappAlerts;
  /** GitHub pushes to these branches count as deploys (AUT-428); empty means the repository's default branch. */
  deployBranches?: string[];
  createdAt: Date;
  updatedAt: Date;
}

export type MonitorWhatsappEditors = 'alert_managers' | 'project_managers' | 'listed_users';

export interface IMonitorWhatsappRecipient {
  _id?: mongoose.Types.ObjectId;
  label: string;
  /** A WhatsApp chat id: a number as 919876543210@c.us, a group as …@g.us, or …@lid. */
  chatId: string;
  /** Triggers this recipient gets. Empty means the project's default triggers. */
  triggers: string[];
  enabled: boolean;
}

export interface IMonitorWhatsappAlerts {
  enabled: boolean;
  recipients: IMonitorWhatsappRecipient[];
  defaultTriggers: string[];
  editors: MonitorWhatsappEditors;
  editorUserIds: mongoose.Types.ObjectId[];
  maxPerHourPerRecipient: number;
  maxPerHourProject: number;
  /** When a recipient hits the hourly cap, the next message says how many were held back. */
  reportHeldBack: boolean;
  updatedAt?: Date;
  updatedBy?: mongoose.Types.ObjectId;
}

const whatsappRecipientSchema = new Schema<IMonitorWhatsappRecipient>({
  label: { type: String, trim: true, default: '' },
  chatId: { type: String, required: true, trim: true },
  triggers: { type: [String], default: [] },
  enabled: { type: Boolean, default: true },
});

const monitorProjectSchema = new Schema<IMonitorProject>(
  {
    ...orgIdx,
    name: { type: String, required: true, trim: true },
    key: { type: String, required: true, trim: true, uppercase: true },
    sourceProjectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    onCall: {
      enabled: { type: Boolean, default: false },
      userIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
      rotationDays: { type: Number, default: 7, min: 1, max: 90 },
      startsAt: { type: Date, default: Date.now },
    },
    deployBranches: { type: [String], default: [] },
    whatsappAlerts: {
      enabled: { type: Boolean, default: false },
      recipients: { type: [whatsappRecipientSchema], default: [] },
      defaultTriggers: { type: [String], default: undefined },
      editors: { type: String, enum: ['alert_managers', 'project_managers', 'listed_users'], default: 'alert_managers' },
      editorUserIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
      maxPerHourPerRecipient: { type: Number, default: 10, min: 1, max: 200 },
      maxPerHourProject: { type: Number, default: 30, min: 1, max: 1000 },
      reportHeldBack: { type: Boolean, default: true },
      updatedAt: { type: Date },
      updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    },
  },
  { timestamps: true }
);
monitorProjectSchema.index({ taskflowOrganizationId: 1, key: 1 }, { unique: true });
monitorProjectSchema.index(
  { taskflowOrganizationId: 1, sourceProjectId: 1 },
  { unique: true, sparse: true }
);
export const MonitorProject = mongoose.model<IMonitorProject>('MonitorProject', monitorProjectSchema);

export type MonitorAppKind = 'web' | 'server' | 'mobile' | 'admin' | 'portal' | 'other';

export interface IMonitorEnvironment extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  projectId: mongoose.Types.ObjectId;
  name: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
}

const environmentSchema = new Schema<IMonitorEnvironment>(
  {
    ...orgIdx,
    projectId: { type: Schema.Types.ObjectId, ref: 'MonitorProject', required: true, index: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true, lowercase: true },
  },
  { timestamps: true }
);
environmentSchema.index({ taskflowOrganizationId: 1, projectId: 1, slug: 1 }, { unique: true });
export const MonitorEnvironment = mongoose.model<IMonitorEnvironment>('MonitorEnvironment', environmentSchema);

export interface IMonitorApp extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  projectId: mongoose.Types.ObjectId;
  environmentId: mongoose.Types.ObjectId;
  name: string;
  kind: MonitorAppKind;
  keyPrefix: string;
  keyHash: string;
  revokedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const appSchema = new Schema<IMonitorApp>(
  {
    ...orgIdx,
    projectId: { type: Schema.Types.ObjectId, ref: 'MonitorProject', required: true, index: true },
    environmentId: { type: Schema.Types.ObjectId, ref: 'MonitorEnvironment', required: true, index: true },
    name: { type: String, required: true, trim: true },
    kind: { type: String, enum: ['web', 'server', 'mobile', 'admin', 'portal', 'other'], default: 'web' },
    keyPrefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true },
    revokedAt: { type: Date },
  },
  { timestamps: true }
);
export const MonitorApp = mongoose.model<IMonitorApp>('MonitorApp', appSchema);

const ttl14 = 14 * 24 * 60 * 60;
const ttl90 = 90 * 24 * 60 * 60;

export const MonitorLog = mongoose.model(
  'MonitorLog',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true, index: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      level: { type: String, default: 'info' },
      message: { type: String, required: true },
      release: { type: String },
      meta: { type: Schema.Types.Mixed },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

export const MonitorErrorEvent = mongoose.model(
  'MonitorErrorEvent',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      fingerprint: { type: String, required: true, index: true },
      type: { type: String },
      message: { type: String, required: true },
      stack: { type: String },
      kind: { type: String, default: 'unhandled' },
      release: { type: String },
      breadcrumbs: { type: [Schema.Types.Mixed], default: [] },
      userAgent: { type: String },
      // Mobile crashes (AUT-432): whether it ended the app, the device, the build and the session it ended.
      fatal: { type: Boolean },
      device: {
        model: { type: String },
        manufacturer: { type: String },
        os: { type: String },
        osVersion: { type: String },
        freeMemoryMb: { type: Number },
        totalMemoryMb: { type: Number },
      },
      build: { type: String },
      sessionId: { type: String },
      userId: { type: String },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  )
    .index({ timestamp: 1 }, { expireAfterSeconds: ttl90 })
    .index({ appId: 1, kind: 1, timestamp: -1 })
);

export const MonitorErrorGroup = mongoose.model(
  'MonitorErrorGroup',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      fingerprint: { type: String, required: true },
      type: { type: String },
      message: { type: String, required: true },
      sampleStack: { type: String },
      kind: { type: String, default: 'unhandled' },
      count: { type: Number, default: 1 },
      status: { type: String, enum: ['open', 'resolved'], default: 'open' },
      firstSeen: { type: Date, default: Date.now },
      lastSeen: { type: Date, default: Date.now, index: true },
      // Incident workflow
      assigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
      acknowledgedAt: { type: Date },
      acknowledgedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      /** Alerts for this group are muted until this time. */
      snoozedUntil: { type: Date },
      /** Set when a resolved group receives a new event. */
      regressedAt: { type: Date },
      resolvedAt: { type: Date },
      linkedIssueId: { type: Schema.Types.ObjectId, ref: 'Issue' },
      linkedIssueKey: { type: String },
      linkedProjectId: { type: Schema.Types.ObjectId, ref: 'Project' },
      /** Set when a rule claimed this group to raise a ticket on its own (AUT-426). */
      autoTicketAt: { type: Date },
      /** The deploy this group first appeared after (AUT-428). */
      firstDeployId: { type: Schema.Types.ObjectId },
      firstDeploySha: { type: String },
      firstDeployUrl: { type: String },
      /** AI root-cause summary (AUT-430). */
      aiSummary: { type: Schema.Types.Mixed },
    },
    { timestamps: true }
  ).index({ appId: 1, fingerprint: 1 }, { unique: true })
);

export const MonitorPresence = mongoose.model(
  'MonitorPresence',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      sessionId: { type: String, required: true },
      userId: { type: String },
      page: { type: String },
      userAgent: { type: String },
      lastSeen: { type: Date, default: Date.now },
    },
    { timestamps: false }
  )
    .index({ lastSeen: 1 }, { expireAfterSeconds: 5 * 60 })
    .index({ appId: 1, sessionId: 1 }, { unique: true })
);

export const MonitorTransaction = mongoose.model(
  'MonitorTransaction',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      name: { type: String, required: true },
      durationMs: { type: Number, required: true },
      status: { type: String },
      release: { type: String },
      // Tracing (AUT-425): child spans, time per span type, and the slowest span.
      traceId: { type: String, index: true },
      spans: { type: [Schema.Types.Mixed], default: undefined },
      spanTotals: { type: Schema.Types.Mixed },
      topOp: { type: String },
      slowestSpan: { type: Schema.Types.Mixed },
      droppedSpans: { type: Number },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

export const MonitorHttpCall = mongoose.model(
  'MonitorHttpCall',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      method: { type: String, default: 'GET' },
      url: { type: String, required: true },
      status: { type: Number },
      durationMs: { type: Number },
      direction: { type: String, enum: ['in', 'out'], default: 'out' },
      release: { type: String },
      /** The caller's IP for incoming calls, for 401/403 bursts (AUT-434). */
      ip: { type: String },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  )
    .index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
    .index({ appId: 1, ip: 1, timestamp: -1 }, { partialFilterExpression: { ip: { $type: 'string' } } })
);

export const MonitorVital = mongoose.model(
  'MonitorVital',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      name: { type: String, enum: ['lcp', 'inp', 'cls', 'ttfb', 'fcp', 'load'], required: true },
      value: { type: Number, required: true },
      release: { type: String },
      // Real user monitoring (AUT-429): the page route, device, browser and connection.
      page: { type: String, index: true },
      device: { type: String },
      browser: { type: String },
      connection: { type: String },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

export const MonitorCustomEvent = mongoose.model(
  'MonitorCustomEvent',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      name: { type: String, required: true },
      props: { type: Schema.Types.Mixed },
      release: { type: String },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

export const MonitorRelease = mongoose.model(
  'MonitorRelease',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      version: { type: String, required: true },
      firstSeen: { type: Date, default: Date.now },
    },
    { timestamps: true }
  ).index({ appId: 1, version: 1 }, { unique: true })
);

export const MonitorUptimeCheck = mongoose.model(
  'MonitorUptimeCheck',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId },
      name: { type: String, required: true },
      url: { type: String, required: true },
      method: { type: String, default: 'GET' },
      expectedStatus: { type: Number, default: 200 },
      intervalMinutes: { type: Number, default: 5 },
      /** Failed attempts in a row, a few seconds apart, before the check counts as down and pages (AUT-441). */
      confirmAttempts: { type: Number, default: 2, min: 1, max: 5 },
      enabled: { type: Boolean, default: true },
      nextRunAt: { type: Date, default: Date.now, index: true },
      // Certificate and domain expiry (AUT-422).
      ssl: {
        validFrom: { type: Date },
        validTo: { type: Date },
        issuer: { type: String },
        subject: { type: String },
        authorized: { type: Boolean },
        error: { type: String },
        checkedAt: { type: Date },
      },
      domain: {
        name: { type: String },
        expiresAt: { type: Date },
        registrar: { type: String },
        error: { type: String },
        checkedAt: { type: Date },
      },
      /** Expiry thresholds already alerted on, e.g. "ssl:2027-03-01:14", so each one fires once. */
      expiryAlertsSent: { type: [String], default: [] },
    },
    { timestamps: true }
  )
);

export const MONITOR_ALERT_TRIGGERS = [
  'error_new',
  'error_spike',
  'log_level',
  'http_status',
  'transaction_slow',
  'vital_threshold',
  'uptime_down',
  'event_name',
  'new_release',
  'cert_expiry',
  'heartbeat_missed',
  'server_metric',
  'server_silent',
  'anomaly',
  // Security monitoring for client apps (AUT-434).
  'security_failed_logins',
  'security_new_location',
  'security_http_burst',
] as const;

export type MonitorAlertTrigger = (typeof MONITOR_ALERT_TRIGGERS)[number];

export interface IMonitorAlertRule extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  projectId: mongoose.Types.ObjectId;
  name: string;
  enabled: boolean;
  trigger: MonitorAlertTrigger;
  environmentId?: mongoose.Types.ObjectId;
  appId?: mongoose.Types.ObjectId;
  recipients: string[];
  /** Where the alert goes. Email is on unless switched off; WhatsApp uses the project's WhatsApp settings (AUT-421). */
  channels?: { email?: boolean; whatsapp?: boolean };
  cooldownMinutes: number;
  /** One alert per incident (AUT-426): on by default. */
  grouping?: { enabled?: boolean; summaryMinutes?: number; quietMinutes?: number };
  /** Raise a ticket when a new error group reaches `minCount` events (AUT-426). */
  autoTicket?: { enabled?: boolean; minCount?: number; pmProjectId?: string };
  /** Alerts held back by grouping since the rule was made. */
  heldBackCount?: number;
  lastFiredAt?: Date;
  lastError?: string;
  fireCount: number;
  subjectTemplate: string;
  bodyTemplate: string;
  conditions: {
    logLevels?: string[];
    messageContains?: string;
    minCount?: number;
    windowMinutes?: number;
    httpStatusMin?: number;
    httpStatusMax?: number;
    durationMs?: number;
    vitalName?: string;
    vitalGte?: number;
    /** vital_threshold for one page route only (AUT-429). */
    page?: string;
    eventName?: string;
    uptimeFailStreak?: number;
    /** cert_expiry: days before expiry to alert at (default 30, 14, 7, 1), and which expiries. */
    expiryDays?: number[];
    expiryKinds?: Array<'ssl' | 'domain'>;
    alertInvalid?: boolean;
    /** heartbeat_missed (AUT-423): one heartbeat only, and whether fail pings and recoveries alert too. */
    heartbeatId?: string;
    alertOnFail?: boolean;
    notifyRecovery?: boolean;
    /** server_metric / server_silent (AUT-424). */
    metric?: 'disk' | 'cpu' | 'memory';
    thresholdPercent?: number;
    forMinutes?: number;
    silentMinutes?: number;
    /** anomaly (AUT-427). */
    anomalyMetrics?: string[];
    anomalyDirection?: 'both' | 'spike' | 'drop';
    sensitivity?: 'low' | 'medium' | 'high';
    learningDays?: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

const alertRuleSchema = new Schema<IMonitorAlertRule>(
  {
    ...orgIdx,
    projectId: { type: Schema.Types.ObjectId, ref: 'MonitorProject', required: true, index: true },
    name: { type: String, required: true, trim: true },
    enabled: { type: Boolean, default: true },
    trigger: { type: String, enum: MONITOR_ALERT_TRIGGERS, required: true },
    environmentId: { type: Schema.Types.ObjectId, ref: 'MonitorEnvironment' },
    appId: { type: Schema.Types.ObjectId, ref: 'MonitorApp' },
    recipients: { type: [String], default: [] },
    channels: {
      email: { type: Boolean, default: true },
      whatsapp: { type: Boolean, default: false },
    },
    cooldownMinutes: { type: Number, default: 15 },
    grouping: {
      enabled: { type: Boolean, default: true },
      summaryMinutes: { type: Number, default: 60 },
      quietMinutes: { type: Number, default: 60 },
    },
    autoTicket: {
      enabled: { type: Boolean, default: false },
      minCount: { type: Number, default: 10 },
      pmProjectId: { type: String },
    },
    heldBackCount: { type: Number, default: 0 },
    lastFiredAt: { type: Date },
    lastError: { type: String },
    fireCount: { type: Number, default: 0 },
    subjectTemplate: { type: String, default: '[Monitor] {{project}} · {{trigger}}' },
    bodyTemplate: { type: String, default: '' },
    conditions: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);
alertRuleSchema.index({ projectId: 1, enabled: 1, trigger: 1 });
export const MonitorAlertRule = mongoose.model<IMonitorAlertRule>('MonitorAlertRule', alertRuleSchema);

export const MonitorAlertDelivery = mongoose.model(
  'MonitorAlertDelivery',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      // No rule for messages sent by an event such as a ticket raised from an error group (AUT-421).
      ruleId: { type: Schema.Types.ObjectId, index: true },
      channel: { type: String, enum: ['email', 'whatsapp'], default: 'email' },
      trigger: { type: String },
      subject: { type: String },
      recipients: { type: [String], default: [] },
      summary: { type: String },
      ok: { type: Boolean, default: true },
      error: { type: String },
      /** WhatsApp messages not sent because of the hourly cap. */
      heldBack: { type: Number, default: 0 },
      /** A "still happening" summary, and how many alerts grouping held back before it (AUT-426). */
      stillHappening: { type: Boolean },
      groupedCount: { type: Number, default: 0 },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })
);

/** Hourly WhatsApp send counters per project and per chat (AUT-421). */
export const MonitorWhatsappCounter = mongoose.model(
  'MonitorWhatsappCounter',
  new Schema(
    {
      key: { type: String, required: true, unique: true },
      sent: { type: Number, default: 0 },
      held: { type: Number, default: 0 },
      createdAt: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ createdAt: 1 }, { expireAfterSeconds: 3 * 24 * 60 * 60 })
);

export const MonitorUptimeSample = mongoose.model(
  'MonitorUptimeSample',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      checkId: { type: Schema.Types.ObjectId, required: true, index: true },
      ok: { type: Boolean, required: true },
      status: { type: Number },
      latencyMs: { type: Number },
      error: { type: String },
      /** Attempts made for this result (AUT-441): more than one when a failure was tried again. */
      attempts: { type: Number },
      /** Taken during a maintenance window (AUT-433): left out of uptime, SLOs and outages. */
      maintenance: { type: Boolean },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

/** Heartbeat checks for cron jobs and workers (AUT-423). */
export const MonitorHeartbeat = mongoose.model(
  'MonitorHeartbeat',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, ref: 'MonitorProject', required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId },
      name: { type: String, required: true, trim: true },
      /** Secret part of the ping URL. */
      token: { type: String, required: true, unique: true },
      schedule: {
        type: { type: String, enum: ['interval', 'cron'], default: 'interval' },
        intervalMinutes: { type: Number },
        cron: { type: String },
        timezone: { type: String },
      },
      graceMinutes: { type: Number, default: 5 },
      enabled: { type: Boolean, default: true },
      status: { type: String, enum: ['new', 'up', 'late', 'failed'], default: 'new' },
      nextDueAt: { type: Date, index: true },
      lastPingAt: { type: Date },
      lastStartAt: { type: Date },
      lastSuccessAt: { type: Date },
      lastFailAt: { type: Date },
      lastDurationMs: { type: Number },
      missedRuns: { type: Number, default: 0 },
    },
    { timestamps: true }
  )
);

export const MonitorHeartbeatPing = mongoose.model(
  'MonitorHeartbeatPing',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      heartbeatId: { type: Schema.Types.ObjectId, required: true, index: true },
      kind: { type: String, enum: ['start', 'success', 'fail', 'missed'], required: true },
      durationMs: { type: Number },
      message: { type: String },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  ).index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

/** A host that sends server metrics (AUT-424). */
export const MonitorServer = mongoose.model(
  'MonitorServer',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true, index: true },
      host: { type: String, required: true },
      os: { type: String },
      cpus: { type: Number },
      firstSeenAt: { type: Date },
      lastSeenAt: { type: Date, index: true },
      /** Set when the server stopped reporting and server_silent fired; cleared when it reports again. */
      silentSince: { type: Date, default: null },
      lastMetrics: { type: Schema.Types.Mixed },
    },
    { timestamps: true }
  ).index({ appId: 1, host: 1 }, { unique: true })
);

export const MonitorMetric = mongoose.model(
  'MonitorMetric',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId, required: true },
      serverId: { type: Schema.Types.ObjectId, required: true },
      host: { type: String },
      cpuPercent: { type: Number },
      memPercent: { type: Number },
      diskPercent: { type: Number },
      load1: { type: Number },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  )
    .index({ serverId: 1, timestamp: 1 })
    .index({ timestamp: 1 }, { expireAfterSeconds: ttl14 })
);

/** One open problem per alert rule (AUT-426): alerts for it after the first are held and summed up. */
export const MonitorAlertIncident = mongoose.model(
  'MonitorAlertIncident',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      ruleId: { type: Schema.Types.ObjectId, required: true },
      key: { type: String, required: true },
      openedAt: { type: Date, required: true },
      lastEventAt: { type: Date, required: true },
      lastNotifiedAt: { type: Date, required: true },
      held: { type: Number, default: 0 },
      events: { type: Number, default: 0 },
      closedAt: { type: Date, default: null },
    },
    { timestamps: false }
  )
    .index({ ruleId: 1, key: 1 }, { unique: true })
    .index({ projectId: 1, key: 1 })
    .index({ lastEventAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })
);

/** Each app's totals per hour, kept for anomaly baselines (AUT-427). */
export const MonitorHourlyStat = mongoose.model(
  'MonitorHourlyStat',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      appId: { type: Schema.Types.ObjectId, required: true },
      hourStart: { type: Date, required: true },
      requests: { type: Number, default: 0 },
      errors: { type: Number, default: 0 },
      failedHttp: { type: Number, default: 0 },
      avgDurationMs: { type: Number, default: 0 },
      checked: { type: Boolean, default: false },
    },
    { timestamps: false }
  )
    .index({ appId: 1, hourStart: 1 }, { unique: true })
    .index({ hourStart: 1 }, { expireAfterSeconds: 120 * 24 * 60 * 60 })
);

/** A deploy with its commit (AUT-428). */
export const MonitorDeploy = mongoose.model(
  'MonitorDeploy',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId },
      sha: { type: String, required: true },
      branch: { type: String },
      author: { type: String },
      message: { type: String },
      environment: { type: String, default: 'production' },
      repo: { type: String },
      commitUrl: { type: String },
      release: { type: String },
      source: { type: String, enum: ['ci', 'github', 'manual'], default: 'ci' },
      deployedAt: { type: Date, required: true },
    },
    { timestamps: true }
  )
    .index({ projectId: 1, sha: 1, environment: 1 }, { unique: true })
    .index({ projectId: 1, deployedAt: -1 })
);

/** A service level objective for a project, an uptime check or an app (AUT-431). */
export const MonitorSlo = mongoose.model(
  'MonitorSlo',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      name: { type: String, required: true, trim: true },
      /** uptime: share of checks that passed; latency: share of requests at or under thresholdMs; error_rate: share of requests without a 5xx. */
      kind: { type: String, enum: ['uptime', 'latency', 'error_rate'], required: true },
      /** The share that has to be good, in percent (99.9 for uptime, 95 for a p95 target, 99 for errors under 1%). */
      target: { type: Number, required: true, min: 1, max: 100 },
      thresholdMs: { type: Number },
      checkId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId },
      enabled: { type: Boolean, default: true },
    },
    { timestamps: true }
  )
);

/** Good and total counts of one SLO for one day, kept long term (AUT-431). */
export const MonitorSloDaily = mongoose.model(
  'MonitorSloDaily',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      sloId: { type: Schema.Types.ObjectId, required: true },
      day: { type: String, required: true },
      good: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
      final: { type: Boolean, default: false },
    },
    { timestamps: false }
  ).index({ sloId: 1, day: 1 }, { unique: true })
);

/** One uptime check's totals for one day, kept long term so monthly and yearly uptime survive sample expiry (AUT-431). */
export const MonitorUptimeDaily = mongoose.model(
  'MonitorUptimeDaily',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      checkId: { type: Schema.Types.ObjectId, required: true },
      day: { type: String, required: true },
      up: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
      downMinutes: { type: Number, default: 0 },
      avgLatencyMs: { type: Number },
      final: { type: Boolean, default: false },
    },
    { timestamps: false }
  )
    .index({ checkId: 1, day: 1 }, { unique: true })
    .index({ projectId: 1, day: 1 })
);

/** One stretch of an uptime check being down, from the first failed check to the next passing one (AUT-431). */
export const MonitorOutage = mongoose.model(
  'MonitorOutage',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      checkId: { type: Schema.Types.ObjectId, required: true },
      startedAt: { type: Date, required: true },
      endedAt: { type: Date },
      lastError: { type: String },
      failedChecks: { type: Number, default: 1 },
    },
    { timestamps: false }
  )
    .index({ checkId: 1, endedAt: 1 })
    .index({ projectId: 1, startedAt: -1 })
);

/** One run of a mobile app, for crash-free sessions and users per release (AUT-432). */
export const MonitorAppSession = mongoose.model(
  'MonitorAppSession',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true },
      sessionId: { type: String, required: true },
      userId: { type: String },
      /** The user if known, else the install, so crash-free users count each person or device once. */
      userKey: { type: String },
      release: { type: String },
      build: { type: String },
      os: { type: String },
      osVersion: { type: String },
      deviceModel: { type: String },
      startedAt: { type: Date, required: true },
      crashed: { type: Boolean, default: false },
      crashKind: { type: String },
      crashedAt: { type: Date },
    },
    { timestamps: false }
  )
    .index({ appId: 1, sessionId: 1 }, { unique: true })
    .index({ projectId: 1, startedAt: -1 })
    .index({ startedAt: 1 }, { expireAfterSeconds: ttl90 })
);

/** A planned maintenance window (AUT-433): alerts are held and uptime failures don't count while it is open. */
export const MonitorMaintenanceWindow = mongoose.model(
  'MonitorMaintenanceWindow',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId },
      checkId: { type: Schema.Types.ObjectId },
      reason: { type: String, required: true },
      /** The first occurrence; a repeating window recurs with the same length. */
      startsAt: { type: Date, required: true },
      endsAt: { type: Date, required: true },
      repeat: { type: String, enum: ['none', 'daily', 'weekly'], default: 'none' },
      repeatUntil: { type: Date },
      /** An occurrence of a repeating window that was ended early or skipped. */
      skippedStarts: { type: [Date], default: [] },
      showOnStatusPage: { type: Boolean, default: true },
      source: { type: String, enum: ['ui', 'api'], default: 'ui' },
      createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
      createdByAppId: { type: Schema.Types.ObjectId },
      /** Alerts held back while the window was open. */
      heldAlerts: { type: Number, default: 0 },
      /** End of the last occurrence whose checks were re-run when it closed. */
      lastEndHandledAt: { type: Date },
    },
    { timestamps: true }
  ).index({ projectId: 1, endsAt: -1 })
);

/** A sign-in event from a client app (AUT-434): login success or failure, password reset. */
export const MonitorAuthEvent = mongoose.model(
  'MonitorAuthEvent',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId, required: true },
      event: { type: String, enum: ['login_success', 'login_failure', 'password_reset'], required: true },
      userId: { type: String },
      ip: { type: String },
      ipRange: { type: String },
      country: { type: String },
      userAgent: { type: String },
      reason: { type: String },
      timestamp: { type: Date, default: Date.now },
    },
    { timestamps: false }
  )
    .index({ timestamp: 1 }, { expireAfterSeconds: ttl90 })
    .index({ appId: 1, userId: 1, event: 1, timestamp: -1 })
    .index({ appId: 1, ip: 1, event: 1, timestamp: -1 })
);

/** Where a client app's user has signed in from before, to spot a new country or IP range (AUT-434). */
export const MonitorAuthProfile = mongoose.model(
  'MonitorAuthProfile',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true },
      appId: { type: Schema.Types.ObjectId, required: true },
      userId: { type: String, required: true },
      countries: { type: [String], default: [] },
      ranges: { type: [String], default: [] },
      successes: { type: Number, default: 0 },
      lastSeen: { type: Date },
    },
    { timestamps: false }
  )
    .index({ appId: 1, userId: 1 }, { unique: true })
    .index({ lastSeen: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 })
);

/** Something suspicious Monitor flagged in a client app (AUT-434). */
export const MonitorSecurityFlag = mongoose.model(
  'MonitorSecurityFlag',
  new Schema(
    {
      ...orgIdx,
      projectId: { type: Schema.Types.ObjectId, required: true, index: true },
      environmentId: { type: Schema.Types.ObjectId },
      appId: { type: Schema.Types.ObjectId, required: true },
      kind: { type: String, enum: ['failed_logins_user', 'failed_logins_ip', 'new_country', 'new_ip_range', 'http_denied_burst'], required: true },
      /** The user id or IP the flag is about. */
      key: { type: String, required: true },
      userId: { type: String },
      ip: { type: String },
      country: { type: String },
      count: { type: Number, default: 1 },
      windowMinutes: { type: Number },
      firstAt: { type: Date, required: true },
      lastAt: { type: Date, required: true },
      detail: { type: String },
      status: { type: String, enum: ['open', 'dismissed'], default: 'open' },
    },
    { timestamps: false }
  )
    .index({ lastAt: 1 }, { expireAfterSeconds: ttl90 })
    .index({ projectId: 1, lastAt: -1 })
    .index({ appId: 1, kind: 1, key: 1, lastAt: -1 })
);
