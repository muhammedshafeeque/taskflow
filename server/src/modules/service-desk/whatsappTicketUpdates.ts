import { paWhatsappEnabled, sendPaWhatsappText } from '../../services/paWhatsapp.service';

/**
 * Keep WhatsApp customers in the loop: tickets that came in through the PA bot
 * (they carry `whatsappGroupId`) get status changes and public agent replies
 * posted back to the same chat via PA's admin API (see paWhatsapp.service).
 */
const STATUS_TEXT: Record<string, string> = {
  in_progress: 'is now being worked on',
  pending: 'is waiting on more information from you',
  resolved: 'has been resolved ✅ — reply here if anything is still not right',
  closed: 'has been closed',
};

export function whatsappUpdatesEnabled(): boolean {
  return paWhatsappEnabled();
}

const sendToChat = sendPaWhatsappText;

export async function notifyWhatsappStatus(
  ticket: { _id: unknown; subject: string; whatsappGroupId?: string },
  status: string
): Promise<void> {
  if (!whatsappUpdatesEnabled() || !ticket.whatsappGroupId || !STATUS_TEXT[status]) return;
  await sendToChat(ticket.whatsappGroupId, `🎫 Update on "${ticket.subject}": your ticket ${STATUS_TEXT[status]}.`);
}

export async function notifyWhatsappReply(
  ticket: { subject: string; whatsappGroupId?: string },
  body: string,
  agentName?: string
): Promise<void> {
  if (!whatsappUpdatesEnabled() || !ticket.whatsappGroupId) return;
  await sendToChat(ticket.whatsappGroupId, `💬 ${agentName ?? 'Support'} on "${ticket.subject}":\n${body.slice(0, 3000)}`);
}
