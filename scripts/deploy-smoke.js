// Post-deploy smoke check. Run before calling a deploy live:
//   node scripts/deploy-smoke.js            local page checks + live
//   node scripts/deploy-smoke.js --local    local page checks only
//   node scripts/deploy-smoke.js https://nautiluscx.com https://app.nautiluscx.com
//
// Local: every public/*.html inline script parses, every element
// id the JS looks up exists in the same page, and the error
// boundary is included. This is the check that would have caught
// the Dec 31, 2026 blank dashboard/admin (rename broke an id
// reference and ate a quote) before deploy, not after.
// Live: health readiness + version, key marketing/app routes,
// assets, pricing API, signed-out auth answer, and a 404.
// Exits nonzero on any failure.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const ATTEMPTS = 12;
const DELAY_MS = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- local page checks ----------

function inlineScripts(html) {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1]);
}

function elementIds(html) {
  const ids = new Set();
  for (const m of html.matchAll(/id="([^"]+)"/g)) ids.add(m[1]);
  for (const m of html.matchAll(/id='([^']+)'/g)) ids.add(m[1]);
  // Ids assigned at runtime: el.id = 'x' / el.id = "x".
  for (const m of html.matchAll(/\.id\s*=\s*['"]([A-Za-z0-9\-_]+)['"]/g)) {
    ids.add(m[1]);
  }
  return ids;
}

function referencedIds(html) {
  const refs = new Set();
  for (const re of [
    /\$\("([^"]+)"\)/g,
    /\$\('([^']+)'\)/g,
    /getElementById\("([^"]+)"\)/g,
    /getElementById\('([^']+)'\)/g,
    /querySelector(?:All)?\("#([A-Za-z0-9\-_]+)"/g,
    /querySelector(?:All)?\('#([A-Za-z0-9\-_]+)'/g,
  ]) for (const m of html.matchAll(re)) refs.add(m[1]);
  // Id arrays wired with $(id), e.g. ["history-q", ...].forEach.
  for (const m of html.matchAll(
    /\[((?:"[a-z0-9\-]+",?\s*)+)\]\s*(?:\n\s*)?\.forEach/g)) {
    if (!html.slice(m.index, m.index + 400).includes('$(id)')) continue;
    for (const r of m[1].matchAll(/"([a-z0-9\-]+)"/g)) refs.add(r[1]);
  }
  return refs;
}

// Returns a list of problem strings; empty means the page is sound.
function checkPageHtml(label, html) {
  const problems = [];
  if (!html.includes('/assets/error-boundary.js')) {
    problems.push(label + ': missing error-boundary.js include');
  }
  inlineScripts(html).forEach((src, i) => {
    try {
      // Parse only; never executes page code.
      new Function(src);
    } catch (err) {
      problems.push(label + ': inline script ' + i +
        ' does not parse: ' + err.message);
    }
  });
  const ids = elementIds(html);
  const missing = [...referencedIds(html)].filter((r) => !ids.has(r));
  if (missing.length) {
    problems.push(label + ': JS references missing element ids: ' +
      missing.join(', '));
  }
  return problems;
}

function checkLocalPages(publicDir) {
  const dir = publicDir || PUBLIC_DIR;
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.html')).sort();
  const problems = [];
  for (const file of files) {
    const html = fs.readFileSync(path.join(dir, file), 'utf8');
    problems.push(...checkPageHtml(file, html));
  }
  // Shared assets must parse too.
  const assetsDir = path.join(dir, 'assets');
  if (fs.existsSync(assetsDir)) {
    for (const file of fs.readdirSync(assetsDir)
      .filter((f) => f.endsWith('.js')).sort()) {
      try {
        new Function(fs.readFileSync(path.join(assetsDir, file), 'utf8'));
      } catch (err) {
        problems.push('assets/' + file + ' does not parse: ' + err.message);
      }
    }
  }
  return { files, problems };
}

// ---------- live checks ----------

async function get(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'nautilus-deploy-smoke' },
    redirect: 'manual',
  });
  return {
    status: res.status,
    headers: res.headers,
    text: await res.text(),
  };
}

async function checkHealth(marketing) {
  const { status, text } = await get(marketing + '/api/health');
  let body = null;
  try { body = JSON.parse(text); } catch { /* handled below */ }
  if (status !== 200 || !body || body.ok !== true ||
      body.ready !== true || body.database !== 'ok' ||
      body.migrations !== 'complete') {
    throw new Error('health not ready: HTTP ' + status + ' ' +
      text.slice(0, 200));
  }
  console.log('ok health: ready, database ok, migrations complete' +
    (body.version ? ', version ' + body.version : '') +
    (body.commit ? ', commit ' + body.commit : ''));
  return body;
}

// [label, base, route, expectedStatus, needle, expectedLocation?]
function liveRoutes(marketing, app) {
  return [
    ['landing', marketing, '/', 200, 'Nautilus'],
    ['plans', marketing, '/plans', 200, 'Compare plans'],
    ['estimator', marketing, '/estimator', 200, 'claim exposure'],
    ['terms', marketing, '/terms', 200, 'Terms'],
    ['privacy', marketing, '/privacy', 200, 'Privacy'],
    ['refunds', marketing, '/refunds', 200, 'Refund'],
    ['login', app, '/login', 200, 'Log in'],
    ['signup', app, '/signup', 200, 'Nautilus'],
    ['forgot-password', app, '/forgot-password', 200, 'Nautilus'],
    ['dashboard shell', app, '/dashboard', 200, 'error-boundary'],
    // Signed out, /admin correctly redirects to the dashboard
    // shell (admins only get the admin page). Assert the redirect
    // target instead of expecting the shell itself.
    ['admin signed-out redirect', app, '/admin', 302, '', '/dashboard'],
    ['error-boundary asset', app, '/assets/error-boundary.js', 200,
      'NautilusErrorBoundary'],
    ['reliability asset', app, '/assets/reliability.js', 200,
      'NautilusReliability'],
    ['pricing api', marketing, '/api/pricing', 200, 'starter'],
    ['version api', marketing, '/api/version', 200, 'version'],
    // Signed out, auth status must answer, not hang or 500.
    ['auth me signed out', app, '/api/auth/me', 401, ''],
    ['unknown route 404', marketing, '/no-such-page-smoke', 404, ''],
  ];
}

async function checkLive(marketing, app) {
  let lastError = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      await checkHealth(marketing);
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

  const problems = [];
  for (const [label, base, route, expected, needle, expectedLocation]
    of liveRoutes(marketing, app)) {
    try {
      const { status, headers, text } = await get(base + route);
      const location = headers && headers.get
        ? headers.get('location') : null;
      if (status !== expected) {
        problems.push(label + ' ' + route + ': HTTP ' + status +
          ', expected ' + expected);
      } else if (expectedLocation && location !== expectedLocation) {
        problems.push(label + ' ' + route + ': Location ' +
          (location || '(none)') + ', expected ' + expectedLocation);
      } else if (needle && !text.toLowerCase()
        .includes(needle.toLowerCase())) {
        problems.push(label + ' ' + route +
          ': page does not contain "' + needle + '"');
      } else if (route.endsWith('.html') || expected === 200 &&
          text.includes('<html')) {
        // Served pages get the same parse/id audit as local files.
        problems.push(...checkPageHtml(label + ' ' + route, text)
          .filter((p) => !p.includes('error-boundary')));
      }
      if (!problems.length || problems[problems.length - 1]
        .indexOf(label) !== 0) {
        console.log('ok ' + label + ': HTTP ' + status);
      }
    } catch (err) {
      problems.push(label + ' ' + route + ': ' + err.message);
    }
  }
  if (problems.length) {
    throw new Error('live route failures:\n  ' + problems.join('\n  '));
  }
}

async function main(argv) {
  const args = (argv || process.argv.slice(2))
    .filter((a) => a !== '--local');
  const localOnly = (argv || process.argv.slice(2)).includes('--local');
  const marketing = (args[0] || 'https://nautiluscx.com')
    .replace(/\/$/, '');
  const app = (args[1] || 'https://app.nautiluscx.com')
    .replace(/\/$/, '');

  const { files, problems } = checkLocalPages();
  if (problems.length) {
    throw new Error('local page failures:\n  ' + problems.join('\n  '));
  }
  console.log('ok local pages: ' + files.length +
    ' pages parse, id references resolve, error boundary present');
  if (localOnly) {
    console.log('Local smoke passed.');
    return;
  }
  await checkLive(marketing, app);
  console.log('Deploy smoke passed. Safe to call it live.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Deploy smoke FAILED: ' + err.message);
    console.error('Do not call this deploy live. Check Render deploy ' +
      'logs and health check status.');
    process.exit(1);
  });
}

module.exports = {
  checkPageHtml,
  checkLocalPages,
  inlineScripts,
  elementIds,
  referencedIds,
  liveRoutes,
};
