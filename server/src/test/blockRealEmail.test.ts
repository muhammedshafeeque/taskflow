import nodemailer from 'nodemailer';
import { env } from '../config/env';
import { drainBlockedEmail } from './blockRealEmail';

describe('tests cannot send real email (AUT-50)', () => {
  it('every transport is off, whatever .env says', () => {
    expect(env.isSmtpEnabled || env.isAzureGraphEnabled || env.isSendgridEnabled || env.isBytemailEnabled).toBe(false);
    expect(env.bytemailApiKey || env.sendgridApiKey || '').toBe('');
  });

  it('refuses calls to mail provider APIs and real SMTP sends, and records them', async () => {
    await expect(fetch('https://api.sendgrid.com/v3/mail/send', { method: 'POST' })).rejects.toThrow('Blocked a real email send');
    await expect(fetch('https://api.bytemail.example/send')).rejects.toThrow('Blocked a real email send');
    await expect(nodemailer.createTransport({ host: 'smtp.example.com' }).sendMail({ to: 'a@b.test' })).rejects.toThrow('SMTP send to a@b.test');
    expect(drainBlockedEmail()).toEqual(['fetch https://api.sendgrid.com/v3/mail/send', 'fetch https://api.bytemail.example/send', 'SMTP send to a@b.test']);
  });

  it('the email service skips sending quietly when no transport is on', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { sendCustomerEmail } = await import('../services/email.service');
    await expect(sendCustomerEmail('a@b.test', 'Hi', '<p>Hi</p>')).resolves.toBeUndefined();
    expect(drainBlockedEmail()).toEqual([]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('No transport enabled'));
  });
});
