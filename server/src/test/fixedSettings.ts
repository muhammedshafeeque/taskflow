/**
 * Runs before every test file loads any module (Jest `setupFiles`), so before `config/env` reads `.env`.
 * CI has no `.env`, where password sign-in is off by default and tests that sign in would fail.
 */
process.env.IS_EMAIL_PASSWORD_AUTH_ENABLED = 'true';
