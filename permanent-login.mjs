/**
 * permanent-login.mjs
 *
 * Signs in to Permanent.org with an email and password and returns a fresh
 * bearer token, so the nightly run never depends on a token copied by hand.
 *
 * Uses the same legacy endpoint as the Permanent.org web app
 * (POST https://app.permanent.org/api/auth/login, see PermanentOrg/web-app
 * src/app/shared/services/api/auth.repo.ts). The token comes back as a
 * SimpleVO with key "authToken" — the value the web app stores as AUTH_TOKEN.
 *
 * Throws LoginError with a `reason` the caller can report:
 *   'mfa'          — the account needs a two-factor code, so it can't sign in unattended
 *   'verification' — the account needs email/phone verification first
 *   'rejected'     — wrong email or password, or another refusal
 *   'no_token'     — signed in but no authToken in the response (API changed?)
 *   'http'         — the request itself failed (network or HTTP error)
 */

const LOGIN_URL = 'https://app.permanent.org/api/auth/login';

export class LoginError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export async function logIn(email, password, { url = LOGIN_URL } = {}) {
  const body = {
    RequestVO: {
      csrf: null,
      data: [{
        AccountVO:         { primaryEmail: email, rememberMe: false, keepLoggedIn: true },
        AccountPasswordVO: { password },
      }],
    },
  };

  let res;
  try {
    res = await fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body:    JSON.stringify(body),
    });
  } catch (err) {
    throw new LoginError('http', `Permanent.org sign-in request failed: ${err.message}`);
  }

  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }

  const result   = json?.Results?.[0];
  const messages = Array.isArray(result?.message) ? result.message : [];

  if (!json?.isSuccessful) {
    if (messages.includes('warning.auth.mfaToken')) {
      throw new LoginError('mfa', 'Permanent.org asked for a two-factor code; the account must have two-factor sign-in turned off for unattended use');
    }
    if (messages.some(m => m.includes('status.auth.need'))) {
      throw new LoginError('verification', `Permanent.org says the account needs verifying (${messages.join(', ')})`);
    }
    const detail = messages.length ? messages.join(', ') : `HTTP ${res.status}`;
    throw new LoginError(res.ok ? 'rejected' : 'http', `Permanent.org refused the sign-in (${detail})`);
  }

  const vos   = result?.data?.[0] ?? {};
  const token = Object.values(vos).find(vo => vo?.key === 'authToken')?.value;
  if (!token) {
    throw new LoginError('no_token', 'Permanent.org accepted the sign-in but returned no authToken');
  }
  return token;
}
