// Post-deploy smoke check. Run after a batched deploy, before
// calling it live:
//   node scripts/deploy-smoke.js
//   node scripts/deploy-smoke.js https://nautiluscx.com https://app.nautiluscx.com
// Verifies readiness health (migrations complete, database ok),
// the landing page, and the login page. Exits nonzero on failure.
'use strict';

const marketing = (process.argv[2] || 'https://nautiluscx.com')
  .replace(/\/$/, '');
const app = (process.argv[3] || 'https://app.nautiluscx.com')
  .replace(/\/$/, '');
const ATTEMPTS = 12;
const DELAY_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'nautilus-deploy-smoke' },
    redirect: 'follow',
  });
  return { status: res.status, text: await res.text() };
}

async function checkHealth() {
  const { status, text } = await get(marketing + '/api/health');
  let body = null;
  try { body = JSON.parse(text); } catch { /* handled below */ }
  if (status !== 200 || !body || body.ok !== true ||
      body.ready !== true || body.database !== 'ok' ||
      body.migrations !== 'complete') {
    throw new Error('health not ready: HTTP ' + status + ' ' +
      text.slice(0, 200));
  }
  console.log('ok health: ready, database ok, migrations complete');
}

async function checkPage(label, url, needle) {
  const { status, text } = await get(url);
  if (status !== 200 || !text.includes(needle)) {
    throw new Error(label + ' failed: HTTP ' + status +
      ', expected page to contain "' + needle + '"');
  }
  console.log('ok ' + label + ': HTTP 200');
}

async function main() {
  let lastError = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      await checkHealth();
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      console.log('health attempt ' + attempt + '/' + ATTEMPTS +
        ' not ready yet');
      if (attempt < ATTEMPTS) await sleep(DELAY_MS);
    }
  }
  if (lastError) throw lastError;
  await checkPage('landing', marketing + '/', 'Nautilus');
  await checkPage('login', app + '/login', 'Welcome back');
  await checkPage('plans', marketing + '/plans', 'Compare plans');
  console.log('Deploy smoke passed. Safe to call it live.');
}

main().catch((err) => {
  console.error('Deploy smoke FAILED: ' + err.message);
  console.error('Do not call this deploy live. Check Render deploy ' +
    'logs and health check status.');
  process.exit(1);
});
