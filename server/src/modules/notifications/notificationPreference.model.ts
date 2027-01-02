import mongoose, { Document, Schema } from 'mongoose';
import { NOTIFICATION_EVENTS, type NotificationEventKey, type NotificationMethodState } from '../../shared/constants/notificationCatalog';

export interface INotificationPreference extends Document {
  userId: mongoose.Types.ObjectId;
  preferences: Record<NotificationEventKey, NotificationMethodState>;
  /** The person's own addresses for SMS, WhatsApp, Slack and Telegram (AUT-438). Nothing is sent without one. */
  contacts?: NotificationContacts;
  createdAt: Date;
  updatedAt: Date;
}

export type NotificationContacts = {
  /** SMS number as typed, and its international form. */
  phone?: string | null;
  phoneE164?: string | null;
  /** WhatsApp number as typed, and its international form. */
  whatsapp?: string | null;
  whatsappE164?: string | null;
  /** Slack member id (U… or W…), for direct messages from the workspace's Slack bot. */
  slackUserId?: string | null;
  /** Telegram chat id of a chat with the bot. */
  telegramChatId?: string | null;
};

const contactsSchema = new Schema<NotificationContacts>(
  {
    phone: { type: String, default: null, maxlength: 40 },
    phoneE164: { type: String, default: null, maxlength: 20 },
    whatsapp: { type: String, default: null, maxlength: 40 },
    whatsappE164: { type: String, default: null, maxlength: 20 },
    slackUserId: { type: String, default: null, maxlength: 40 },
    telegramChatId: { type: String, default: null, maxlength: 40 },
  },
  { _id: false }
);

const methodStateSchema = new Schema<NotificationMethodState>(
  {
    in_app: { type: Boolean, default: true },
    push: { type: Boolean, default: false },
    email: { type: Boolean, default: false },
    sms: { type: Boolean, default: false },
    whatsapp: { type: Boolean, default: false },
    discord: { type: Boolean, default: false },
    slack: { type: Boolean, default: false },
    teams: { type: Boolean, default: false },
    telegram: { type: Boolean, default: false },
  },
  { _id: false }
);

const prefsShape = Object.fromEntries(
  NOTIFICATION_EVENTS.map((event) => [event, { type: methodStateSchema, default: () => ({}) }])
) as Record<NotificationEventKey, { type: Schema; default: () => Record<string, never> }>;

const notificationPreferenceSchema = new Schema<INotificationPreference>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    preferences: { type: new Schema(prefsShape, { _id: false }), default: () => ({}) },
    contacts: { type: contactsSchema, default: () => ({}) },
  },
  { timestamps: true }
);

export const NotificationPreference = mongoose.model<INotificationPreference>(
  'NotificationPreference',
  notificationPreferenceSchema
);
