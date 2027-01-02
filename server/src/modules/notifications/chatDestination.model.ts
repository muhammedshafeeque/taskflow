import mongoose, { Document, Schema } from 'mongoose';

/**
 * A workspace's own chat destinations (AUT-438). Each workspace connects its own Slack bot and channel,
 * Teams and Discord webhooks and Telegram bot and chat, and picks which events go there. Secrets are kept
 * encrypted (secretCrypto); only their last four characters are shown back.
 */
export interface IChatChannelConfig {
  /** Encrypted bot token (Slack, Telegram) or webhook address (Teams, Discord). */
  secretEnc?: string | null;
  secretLast4?: string | null;
  /** Slack channel id or #name, Telegram chat id or @channel. Not used by Teams and Discord. */
  target?: string | null;
  /** Events posted to the workspace's channel. Empty: nothing goes to the channel. */
  events: string[];
}

export interface IWorkspaceChatDestination extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  slack: IChatChannelConfig;
  teams: IChatChannelConfig;
  telegram: IChatChannelConfig;
  discord: IChatChannelConfig;
  updatedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const channelSchema = new Schema<IChatChannelConfig>(
  {
    secretEnc: { type: String, default: null },
    secretLast4: { type: String, default: null },
    target: { type: String, default: null, maxlength: 200 },
    events: { type: [String], default: [] },
  },
  { _id: false }
);

const schema = new Schema<IWorkspaceChatDestination>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true, index: true },
    slack: { type: channelSchema, default: () => ({}) },
    teams: { type: channelSchema, default: () => ({}) },
    telegram: { type: channelSchema, default: () => ({}) },
    discord: { type: channelSchema, default: () => ({}) },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

export const WorkspaceChatDestination = mongoose.model<IWorkspaceChatDestination>('WorkspaceChatDestination', schema);
