/**
 * Runs before every test file loads any module (Jest `setupFiles`), so before `config/env` reads `.env`.
 * Turns every email transport off. dotenv never overrides a variable that is already set, so a local
 * `.env` with ByteMail, SMTP, SendGrid or Azure Graph switched on cannot make tests send real email (AUT-50).
 */
for (const flag of ['IS_SMTP_ENABLED', 'IS_AZURE_GRAPH_ENABLED', 'IS_SENDGRID_ENABLED', 'IS_BYTEMAIL_ENABLED']) {
  process.env[flag] = 'false';
}
for (const secret of ['BYTEMAIL_API_KEY', 'SENDGRID_API_KEY', 'SMTP_PASS', 'AZURE_GRAPH_CLIENT_SECRET']) {
  process.env[secret] = '';
}
