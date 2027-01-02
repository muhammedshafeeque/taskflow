import { INTERNAL_KEY_HEADER, loadOrCreateInternalSecret } from '../config/internalSecret';

/**
 * Sends a plain text message into a WhatsApp chat through the PA bot's admin API, authenticated with the shared
 * internal key. The bot keeps replying in that chat (this is a notification, not a human takeover), and its AI is not
 * involved. PA_API_URL defaults to the local PA in development (docker-compose sets it); set PA_API_URL=off to disable.
 */
function paApiUrl(): string {
  return (process.env.PA_API_URL?.trim() || (process.env.NODE_ENV === 'production' ? '' : 'http://127.0.0.1:3000')).replace(/\/$/, '');
}

export function paWhatsappEnabled(): boolean {
  const url = paApiUrl();
  return Boolean(url && url !== 'off');
}

export async function sendPaWhatsappText(chatId: string, text: string): Promise<void> {
  if (!paWhatsappEnabled()) throw new Error('WhatsApp bot is not configured (PA_API_URL)');
  const res = await fetch(`${paApiUrl()}/api/admin/conversations/${encodeURIComponent(chatId)}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [INTERNAL_KEY_HEADER]: loadOrCreateInternalSecret() },
    body: JSON.stringify({ text: text.slice(0, 4000), pauseBot: false }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`PA send failed (${res.status})`);
}
