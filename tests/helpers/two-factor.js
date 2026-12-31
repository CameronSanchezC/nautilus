// Shared test helper for required two-factor authentication.
// Signup and password login now land on a setup-only session, so
// e2e tests enable the authenticator right after signup/login and
// complete later login challenges with the recovery codes issued
// at setup. `call` is each test file's own helper:
// call(method, path, { cookie, body }) -> { status, data, cookie }.
const totp = require('../../lib/totp');

const recoveryByEmail = new Map();

async function enableAuthenticator(call, cookie, email,
  password = 'password123') {
  const setup = await call('POST', '/api/account/2fa/setup',
    { cookie, body: { password } });
  if (setup.status !== 200) {
    throw new Error('2fa setup failed for ' + email + ': ' +
      setup.status + ' ' + JSON.stringify(setup.data));
  }
  const enable = await call('POST', '/api/account/2fa/enable',
    { cookie, body: { code: totp.totp(setup.data.secret) } });
  if (enable.status !== 200) {
    throw new Error('2fa enable failed for ' + email + ': ' +
      enable.status + ' ' + JSON.stringify(enable.data));
  }
  recoveryByEmail.set(email, [...(enable.data.recoveryCodes || [])]);
  return enable;
}

// After a password login that stops at the challenge, finish it
// with the next recovery code captured at setup.
async function completeLogin(call, loginRes, email) {
  if (!loginRes.data || !loginRes.data.twoFactorRequired) return loginRes;
  const codes = recoveryByEmail.get(email) || [];
  const code = codes.shift();
  if (!code) throw new Error('no recovery code left for ' + email);
  const done = await call('POST', '/api/auth/login/2fa',
    { cookie: loginRes.cookie, body: { code } });
  if (done.status !== 200) {
    throw new Error('2fa login failed for ' + email + ': ' +
      done.status + ' ' + JSON.stringify(done.data));
  }
  return done;
}

module.exports = { enableAuthenticator, completeLogin };

// Adapter for test files that talk to the app with raw fetch.
function fetchCall(base) {
  return async (method, apiPath, { cookie, body } = {}) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie') || '';
    return {
      status: res.status,
      data: await res.json().catch(() => ({})),
      cookie: setCookie.split(';')[0],
    };
  };
}

module.exports.fetchCall = fetchCall;
