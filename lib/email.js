// Nautilus transactional email, no SDK and no extra dependency.
//
// Provider selection (EMAIL_PROVIDER=auto by default):
//   1. Resend, when RESEND_API_KEY is set.
//   2. SMTP, when SMTP_USER + SMTP_PASS are set. The defaults are
//      Google Workspace: smtp.gmail.com:587 with STARTTLS, using a
//      Google app password (not the account password) as SMTP_PASS.
//   3. Nothing. Sends are logged as skipped and callers keep working,
//      so signup, password reset, and billing never fail just because
//      email is not configured yet.
//
// EMAIL_PROVIDER can also be "smtp", "resend", or "none" to force one
// path. Secrets are read from env only and are never logged or returned
// by the health/config helpers.
const { sanitizeEvidenceList } = require('./provenance-display');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const DEFAULT_FROM = 'Nautilus <support@nautiluscx.com>';
const DEFAULT_REPLY_TO = 'support@nautiluscx.com';
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

function cleanHeader(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function parseAddress(value) {
  const text = cleanHeader(value);
  const match = text.match(/^(.*?)<([^<>]+)>$/);
  if (match) {
    return {
      name: match[1].trim().replace(/^"|"$/g, ''),
      email: match[2].trim().toLowerCase(),
    };
  }
  return { name: '', email: text.toLowerCase() };
}

function formatAddress(value) {
  const { name, email } = parseAddress(value);
  if (!name) return email;
  return '"' + name.replace(/["\\]/g, '') + '" <' + email + '>';
}

function boolEnv(value, fallback) {
  if (value == null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Google shows app passwords in four spaced groups ("abcd efgh ijkl
// mnop") but the real password has no spaces, and pasting the spaced
// form into SMTP_PASS fails AUTH. Strip whitespace from that exact
// grouped shape (and trim the ends) so either paste form works,
// while leaving other providers' passwords untouched.
function normalizeSmtpPass(value) {
  const pass = String(value == null ? '' : value).trim();
  if (/^[A-Za-z0-9]{4}( [A-Za-z0-9]{4}){3}$/.test(pass) ||
      /^[A-Za-z0-9]{16}$/.test(pass)) {
    return pass.replace(/\s+/g, '');
  }
  return pass;
}

// Node's Happy Eyeballs connect (autoSelectFamily) rejects with an
// AggregateError whose message is empty, so a DNS/IPv6 connect
// failure surfaced in admin as a bare "AggregateError". Unwrap it
// into the underlying per-address errors with their codes.
function describeError(err) {
  if (!err) return 'Unknown error.';
  const parts = [];
  const collect = (e) => {
    if (!e) return;
    if (Array.isArray(e.errors) && e.errors.length) {
      e.errors.forEach(collect);
      return;
    }
    const detail = [e.code, e.message].filter(Boolean).join(' ').trim();
    if (detail && !parts.includes(detail)) parts.push(detail);
  };
  collect(err);
  if (!parts.length) parts.push(String(err.name || err));
  return parts.join('; ').slice(0, 400);
}

function emailConfig(env = process.env) {
  const requested = String(env.EMAIL_PROVIDER || 'auto').trim().toLowerCase();
  const smtpUser = cleanHeader(env.SMTP_USER || '');
  const smtpPass = normalizeSmtpPass(
    env.SMTP_PASS || env.SMTP_PASSWORD || env.SMTP_APP_PASSWORD || '');
  const smtpPort = positiveInt(env.SMTP_PORT, 587);
  const smtpAuth = String(env.SMTP_AUTH || '').trim().toLowerCase();
  const smtp = {
    host: cleanHeader(env.SMTP_HOST || ((smtpUser || smtpPass) ? 'smtp.gmail.com' : '')),
    port: smtpPort,
    secure: boolEnv(env.SMTP_SECURE, smtpPort === 465),
    starttls: String(env.SMTP_STARTTLS || 'auto').trim().toLowerCase(),
    user: smtpUser,
    pass: smtpPass,
    auth: smtpAuth !== 'false' && smtpAuth !== 'none',
    heloName: cleanHeader(env.SMTP_HELO_NAME || 'nautiluscx.com'),
  };
  const resend = {
    apiKey: String(env.RESEND_API_KEY || ''),
    apiBase: String(env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, ''),
  };
  const smtpConfigured = Boolean(smtp.host &&
    (!smtp.auth || (smtp.user && smtp.pass)));
  const resendConfigured = Boolean(resend.apiKey);

  let provider = 'none';
  if (requested === 'resend') provider = resendConfigured ? 'resend' : 'none';
  else if (requested === 'smtp') provider = smtpConfigured ? 'smtp' : 'none';
  else if (requested === 'none' || requested === 'off' || requested === 'log') {
    provider = 'none';
  } else if (resendConfigured) provider = 'resend';
  else if (smtpConfigured) provider = 'smtp';

  const from = cleanHeader(
    env.EMAIL_FROM || env.SMTP_FROM || env.RESEND_FROM ||
    (smtpUser ? 'Nautilus <' + smtpUser + '>' : DEFAULT_FROM));
  return {
    requestedProvider: requested,
    provider,
    configured: provider !== 'none',
    from,
    replyTo: cleanHeader(env.EMAIL_REPLY_TO || DEFAULT_REPLY_TO),
    timeoutMs: positiveInt(env.EMAIL_TIMEOUT_MS, 8000),
    smtp,
    resend,
  };
}

function emailConfigured(env = process.env) {
  return emailConfig(env).configured;
}

// Public, secret-free view for health scans.
function publicEmailConfig(env = process.env) {
  const config = emailConfig(env);
  return {
    emailConfigured: config.configured,
    emailProvider: config.provider,
  };
}

// Admin-only, secret-free configuration status. It reports which
// pieces are present, never a password, app password, or API key.
function adminEmailConfig(env = process.env) {
  const config = emailConfig(env);
  return {
    configured: config.configured,
    provider: config.provider,
    requestedProvider: config.requestedProvider,
    from: config.from,
    replyTo: config.replyTo,
    timeoutMs: config.timeoutMs,
    smtp: {
      host: config.smtp.host || '',
      port: config.smtp.port,
      secure: config.smtp.secure,
      starttls: config.smtp.starttls,
      auth: config.smtp.auth,
      userConfigured: Boolean(config.smtp.user),
      passwordConfigured: Boolean(config.smtp.pass),
      configured: Boolean(config.smtp.host &&
        (!config.smtp.auth || (config.smtp.user && config.smtp.pass))),
    },
    resend: {
      apiKeyConfigured: Boolean(config.resend.apiKey),
      configured: Boolean(config.resend.apiKey),
    },
  };
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstName(name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  return clean ? clean.split(' ')[0] : '';
}

function appLink(appUrl, path) {
  const base = String(appUrl || 'https://nautiluscx.com').replace(/\/$/, '');
  return base + path;
}

function layout({
  title, intro, paragraphs = [], details = [], bullets = [],
  bulletTitle = '', ctaLabel, ctaUrl, note,
}) {
  const cleanDetails = details
    .filter((d) => d && d.label && String(d.value == null ? '' : d.value).trim())
    .map((d) => ({ label: String(d.label), value: String(d.value).trim() }));
  const cleanBullets = bullets
    .map((b) => String(b == null ? '' : b).trim())
    .filter(Boolean)
    .slice(0, 5);
  const textParts = [title, '', intro, ...paragraphs];
  if (cleanDetails.length) {
    textParts.push('', ...cleanDetails.map((d) => d.label + ': ' + d.value));
  }
  if (cleanBullets.length) {
    textParts.push('', bulletTitle || 'Details',
      ...cleanBullets.map((b) => '- ' + b));
  }
  if (ctaLabel && ctaUrl) textParts.push('', ctaLabel + ': ' + ctaUrl);
  if (note) textParts.push('', note);
  textParts.push('', 'Nautilus™', 'For e-commerce brands');

  const paragraphHtml = paragraphs
    .map((p) => '<p style="margin:0 0 16px;color:#2A2A2A;font-size:16px;line-height:1.6">' +
      escapeHtml(p).replace(/\n/g, '<br>') + '</p>')
    .join('');
  const detailsHtml = cleanDetails.length
    ? '<div style="margin:22px 0;padding:18px 20px;background:#ffffff;' +
      'border:1px solid #E6DFD0;border-radius:18px">' +
      cleanDetails.map((d) =>
        '<div style="display:flex;justify-content:space-between;gap:24px;' +
        'padding:7px 0;color:#2A2A2A;font-size:15px;line-height:1.5">' +
        '<span style="color:#666666">' + escapeHtml(d.label) + '</span>' +
        '<strong style="color:#161616;text-align:right;overflow-wrap:anywhere">' +
        escapeHtml(d.value) + '</strong></div>').join('') + '</div>'
    : '';
  const bulletsHtml = cleanBullets.length
    ? '<h2 style="margin:24px 0 10px;color:#161616;font-size:16px;line-height:1.4">' +
      escapeHtml(bulletTitle || 'Details') + '</h2>' +
      '<ul style="margin:0 0 16px 20px;padding:0;color:#2A2A2A;' +
      'font-size:15px;line-height:1.6">' +
      cleanBullets.map((b) => '<li style="margin:6px 0">' +
        escapeHtml(b) + '</li>').join('') + '</ul>'
    : '';
  const ctaHtml = ctaLabel && ctaUrl
    ? '<p style="margin:28px 0"><a href="' + escapeHtml(ctaUrl) +
      '" style="display:inline-block;background:#161616;color:#f4efe6;text-decoration:none;' +
      'font-weight:700;font-size:15px;padding:14px 26px;border-radius:12px">' +
      escapeHtml(ctaLabel) + '</a></p>' +
      '<p style="margin:0 0 16px;color:#666666;font-size:13px;line-height:1.5;word-break:break-all">' +
      'If the button does not work, open this link: ' + escapeHtml(ctaUrl) + '</p>'
    : '';
  const noteHtml = note
    ? '<p style="margin:0 0 16px;color:#666666;font-size:14px;line-height:1.6">' +
      escapeHtml(note) + '</p>'
    : '';
  const html = '<!doctype html><html><body style="margin:0;background:#ffffff;' +
    'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif">' +
    '<div style="max-width:600px;margin:0 auto;padding:36px 24px">' +
    '<div style="font-family:Georgia,Times New Roman,serif;font-style:italic;' +
    'font-size:30px;color:#161616;margin-bottom:24px">Nautilus</div>' +
    '<div style="background:#f4efe6;border:1px solid #E6DFD0;border-radius:24px;padding:36px;' +
    'box-shadow:0 18px 44px rgba(22,22,22,.09)">' +
    '<h1 style="margin:0 0 16px;color:#161616;font-family:Georgia,Times New Roman,serif;' +
    'font-weight:500;font-size:34px;line-height:1.15">' + escapeHtml(title) + '</h1>' +
    '<p style="margin:0 0 16px;color:#2A2A2A;font-size:16px;line-height:1.6">' +
    escapeHtml(intro).replace(/\n/g, '<br>') + '</p>' + paragraphHtml +
    detailsHtml + bulletsHtml +
    ctaHtml + noteHtml +
    '</div><p style="margin:22px 4px 0;color:#666666;font-size:13px;line-height:1.5">' +
    'Questions? Reply to this email or write to support@nautiluscx.com.</p>' +
    '<p style="margin:8px 4px 0;color:#666666;font-size:13px;line-height:1.5">' +
    'Nautilus™ is our trademark. For e-commerce brands.</p>' +
    '</div></body></html>';
  // parts lets an admin-edited subject/body reuse the exact branded
  // shell, detail box, bullets, and button (with its real link) from
  // the default template. It is internal only: admin preview and log
  // responses pick subject/text/html explicitly and never return it,
  // because ctaUrl can carry a one-time token.
  return {
    text: textParts.join('\n'),
    html,
    parts: {
      title, intro, paragraphs, details: cleanDetails,
      bullets: cleanBullets, bulletTitle, ctaLabel, ctaUrl, note,
    },
  };
}

function greeting(name) {
  const first = firstName(name);
  return first ? 'Hi ' + first + ',' : 'Hi there,';
}

function welcomeEmail({ name, appUrl, verifyUrl, planName, adminCreated } = {}) {
  const dashboardUrl = appLink(appUrl, '/dashboard');
  const body = layout({
    title: 'Welcome to Nautilus',
    intro: greeting(name),
    paragraphs: [
      adminCreated
        ? 'Your Nautilus account is ready. Nautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide.'
        : 'Thanks for creating your Nautilus account. Nautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide.',
      'Your ' + (planName || 'Free') + ' plan is active. ' +
        (verifyUrl
          ? 'Please verify this email address so account and billing notices reach the right inbox.'
          : 'You can run your first scan from the dashboard.'),
    ],
    ctaLabel: verifyUrl ? 'Verify your email' : 'Open your dashboard',
    ctaUrl: verifyUrl || dashboardUrl,
    note: verifyUrl
      ? 'This verification link expires in 24 hours. Dashboard: ' + dashboardUrl
      : 'If you did not create this account, reply to this email and we will help.',
  });
  return { subject: 'Welcome to Nautilus', ...body };
}

function verifyEmail({ name, verifyUrl } = {}) {
  const body = layout({
    title: 'Verify your email',
    intro: greeting(name),
    paragraphs: [
      'Confirm this email address for your Nautilus account. We use it for sign-in, password resets, and billing notices.',
    ],
    ctaLabel: 'Verify your email',
    ctaUrl: verifyUrl,
    note: 'This link expires in 24 hours. If you did not ask for it, you can ignore this email.',
  });
  return { subject: 'Verify your Nautilus email', ...body };
}

function passwordResetEmail({ name, resetUrl } = {}) {
  const body = layout({
    title: 'Reset your password',
    intro: greeting(name),
    paragraphs: [
      'Use the button below to choose a new password for your Nautilus account.',
    ],
    ctaLabel: 'Reset your password',
    ctaUrl: resetUrl,
    note: 'This link works once and expires in 1 hour. If you did not ask for a reset, ignore this email and your password will stay the same.',
  });
  return { subject: 'Reset your Nautilus password', ...body };
}

// Magic sign-in link: replaces the password step and proves the
// inbox, so it satisfies email-code two-factor. An authenticator,
// when set, still runs after the link is consumed. Link rides in
// the button only.
function signInLinkEmail({ name, signInUrl } = {}) {
  const body = layout({
    title: 'Sign in to Nautilus',
    intro: greeting(name),
    paragraphs: [
      'Use the button below to sign in to your Nautilus account. No password needed.',
    ],
    ctaLabel: 'Sign in',
    ctaUrl: signInUrl,
    note: 'This link works once and expires in 15 minutes. If you did not ask for it, ignore this email and your account stays as it is.',
  });
  return { subject: 'Your Nautilus sign-in link', ...body };
}

function emailChangedEmail({
  name, oldEmail, newEmail, appUrl, verifyUrl, recipient = 'new',
  verified = false,
} = {}) {
  const toOld = recipient === 'old';
  const body = layout({
    title: 'Your Nautilus email changed',
    intro: greeting(name),
    paragraphs: [
      'The sign-in email for your Nautilus account changed from ' +
        oldEmail + ' to ' + newEmail + '.',
      toOld
        ? 'Future sign-ins, password resets, and billing notices will use the new email. Your password did not change.'
        : verified
          ? 'Use this email with your existing password the next time you sign in. This address is verified.'
          : 'Use this email with your existing password the next time you sign in. Please verify it so account and billing notices reach the right inbox.',
    ],
    ctaLabel: toOld || verified ? 'Open Nautilus' : (verifyUrl ? 'Verify your email' : 'Open your dashboard'),
    ctaUrl: toOld ? appLink(appUrl, '/login')
      : verified ? appLink(appUrl, '/dashboard')
        : (verifyUrl || appLink(appUrl, '/dashboard')),
    note: 'If you did not ask for this change, reply to this email right away.',
  });
  return { subject: 'Your Nautilus email changed', ...body };
}

// Self-serve email change, step one: confirm the new inbox. The
// current email keeps working until this link is used, so a typo
// or a hostile request changes nothing by itself.
function emailChangeVerifyEmail({
  name, oldEmail, newEmail, confirmUrl,
} = {}) {
  const body = layout({
    title: 'Confirm your new email',
    intro: greeting(name),
    paragraphs: [
      'You asked to change your Nautilus sign-in email from ' +
        oldEmail + ' to ' + newEmail + '.',
      'Use the button below to confirm this inbox. Your sign-in ' +
        'email changes only after you confirm, and your password ' +
        'stays the same.',
    ],
    ctaLabel: 'Confirm new email',
    ctaUrl: confirmUrl,
    note: 'This link works once and expires in 24 hours. If you ' +
      'did not ask for this change, ignore this email and your ' +
      'account stays as it is.',
  });
  return { subject: 'Confirm your new Nautilus email', ...body };
}

// Notice to the current inbox when a change is requested, so a
// request the owner did not make is visible before it can finish.
function emailChangeRequestedEmail({
  name, oldEmail, newEmail, appUrl,
} = {}) {
  const body = layout({
    title: 'Email change requested',
    intro: greeting(name),
    paragraphs: [
      'Someone asked to change your Nautilus sign-in email from ' +
        oldEmail + ' to ' + newEmail + '.',
      'Nothing has changed yet. The change finishes only if the ' +
        'new inbox confirms it. If this was not you, sign in and ' +
        'change your password right away.',
    ],
    ctaLabel: 'Open Nautilus',
    ctaUrl: appLink(appUrl, '/dashboard'),
    note: 'If you did ask for this change, confirm it from the ' +
      'new inbox to finish.',
  });
  return { subject: 'Nautilus email change requested', ...body };
}

function formatMoney(amountCents, currency = 'usd') {
  if (!Number.isFinite(amountCents)) return '';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: String(currency || 'usd').toUpperCase(),
    }).format(amountCents / 100);
  } catch {
    return '$' + (amountCents / 100).toFixed(2);
  }
}

function formatDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
}

function billingEmail({
  name, kind, planName, amountCents, currency, currentPeriodEnd,
  appUrl, invoiceUrl,
} = {}) {
  const dashboardUrl = appLink(appUrl, '/dashboard');
  const plan = planName || 'paid';
  const amount = formatMoney(amountCents, currency);
  const periodEnd = formatDate(currentPeriodEnd);
  const variants = {
    subscription_active: {
      subject: 'Your Nautilus ' + plan + ' plan is active',
      title: 'Your plan is active',
      paragraphs: [
        'Your Nautilus ' + plan + ' plan is active.' +
          (periodEnd ? ' The current billing period ends on ' + periodEnd + '.' : ''),
        'Paid plans can connect your help desk and use the API. Results live in your dashboard and in the ticket.',
      ],
      ctaLabel: 'Open your dashboard',
      ctaUrl: dashboardUrl,
    },
    subscription_updated: {
      subject: 'Your Nautilus plan changed',
      title: 'Your plan changed',
      paragraphs: [
        'Your Nautilus account is now on the ' + plan + ' plan.' +
          (periodEnd ? ' The current billing period ends on ' + periodEnd + '.' : ''),
      ],
      ctaLabel: 'Review billing',
      ctaUrl: dashboardUrl,
    },
    subscription_canceled: {
      subject: 'Your Nautilus subscription was canceled',
      title: 'Your subscription was canceled',
      paragraphs: [
        'Your paid Nautilus subscription was canceled and your account moved to the Free plan.',
        'Your dashboard scans still work. Help desk and API access need a paid plan.',
      ],
      ctaLabel: 'Open your dashboard',
      ctaUrl: dashboardUrl,
    },
    payment_failed: {
      subject: 'Your Nautilus payment did not go through',
      title: 'Payment did not go through',
      paragraphs: [
        'Stripe could not collect your Nautilus payment' +
          (amount ? ' of ' + amount : '') +
          '. Please update your payment method so your plan stays active.',
      ],
      ctaLabel: 'Update billing',
      ctaUrl: invoiceUrl || dashboardUrl,
    },
    payment_succeeded: {
      subject: 'Your Nautilus payment went through',
      title: 'Payment received',
      paragraphs: [
        'We received your Nautilus payment' + (amount ? ' of ' + amount : '') + '.' +
          (periodEnd ? ' The current billing period ends on ' + periodEnd + '.' : ''),
      ],
      ctaLabel: invoiceUrl ? 'View invoice' : 'Open your dashboard',
      ctaUrl: invoiceUrl || dashboardUrl,
    },
  };
  const variant = variants[kind] || variants.subscription_updated;
  const body = layout({
    title: variant.title,
    intro: greeting(name),
    paragraphs: variant.paragraphs,
    ctaLabel: variant.ctaLabel,
    ctaUrl: variant.ctaUrl,
    note: 'Stripe handles Nautilus payments. Reply to this email if anything looks wrong.',
  });
  return { subject: variant.subject, ...body };
}

const VERDICT_LABELS = {
  likely_real: 'Likely real',
  likely_ai_generated: 'Likely AI-generated',
  likely_ai_edited: 'Likely AI-edited',
  uncertain: 'Uncertain',
};

// Demo email stays short: verdict, risk, next step, and the single
// strongest piece of evidence. Checker evidence can carry a raw stamp
// dump (model name, generated timestamp, credential jargon), so any
// stamp/provenance line is rewritten in plain words before it mails.
function plainDemoEvidence(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  // Demo email is customer-facing: any source-naming marker claim
  // becomes the generic verified-marker line, with no vendor,
  // model, timestamp, or credential jargon.
  const generic = sanitizeEvidenceList([text], true);
  if (!generic.length) return '';
  if (generic[0] !== text) return generic[0];
  return text
    .replace(/\s*\bModel:\s*[^.]+\.?/gi, '')
    .replace(/\s*\bGenerated:\s*\S+\.?/gi, '')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function demoResultEmail({
  name, verdict, riskScore, evidenceSignals,
  recommendedNextStep, appUrl,
} = {}) {
  const verdictLabel = VERDICT_LABELS[verdict] || 'Uncertain';
  const risk = Number.isFinite(Number(riskScore))
    ? Math.max(0, Math.min(100, Math.round(Number(riskScore)))) : null;
  const signupUrl = appLink(appUrl, '/signup');
  const evidence = (Array.isArray(evidenceSignals) ? evidenceSignals : [])
    .map(plainDemoEvidence)
    .filter(Boolean);
  // A stamp is the strongest signal, so it wins the one evidence slot
  // even if the checker listed something else first.
  const topEvidence = evidence.find((item) => item.startsWith('Verified AI')) ||
    evidence[0] || '';
  const body = layout({
    title: 'Your demo result: ' + verdictLabel,
    intro: greeting(name),
    paragraphs: [
      'Here is the verdict from the photo you just scanned in the Nautilus demo.',
    ],
    details: [
      { label: 'Verdict', value: verdictLabel },
      ...(risk == null ? [] : [{ label: 'Risk score', value: risk + ' / 100' }]),
      ...(recommendedNextStep
        ? [{
          label: 'Suggested next step',
          value: String(recommendedNextStep).trim().slice(0, 240),
        }]
        : []),
    ],
    bulletTitle: 'Why',
    bullets: topEvidence ? [topEvidence] : [],
    ctaLabel: 'Start free with 20 scans a month',
    ctaUrl: signupUrl,
    note: 'Evidence, not proof. Your team makes the final call.',
  });
  return { subject: 'Your Nautilus demo result: ' + verdictLabel, ...body };
}

// Usage alert at 80% and 100% of the monthly limit. Customer copy is
// about their own plan; admin copy names the customer who is close.
function usageAlertEmail({
  name, audience = 'customer', customerName, customerEmail, company,
  planName, used, limit, threshold, appUrl,
} = {}) {
  const admin = audience === 'admin';
  const pct = threshold === 100 ? '100%' : '80%';
  const who = customerName || company || customerEmail || 'A customer';
  const dashboardUrl = appLink(appUrl, admin ? '/admin#customers' : '/dashboard');
  const body = layout({
    title: threshold === 100
      ? (admin ? 'A customer used all their scans' : 'You used all your scans')
      : (admin ? 'A customer is close to their limit' : 'You are close to your limit'),
    intro: greeting(name),
    paragraphs: [
      admin
        ? who + (customerEmail && who !== customerEmail
            ? ' (' + customerEmail + ')' : '') +
          ' has used ' + used + ' of ' + limit + ' scans this month (' +
          pct + ' of the ' + (planName || 'current') + ' plan limit).'
        : 'You have used ' + used + ' of your ' + limit +
          ' scans this month (' + pct + ' of your ' +
          (planName || 'current') + ' plan limit).',
      threshold === 100
        ? (admin
            ? 'New scans are blocked until next month or a plan change.'
            : 'New scans are paused until next month. Upgrade any time to keep scanning sooner.')
        : (admin
            ? 'They still have ' + Math.max(0, limit - used) + ' scans left this month.'
            : 'You still have ' + Math.max(0, limit - used) +
              ' scans left this month. Your limit resets on the 1st.'),
    ],
    details: [
      { label: 'Scans used', value: used + ' of ' + limit },
      { label: 'Plan', value: planName || '' },
      ...(admin && company ? [{ label: 'Company', value: company }] : []),
    ],
    ctaLabel: admin ? 'Open admin' : 'Open your dashboard',
    ctaUrl: dashboardUrl,
    note: admin
      ? 'You get these because admin usage alerts are on. Turn them off in Admin, then Notifications.'
      : 'You get these because usage alerts are on. Turn them off in your dashboard under Account, then Notifications.',
  });
  return {
    subject: admin
      ? 'Nautilus usage alert: ' + who + ' at ' + pct + ' of limit'
      : 'Nautilus: you have used ' + pct + ' of your scans',
    ...body,
  };
}

// Check failure alert. Deliberately generic: no photo, claim text, or
// upstream error detail ever goes in this email, only the source and
// a short code the admin can match to server logs.
function failureAlertEmail({
  name, audience = 'customer', customerName, customerEmail, company,
  source, code, appUrl,
} = {}) {
  const admin = audience === 'admin';
  const sourceLabel = {
    dashboard: 'Dashboard scan',
    api: 'API scan',
    gorgias: 'Gorgias scan',
  }[source] || 'Scan';
  const who = customerName || company || customerEmail || 'A customer';
  const body = layout({
    title: admin ? 'A scan failed' : 'A scan could not finish',
    intro: greeting(name),
    paragraphs: [
      admin
        ? 'A ' + sourceLabel.toLowerCase() + ' failed for ' + who +
          (customerEmail && who !== customerEmail
            ? ' (' + customerEmail + ')' : '') + '.'
        : 'One of your scans could not finish just now. Please try again in a few minutes.',
      admin
        ? 'Failure alerts send at most once an hour per source, so this may stand for more than one failed scan. Scan the server logs for the cause.'
        : 'If it keeps happening, reply to this email and we will look into it.',
    ],
    details: [
      { label: 'Source', value: sourceLabel },
      { label: 'Code', value: code || '' },
      ...(admin && company ? [{ label: 'Company', value: company }] : []),
    ],
    ctaLabel: admin ? 'Open admin' : 'Open your dashboard',
    ctaUrl: appLink(appUrl, admin ? '/admin' : '/dashboard'),
    note: admin
      ? 'You get these because admin failure alerts are on. Turn them off in Admin, then Notifications.'
      : 'You get these because failure alerts are on. Turn them off in your dashboard under Account, then Notifications.',
  });
  return {
    subject: admin
      ? 'Nautilus failure alert: ' + sourceLabel.toLowerCase() + ' failed'
      : 'Nautilus: a scan could not finish',
    ...body,
  };
}


// Admin heads-up when a new account signs up or a subscription
// starts, changes, or cancels. Admin only, never sent to customers.
function signupAlertAdminEmail({
  name, customerName, customerEmail, company, planName, appUrl,
} = {}) {
  const who = customerName || company || customerEmail || 'A new customer';
  const body = layout({
    title: 'New Nautilus signup',
    intro: greeting(name),
    paragraphs: [
      who + (customerEmail && who !== customerEmail
        ? ' (' + customerEmail + ')' : '') +
        ' just created a Nautilus account' +
        (company && who !== company ? ' for ' + company : '') + '.',
    ],
    details: [
      { label: 'Customer', value: who },
      { label: 'Email', value: customerEmail || '' },
      { label: 'Company', value: company || '' },
      { label: 'Plan', value: planName || 'Free' },
    ],
    ctaLabel: 'Open admin',
    ctaUrl: appLink(appUrl, '/admin#customers'),
    note: 'You get these because admin signup alerts are on. Turn them off in Admin, then Notifications.',
  });
  return { subject: 'Nautilus signup: ' + who, ...body };
}

function subscriptionAlertAdminEmail({
  name, customerName, customerEmail, company, planName, kind,
  amountCents, currency, appUrl,
} = {}) {
  const who = customerName || company || customerEmail || 'A customer';
  const amount = formatMoney(amountCents, currency);
  const action = kind === 'subscription_canceled'
    ? 'canceled their subscription'
    : kind === 'subscription_updated'
      ? 'changed to the ' + (planName || 'paid') + ' plan'
      : 'started the ' + (planName || 'paid') + ' plan';
  const body = layout({
    title: kind === 'subscription_canceled'
      ? 'Subscription canceled' : 'New subscription activity',
    intro: greeting(name),
    paragraphs: [
      who + (customerEmail && who !== customerEmail
        ? ' (' + customerEmail + ')' : '') + ' ' + action +
        (amount ? ' (' + amount + ')' : '') + '.',
    ],
    details: [
      { label: 'Customer', value: who },
      { label: 'Email', value: customerEmail || '' },
      { label: 'Company', value: company || '' },
      { label: 'Plan', value: planName || '' },
      { label: 'Amount', value: amount },
    ],
    ctaLabel: 'Open admin',
    ctaUrl: appLink(appUrl, '/admin#customers'),
    note: 'You get these because admin subscription alerts are on. Turn them off in Admin, then Notifications.',
  });
  return {
    subject: 'Nautilus subscription: ' + who + ' ' + action,
    ...body,
  };
}

function teamInviteEmail({ inviterName, company, role, inviteUrl } = {}) {
  const where = company ? 'the ' + company + ' team' : 'their team';
  const body = layout({
    title: 'Join the team on Nautilus',
    intro: 'Hi there,',
    paragraphs: [
      (inviterName ? inviterName + ' invited you' : 'You were invited') +
        ' to join ' + where + ' on Nautilus as ' +
        (role === 'admin' ? 'an admin' : 'a member') + '.',
      'Nautilus helps teams review customer-submitted damage ' +
        'photos for signs of AI generation or editing, with evidence ' +
        'before they decide. Your seat ' +
        'shares the team plan, monthly scans, and scan history.',
    ],
    details: [
      { label: 'Team', value: company || '' },
      { label: 'Role', value: role === 'admin' ? 'Admin' : 'Member' },
    ],
    ctaLabel: 'Accept invite',
    ctaUrl: inviteUrl,
    note: 'This invite link expires in 7 days. If you were not ' +
      'expecting it, you can ignore this email.',
  });
  return {
    subject: 'You are invited to ' + where + ' on Nautilus',
    ...body,
  };
}

// Email-code two-factor: the code rides in the body only, never the
// subject, so inbox previews and email logs do not carry it.
function twoFactorCodeEmail({ name, code, purpose } = {}) {
  const what = purpose === 'setup'
    ? 'turn on email codes for two-factor authentication'
    : purpose === 'change'
      ? 'confirm a two-factor authentication change'
      : 'finish signing in';
  const body = layout({
    title: 'Your sign-in code',
    intro: greeting(name),
    paragraphs: [
      'Use this code to ' + what + ' on Nautilus:',
    ],
    details: [{ label: 'Code', value: String(code || '') }],
    note: 'This code works once and expires in 10 minutes. ' +
      'If you did not ask for it, ignore this email and your ' +
      'account stays as it is. Never share this code with anyone. ' +
      'Nautilus will never ask for it by phone or chat.',
  });
  return { subject: 'Your Nautilus sign-in code', ...body };
}

// Account security notice when a two-factor method is turned on or
// off, or reset by support. Sent even when the change was expected,
// so a change the owner did not make is visible right away.
function securityNoticeEmail({ name, method, action, appUrl } = {}) {
  const methodLabel = method === 'email'
    ? 'Email codes'
    : method === 'all'
      ? 'Two-factor authentication'
      : 'Authenticator app';
  const verb = action === 'enabled'
    ? 'turned on'
    : action === 'reset'
      ? 'reset by Nautilus support'
      : 'turned off';
  const body = layout({
    title: 'Two-factor authentication changed',
    intro: greeting(name),
    paragraphs: [
      methodLabel + (method === 'email' ? ' were ' : ' was ') + verb +
        ' for your Nautilus account.',
      action === 'enabled'
        ? 'Login now asks for your password, then a code.'
        : action === 'reset'
          ? 'At your next login, set up two-factor authentication ' +
            'again before opening your dashboard.'
          : 'Your other two-factor method is still on, so login ' +
            'still asks for a code.',
    ],
    ctaLabel: 'Open your dashboard',
    ctaUrl: appLink(appUrl, '/dashboard'),
    note: 'If you did not make this change, reply to this email ' +
      'right away and change your password.',
  });
  return {
    subject: 'Two-factor authentication changed on Nautilus',
    ...body,
  };
}

function formatDateTime(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
  }) + ' UTC';
}

// Scale payment link: admin-assigned custom terms, paid through
// Stripe Checkout. The link rides in the button only; Scale starts
// when payment lands, never when this email is sent.
function scalePaymentLinkEmail({
  name, amountCents, currency, checksLimit, checkoutUrl, expiresAt,
} = {}) {
  const amount = formatMoney(amountCents, currency) || '';
  const checks = Number(checksLimit || 0).toLocaleString('en-US');
  const expiry = formatDateTime(expiresAt);
  const body = layout({
    title: 'Your Scale plan payment link',
    intro: greeting(name),
    paragraphs: [
      'Your Nautilus Scale plan is set at ' + amount + ' a month for ' +
        checks + ' scans a month. Use the button below to pay through Stripe.',
      'Scale starts when your payment goes through. Until then, your current plan stays as it is.',
    ],
    details: [
      { label: 'Price', value: amount ? amount + ' a month' : '' },
      { label: 'Scans', value: checks + ' a month' },
      { label: 'Link expires', value: expiry },
    ],
    ctaLabel: 'Pay for Scale',
    ctaUrl: checkoutUrl,
    note: 'This payment link expires on ' + expiry +
      '. If it expires, reply to this email and we will send a fresh one.',
  });
  return { subject: 'Your Nautilus Scale payment link', ...body };
}

const templates = {
  welcome: welcomeEmail,
  verify: verifyEmail,
  passwordReset: passwordResetEmail,
  signInLink: signInLinkEmail,
  emailChanged: emailChangedEmail,
  emailChangeVerify: emailChangeVerifyEmail,
  emailChangeRequested: emailChangeRequestedEmail,
  billing: billingEmail,
  demoResult: demoResultEmail,
  usageAlert: usageAlertEmail,
  failureAlert: failureAlertEmail,
  signupAlertAdmin: signupAlertAdminEmail,
  subscriptionAlertAdmin: subscriptionAlertAdminEmail,
  teamInvite: teamInviteEmail,
  twoFactorCode: twoFactorCodeEmail,
  securityNotice: securityNoticeEmail,
  scalePaymentLink: scalePaymentLinkEmail,
};

// Admin template catalog. Sample data uses obvious preview links and
// never a real token, customer, invoice, or photo. Conditional copy
// gets its own catalog row (signup vs admin-created welcome, 80% vs
// 100% usage, each two-factor purpose, and so on) so every sentence
// Cameron sees in the editor is real editable text. Placeholders are
// only true dynamic values: names, plan, amounts, dates, codes.
const TEMPLATE_CATALOG = [
  {
    id: 'welcomeSignup', template: 'welcome', label: 'Welcome and verify (signup)',
    description: 'Sent when someone creates their own account.',
    trigger: 'Signup',
    sample: (appUrl) => ({
      name: 'Cameron', appUrl, planName: 'Free', adminCreated: false,
      verifyUrl: appLink(appUrl, '/verify-email?token=preview'),
    }),
  },
  {
    id: 'welcomeAdminCreated', template: 'welcome',
    label: 'Welcome and verify (admin created)',
    description: 'Sent when an admin creates a customer account.',
    trigger: 'Admin-created customer',
    sample: (appUrl) => ({
      name: 'Cameron', appUrl, planName: 'Starter', adminCreated: true,
      verifyUrl: appLink(appUrl, '/verify-email?token=preview'),
    }),
  },
  {
    id: 'verify', template: 'verify', label: 'Verify email',
    description: 'Fresh verification link for an existing account.',
    trigger: 'Resend verification',
    sample: (appUrl) => ({
      name: 'Cameron',
      verifyUrl: appLink(appUrl, '/verify-email?token=preview'),
    }),
  },
  {
    id: 'passwordReset', template: 'passwordReset', label: 'Password reset',
    description: 'Single-use link to choose a new password.',
    trigger: 'Forgot password or admin reset',
    sample: (appUrl) => ({
      name: 'Cameron',
      resetUrl: appLink(appUrl, '/reset-password?token=preview'),
    }),
  },
  {
    id: 'signInLink', template: 'signInLink', label: 'Sign-in link',
    description: 'One-time magic link that replaces the password step and satisfies email-code two-factor. An authenticator, when set, still applies after it.',
    trigger: 'Email me a sign-in link on the login page',
    sample: (appUrl) => ({
      name: 'Cameron',
      signInUrl: appLink(appUrl, '/magic-login?token=preview'),
    }),
  },
  {
    id: 'emailChangedNew', template: 'emailChanged',
    label: 'Email changed (new inbox)',
    description: 'Notice to the new login inbox, with a verification link.',
    trigger: 'Login email changes (admin or self-serve)',
    sample: (appUrl) => ({
      name: 'Cameron', oldEmail: 'old@example.com',
      newEmail: 'new@example.com', appUrl, recipient: 'new',
      verifyUrl: appLink(appUrl, '/verify-email?token=preview'),
    }),
  },
  {
    id: 'emailChangedOld', template: 'emailChanged',
    label: 'Email changed (old inbox)',
    description: 'Notice to the old login inbox so a hostile change is visible.',
    trigger: 'Login email changes (admin or self-serve)',
    sample: (appUrl) => ({
      name: 'Cameron', oldEmail: 'old@example.com',
      newEmail: 'new@example.com', appUrl, recipient: 'old',
    }),
  },
  {
    id: 'emailChangedNewVerified', template: 'emailChanged',
    label: 'Email changed (new inbox, verified)',
    description: 'Notice to the new login inbox after a self-serve change confirms it.',
    trigger: 'Customer confirms a self-serve email change',
    sample: (appUrl) => ({
      name: 'Cameron', oldEmail: 'old@example.com',
      newEmail: 'new@example.com', appUrl, recipient: 'new',
      verified: true,
    }),
  },
  {
    id: 'emailChangeVerify', template: 'emailChangeVerify',
    label: 'Confirm new email',
    description: 'Confirmation link to the new inbox. The login email flips only after it is used.',
    trigger: 'Customer requests an email change in Profile',
    sample: (appUrl) => ({
      name: 'Cameron', oldEmail: 'old@example.com',
      newEmail: 'new@example.com',
      confirmUrl: appLink(appUrl, '/confirm-email?token=preview'),
    }),
  },
  {
    id: 'emailChangeRequested', template: 'emailChangeRequested',
    label: 'Email change requested (old inbox)',
    description: 'Notice to the current inbox when a change is requested, before it finishes.',
    trigger: 'Customer requests an email change in Profile',
    sample: (appUrl) => ({
      name: 'Cameron', oldEmail: 'old@example.com',
      newEmail: 'new@example.com', appUrl,
    }),
  },
  {
    id: 'demoResult', template: 'demoResult', label: 'Demo result',
    description: 'Verdict, risk, next step, top evidence, and a free signup nudge.',
    trigger: 'Anonymous demo scan finishes',
    sample: (appUrl) => ({
      verdict: 'likely_ai_edited', riskScore: 90,
      evidenceSignals: [
        'Verified AI edit marker found in this photo.',
      ],
      recommendedNextStep: 'Ask for another photo of the item and packaging.',
      appUrl,
    }),
  },
  {
    id: 'usageAlert80', template: 'usageAlert',
    label: 'Usage alert 80% (customer)',
    description: 'Sent at 80% of the monthly scan limit.',
    trigger: 'Customer usage alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', audience: 'customer', planName: 'Starter',
      used: 800, limit: 1000, threshold: 80, appUrl,
    }),
  },
  {
    id: 'usageAlert100', template: 'usageAlert',
    label: 'Usage alert 100% (customer)',
    description: 'Sent when the monthly scan limit is used up.',
    trigger: 'Customer usage alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', audience: 'customer', planName: 'Starter',
      used: 1000, limit: 1000, threshold: 100, appUrl,
    }),
  },
  {
    id: 'usageAlertAdmin80', template: 'usageAlert',
    label: 'Usage alert 80% (admin)',
    description: 'Admin copy naming the customer close to their limit.',
    trigger: 'Admin usage alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', audience: 'admin', customerName: 'Jamie Lee',
      customerEmail: 'jamie@example.com', company: 'Example Co',
      planName: 'Starter', used: 800, limit: 1000, threshold: 80, appUrl,
    }),
  },
  {
    id: 'usageAlertAdmin100', template: 'usageAlert',
    label: 'Usage alert 100% (admin)',
    description: 'Admin copy naming the customer who used all their scans.',
    trigger: 'Admin usage alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', audience: 'admin', customerName: 'Jamie Lee',
      customerEmail: 'jamie@example.com', company: 'Example Co',
      planName: 'Starter', used: 1000, limit: 1000, threshold: 100, appUrl,
    }),
  },
  {
    id: 'failureAlert', template: 'failureAlert', label: 'Failure alert (customer)',
    description: 'A scan could not finish. At most once an hour per source.',
    trigger: 'Customer failure alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', audience: 'customer', source: 'gorgias',
      code: 'analyzer_error', appUrl,
    }),
  },
  {
    id: 'failureAlertAdmin', template: 'failureAlert', label: 'Failure alert (admin)',
    description: 'Admin copy naming the customer and source. At most once an hour per source.',
    trigger: 'Admin failure alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', audience: 'admin', customerName: 'Jamie Lee',
      customerEmail: 'jamie@example.com', company: 'Example Co',
      source: 'api', code: 'analyzer_error', appUrl,
    }),
  },
  {
    id: 'signupAlertAdmin', template: 'signupAlertAdmin',
    label: 'Signup alert (admin)',
    description: 'Admin heads-up when a new account signs up.',
    trigger: 'Admin signup alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', customerName: 'Jamie Lee',
      customerEmail: 'jamie@example.com', company: 'Example Co',
      planName: 'Free', appUrl,
    }),
  },
  {
    id: 'subscriptionAlertAdmin', template: 'subscriptionAlertAdmin',
    label: 'Subscription alert (admin)',
    description: 'Admin heads-up when a subscription starts, changes, or cancels.',
    trigger: 'Admin subscription alert toggle on',
    sample: (appUrl) => ({
      name: 'Cameron', customerName: 'Jamie Lee',
      customerEmail: 'jamie@example.com', company: 'Example Co',
      planName: 'Starter', kind: 'subscription_active',
      amountCents: 4900, currency: 'usd', appUrl,
    }),
  },
  {
    id: 'teamInvite', template: 'teamInvite', label: 'Team invite',
    description: 'Invite a teammate to a seat on the account.',
    trigger: 'Owner or admin invites a teammate',
    sample: (appUrl) => ({
      inviterName: 'Cameron', company: 'Example Co', role: 'member',
      inviteUrl: appLink(appUrl, '/accept-invite?token=preview'),
    }),
  },
  {
    id: 'twoFactorCodeLogin', template: 'twoFactorCode',
    label: 'Two-factor email code (sign in)',
    description: 'One-time 6-digit code to finish signing in.',
    trigger: 'Email two-factor code requested at login',
    sample: () => ({ name: 'Cameron', code: '000000', purpose: 'login' }),
  },
  {
    id: 'twoFactorCodeSetup', template: 'twoFactorCode',
    label: 'Two-factor email code (turn on)',
    description: 'One-time 6-digit code to turn on email codes.',
    trigger: 'Email two-factor setup code requested',
    sample: () => ({ name: 'Cameron', code: '000000', purpose: 'setup' }),
  },
  {
    id: 'twoFactorCodeChange', template: 'twoFactorCode',
    label: 'Two-factor email code (confirm change)',
    description: 'One-time 6-digit code to confirm a two-factor change.',
    trigger: 'Email two-factor change code requested',
    sample: () => ({ name: 'Cameron', code: '000000', purpose: 'change' }),
  },
  {
    id: 'securityNoticeAuthenticatorEnabled', template: 'securityNotice',
    label: 'Two-factor changed (authenticator on)',
    description: 'Notice when the authenticator app method is turned on.',
    trigger: 'Two-factor method changed',
    sample: (appUrl) => ({
      name: 'Cameron', method: 'totp', action: 'enabled', appUrl,
    }),
  },
  {
    id: 'securityNoticeEmailEnabled', template: 'securityNotice',
    label: 'Two-factor changed (email codes on)',
    description: 'Notice when email codes are turned on.',
    trigger: 'Two-factor method changed',
    sample: (appUrl) => ({
      name: 'Cameron', method: 'email', action: 'enabled', appUrl,
    }),
  },
  {
    id: 'securityNoticeAuthenticatorDisabled', template: 'securityNotice',
    label: 'Two-factor changed (authenticator off)',
    description: 'Notice when the authenticator app method is turned off.',
    trigger: 'Two-factor method changed',
    sample: (appUrl) => ({
      name: 'Cameron', method: 'totp', action: 'disabled', appUrl,
    }),
  },
  {
    id: 'securityNoticeEmailDisabled', template: 'securityNotice',
    label: 'Two-factor changed (email codes off)',
    description: 'Notice when email codes are turned off.',
    trigger: 'Two-factor method changed',
    sample: (appUrl) => ({
      name: 'Cameron', method: 'email', action: 'disabled', appUrl,
    }),
  },
  {
    id: 'securityNoticeReset', template: 'securityNotice',
    label: 'Two-factor changed (reset by support)',
    description: 'Notice when support resets two-factor authentication.',
    trigger: 'Admin resets two-factor',
    sample: (appUrl) => ({
      name: 'Cameron', method: 'all', action: 'reset', appUrl,
    }),
  },
  {
    id: 'scalePaymentLink', template: 'scalePaymentLink',
    label: 'Scale payment link',
    description: 'Stripe payment link for admin-assigned Scale terms. Scale starts when they pay.',
    trigger: 'Admin sends the Scale payment link',
    sample: (appUrl) => ({
      name: 'Cameron', amountCents: 500000, currency: 'usd',
      checksLimit: 20000,
      checkoutUrl: 'https://checkout.stripe.com/c/pay/preview',
      expiresAt: '2027-01-01T00:00:00.000Z',
    }),
  },
  {
    id: 'billingActive', template: 'billing', label: 'Billing: plan active',
    description: 'Paid subscription activation notice.',
    trigger: 'Stripe checkout or subscription activation',
    sample: (appUrl) => ({
      name: 'Cameron', kind: 'subscription_active', planName: 'Starter',
      currentPeriodEnd: '2027-01-30T00:00:00.000Z', appUrl,
    }),
  },
  {
    id: 'billingUpdated', template: 'billing', label: 'Billing: plan changed',
    description: 'Plan change notice.',
    trigger: 'Stripe subscription update',
    sample: (appUrl) => ({
      name: 'Cameron', kind: 'subscription_updated', planName: 'Growth',
      currentPeriodEnd: '2027-01-30T00:00:00.000Z', appUrl,
    }),
  },
  {
    id: 'billingCanceled', template: 'billing', label: 'Billing: canceled',
    description: 'Paid subscription cancellation notice.',
    trigger: 'Stripe subscription cancellation',
    sample: (appUrl) => ({
      name: 'Cameron', kind: 'subscription_canceled',
      planName: 'Starter', appUrl,
    }),
  },
  {
    id: 'billingPaymentFailed', template: 'billing',
    label: 'Billing: payment failed',
    description: 'Asks the customer to update billing.',
    trigger: 'Stripe invoice payment failure',
    sample: (appUrl) => ({
      name: 'Cameron', kind: 'payment_failed', planName: 'Starter',
      amountCents: 4900, currency: 'usd', appUrl,
      invoiceUrl: appLink(appUrl, '/dashboard'),
    }),
  },
  {
    id: 'billingPaymentSucceeded', template: 'billing',
    label: 'Billing: payment received',
    description: 'Successful invoice payment notice.',
    trigger: 'Stripe invoice payment success',
    sample: (appUrl) => ({
      name: 'Cameron', kind: 'payment_succeeded', planName: 'Starter',
      amountCents: 4900, currency: 'usd',
      currentPeriodEnd: '2027-01-30T00:00:00.000Z', appUrl,
      invoiceUrl: appLink(appUrl, '/dashboard'),
    }),
  },
];

// ---------- admin-editable subject and body ----------
// The admin can edit the subject and body of every catalog template.
// Every sentence is real text in the default body. Placeholders are
// only true dynamic values like {{name}}, {{planName}}, or {{code}}:
// the editor shows them, validation rejects unknown ones and any
// required one that was deleted, and rendering substitutes the real
// values. Conditional copy lives in separate catalog rows above, not
// in sentence placeholders. The branded shell, heading, detail box,
// button and its link, and the footer with the trademark line are
// automatic and never editable, so a one-time link cannot be broken
// or pasted into copy. Edited text is plain text only: HTML in it is
// escaped by layout().
function ph(key, label, required = false, sensitive = false) {
  return { key, label, required: Boolean(required), sensitive: Boolean(sensitive) };
}

const namePh = () => ph('name', 'First name');
const nameValue = (d) => firstName(d.name) || 'there';

function welcomeEditable(welcomeSentence) {
  return {
    subject: 'Welcome to Nautilus',
    body: 'Hi {{name}},\n\n' + welcomeSentence +
      '\n\nYour {{planName}} plan is active. Please verify this email address so account and billing notices reach the right inbox.' +
      '\n\nThis verification link expires in 24 hours.',
    placeholders: [
      namePh(),
      ph('planName', 'Plan name', true),
    ],
    values: (d) => ({
      name: nameValue(d),
      planName: d.planName || 'Free',
    }),
  };
}

function usageValues(d) {
  return {
    name: nameValue(d),
    customerName: d.customerName || d.company || d.customerEmail || 'A customer',
    customerEmail: d.customerEmail || '',
    company: d.company || '',
    used: String(d.used == null ? '' : d.used),
    limit: String(d.limit == null ? '' : d.limit),
    checksLeft: String(Math.max(0, (d.limit || 0) - (d.used || 0))),
    percent: d.threshold === 100 ? '100%' : '80%',
    planName: d.planName || 'current',
  };
}

const usageCustomerPh = (withLeft) => [
  namePh(),
  ph('used', 'Scans used', true),
  ph('limit', 'Monthly scan limit', true),
  ...(withLeft ? [ph('checksLeft', 'Scans left', true)] : []),
  ph('percent', 'Percent of limit', true),
  ph('planName', 'Plan name', true),
];
const usageAdminPh = (withLeft) => [
  namePh(),
  ph('customerName', 'Customer name', true),
  ph('customerEmail', 'Customer email', true),
  ph('company', 'Company'),
  ph('used', 'Scans used', true),
  ph('limit', 'Monthly scan limit', true),
  ...(withLeft ? [ph('checksLeft', 'Scans left', true)] : []),
  ph('percent', 'Percent of limit', true),
  ph('planName', 'Plan name', true),
];

function twoFactorCodeEditable(sentence) {
  return {
    subject: 'Your Nautilus sign-in code',
    body: 'Hi {{name}},\n\n' + sentence + ' {{code}}' +
      '\n\nThis code works once and expires in 10 minutes. If you did not ask for it, ignore this email and your account stays as it is. Never share this code with anyone. Nautilus will never ask for it by phone or chat.',
    placeholders: [
      namePh(),
      ph('code', 'One-time code', true, true),
    ],
    values: (d) => ({ name: nameValue(d), code: String(d.code || '') }),
  };
}

function securityNoticeEditable(firstSentence, nextSentence) {
  return {
    subject: 'Two-factor authentication changed on Nautilus',
    body: 'Hi {{name}},\n\n' + firstSentence + '\n\n' + nextSentence +
      '\n\nIf you did not make this change, reply to this email right away and change your password.',
    placeholders: [namePh()],
    values: (d) => ({ name: nameValue(d) }),
  };
}

function billingValues(d) {
  return {
    name: nameValue(d),
    planName: d.planName || 'paid',
    amount: formatMoney(d.amountCents, d.currency),
    periodEnd: formatDate(d.currentPeriodEnd),
  };
}

const EDITABLE_TEMPLATES = {
  welcomeSignup: welcomeEditable(
    'Thanks for creating your Nautilus account. Nautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide.'),
  welcomeAdminCreated: welcomeEditable(
    'Your Nautilus account is ready. Nautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide.'),
  verify: {
    subject: 'Verify your Nautilus email',
    body: 'Hi {{name}},\n\nConfirm this email address for your Nautilus account. We use it for sign-in, password resets, and billing notices.\n\nThis link expires in 24 hours. If you did not ask for it, you can ignore this email.',
    placeholders: [namePh()],
    values: (d) => ({ name: nameValue(d) }),
  },
  passwordReset: {
    subject: 'Reset your Nautilus password',
    body: 'Hi {{name}},\n\nUse the button below to choose a new password for your Nautilus account.\n\nThis link works once and expires in 1 hour. If you did not ask for a reset, ignore this email and your password will stay the same.',
    placeholders: [namePh()],
    values: (d) => ({ name: nameValue(d) }),
  },
  signInLink: {
    subject: 'Your Nautilus sign-in link',
    body: 'Hi {{name}},\n\nUse the button below to sign in to your Nautilus account. No password needed.\n\nThis link works once and expires in 15 minutes. If you did not ask for it, ignore this email and your account stays as it is.',
    placeholders: [namePh()],
    values: (d) => ({ name: nameValue(d) }),
  },
  emailChangedNew: {
    subject: 'Your Nautilus email changed',
    body: 'Hi {{name}},\n\nThe sign-in email for your Nautilus account changed from {{oldEmail}} to {{newEmail}}.\n\nUse this email with your existing password the next time you sign in. Please verify it so account and billing notices reach the right inbox.\n\nIf you did not ask for this change, reply to this email right away.',
    placeholders: [
      namePh(),
      ph('oldEmail', 'Old email', true),
      ph('newEmail', 'New email', true),
    ],
    values: (d) => ({
      name: nameValue(d), oldEmail: d.oldEmail || '', newEmail: d.newEmail || '',
    }),
  },
  emailChangedOld: {
    subject: 'Your Nautilus email changed',
    body: 'Hi {{name}},\n\nThe sign-in email for your Nautilus account changed from {{oldEmail}} to {{newEmail}}.\n\nFuture sign-ins, password resets, and billing notices will use the new email. Your password did not change.\n\nIf you did not ask for this change, reply to this email right away.',
    placeholders: [
      namePh(),
      ph('oldEmail', 'Old email', true),
      ph('newEmail', 'New email', true),
    ],
    values: (d) => ({
      name: nameValue(d), oldEmail: d.oldEmail || '', newEmail: d.newEmail || '',
    }),
  },
  emailChangedNewVerified: {
    subject: 'Your Nautilus email changed',
    body: 'Hi {{name}},\n\nThe sign-in email for your Nautilus account changed from {{oldEmail}} to {{newEmail}}.\n\nUse this email with your existing password the next time you sign in. This address is verified.\n\nIf you did not ask for this change, reply to this email right away.',
    placeholders: [
      namePh(),
      ph('oldEmail', 'Old email', true),
      ph('newEmail', 'New email', true),
    ],
    values: (d) => ({
      name: nameValue(d), oldEmail: d.oldEmail || '', newEmail: d.newEmail || '',
    }),
  },
  emailChangeVerify: {
    subject: 'Confirm your new Nautilus email',
    body: 'Hi {{name}},\n\nYou asked to change your Nautilus sign-in email from {{oldEmail}} to {{newEmail}}.\n\nUse the button below to confirm this inbox. Your sign-in email changes only after you confirm, and your password stays the same.\n\nThis link works once and expires in 24 hours. If you did not ask for this change, ignore this email and your account stays as it is.',
    placeholders: [
      namePh(),
      ph('oldEmail', 'Old email', true),
      ph('newEmail', 'New email', true),
    ],
    values: (d) => ({
      name: nameValue(d), oldEmail: d.oldEmail || '', newEmail: d.newEmail || '',
    }),
  },
  emailChangeRequested: {
    subject: 'Nautilus email change requested',
    body: 'Hi {{name}},\n\nSomeone asked to change your Nautilus sign-in email from {{oldEmail}} to {{newEmail}}.\n\nNothing has changed yet. The change finishes only if the new inbox confirms it. If this was not you, sign in and change your password right away.\n\nIf you did ask for this change, confirm it from the new inbox to finish.',
    placeholders: [
      namePh(),
      ph('oldEmail', 'Old email', true),
      ph('newEmail', 'New email', true),
    ],
    values: (d) => ({
      name: nameValue(d), oldEmail: d.oldEmail || '', newEmail: d.newEmail || '',
    }),
  },
  demoResult: {
    subject: 'Your Nautilus demo result: {{verdict}}',
    body: 'Hi {{name}},\n\nHere is the verdict from the photo you just scanned in the Nautilus demo.\n\nEvidence, not proof. Your team makes the final call.',
    placeholders: [
      namePh(),
      ph('verdict', 'Verdict', true),
      ph('riskScore', 'Risk score'),
      ph('nextStep', 'Suggested next step'),
      ph('evidence', 'Top evidence line'),
    ],
    values: (d) => {
      const evidence = (Array.isArray(d.evidenceSignals) ? d.evidenceSignals : [])
        .map(plainDemoEvidence).filter(Boolean);
      return {
        name: nameValue(d),
        verdict: VERDICT_LABELS[d.verdict] || 'Uncertain',
        riskScore: Number.isFinite(Number(d.riskScore))
          ? String(Math.max(0, Math.min(100, Math.round(Number(d.riskScore)))))
          : '',
        nextStep: String(d.recommendedNextStep || '').trim().slice(0, 240),
        evidence: evidence.find((item) => item.startsWith('Verified AI')) ||
          evidence[0] || '',
      };
    },
  },
  usageAlert80: {
    subject: 'Nautilus: you have used {{percent}} of your scans',
    body: 'Hi {{name}},\n\nYou have used {{used}} of your {{limit}} scans this month ({{percent}} of your {{planName}} plan limit).\n\nYou still have {{checksLeft}} scans left this month. Your limit resets on the 1st.\n\nYou get these because usage alerts are on. Turn them off in your dashboard under Account, then Notifications.',
    placeholders: usageCustomerPh(true),
    values: usageValues,
  },
  usageAlert100: {
    subject: 'Nautilus: you have used {{percent}} of your scans',
    body: 'Hi {{name}},\n\nYou have used {{used}} of your {{limit}} scans this month ({{percent}} of your {{planName}} plan limit).\n\nNew scans are paused until next month. Upgrade any time to keep scanning sooner.\n\nYou get these because usage alerts are on. Turn them off in your dashboard under Account, then Notifications.',
    placeholders: usageCustomerPh(false),
    values: usageValues,
  },
  usageAlertAdmin80: {
    subject: 'Nautilus usage alert: {{customerName}} at {{percent}} of limit',
    body: 'Hi {{name}},\n\n{{customerName}} ({{customerEmail}}) has used {{used}} of {{limit}} scans this month ({{percent}} of the {{planName}} plan limit).\n\nThey still have {{checksLeft}} scans left this month.\n\nYou get these because admin usage alerts are on. Turn them off in Admin, then Notifications.',
    placeholders: usageAdminPh(true),
    values: usageValues,
  },
  usageAlertAdmin100: {
    subject: 'Nautilus usage alert: {{customerName}} at {{percent}} of limit',
    body: 'Hi {{name}},\n\n{{customerName}} ({{customerEmail}}) has used {{used}} of {{limit}} scans this month ({{percent}} of the {{planName}} plan limit).\n\nNew scans are blocked until next month or a plan change.\n\nYou get these because admin usage alerts are on. Turn them off in Admin, then Notifications.',
    placeholders: usageAdminPh(false),
    values: usageValues,
  },
  failureAlert: {
    subject: 'Nautilus: a scan could not finish',
    body: 'Hi {{name}},\n\nOne of your scans could not finish just now. Please try again in a few minutes.\n\nIf it keeps happening, reply to this email and we will look into it.\n\nYou get these because failure alerts are on. Turn them off in your dashboard under Account, then Notifications.',
    placeholders: [
      namePh(),
      ph('source', 'Scan source'),
      ph('code', 'Failure code'),
    ],
    values: (d) => ({
      name: nameValue(d),
      source: {
        dashboard: 'Dashboard', api: 'API', gorgias: 'Gorgias',
      }[d.source] || 'Dashboard',
      code: d.code || '',
    }),
  },
  failureAlertAdmin: {
    subject: 'Nautilus failure alert: {{source}} scan failed',
    body: 'Hi {{name}},\n\nA {{source}} scan failed for {{customerName}} ({{customerEmail}}).\n\nFailure alerts send at most once an hour per source, so this may stand for more than one failed scan. Scan the server logs for the cause.\n\nYou get these because admin failure alerts are on. Turn them off in Admin, then Notifications.',
    placeholders: [
      namePh(),
      ph('customerName', 'Customer name', true),
      ph('customerEmail', 'Customer email', true),
      ph('company', 'Company'),
      ph('source', 'Scan source', true),
      ph('code', 'Failure code'),
    ],
    values: (d) => ({
      name: nameValue(d),
      customerName: d.customerName || d.company || d.customerEmail || 'A customer',
      customerEmail: d.customerEmail || '',
      company: d.company || '',
      source: {
        dashboard: 'Dashboard', api: 'API', gorgias: 'Gorgias',
      }[d.source] || 'Dashboard',
      code: d.code || '',
    }),
  },
  signupAlertAdmin: {
    subject: 'Nautilus signup: {{customerName}}',
    body: 'Hi {{name}},\n\n{{customerName}} ({{customerEmail}}) just created a Nautilus account for {{company}} on the {{planName}} plan.\n\nYou get these because admin signup alerts are on. Turn them off in Admin, then Notifications.',
    placeholders: [
      namePh(),
      ph('customerName', 'Customer name', true),
      ph('customerEmail', 'Customer email', true),
      ph('company', 'Company'),
      ph('planName', 'Plan name', true),
    ],
    values: (d) => ({
      name: nameValue(d),
      customerName: d.customerName || d.company || d.customerEmail || 'A new customer',
      customerEmail: d.customerEmail || '',
      company: d.company || 'their company',
      planName: d.planName || 'Free',
    }),
  },
  subscriptionAlertAdmin: {
    subject: 'Nautilus subscription: {{customerName}} {{action}}',
    body: 'Hi {{name}},\n\n{{customerName}} ({{customerEmail}}) {{action}}.\n\nYou get these because admin subscription alerts are on. Turn them off in Admin, then Notifications.',
    placeholders: [
      namePh(),
      ph('customerName', 'Customer name', true),
      ph('customerEmail', 'Customer email', true),
      ph('company', 'Company'),
      ph('planName', 'Plan name'),
      ph('action', 'Subscription change', true),
      ph('amount', 'Amount'),
    ],
    values: (d) => ({
      name: nameValue(d),
      customerName: d.customerName || d.company || d.customerEmail || 'A customer',
      customerEmail: d.customerEmail || '',
      company: d.company || '',
      planName: d.planName || 'paid',
      action: d.kind === 'subscription_canceled'
        ? 'canceled their subscription'
        : d.kind === 'subscription_updated'
          ? 'changed to the ' + (d.planName || 'paid') + ' plan'
          : 'started the ' + (d.planName || 'paid') + ' plan',
      amount: formatMoney(d.amountCents, d.currency),
    }),
  },
  teamInvite: {
    subject: '{{inviterName}} invited you to Nautilus',
    body: 'Hi there,\n\n{{inviterName}} invited you to join {{company}} on Nautilus as {{role}}.\n\nNautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide. Your seat shares the team plan, monthly scans, and scan history.\n\nThis invite link expires in 7 days. If you were not expecting it, you can ignore this email.',
    placeholders: [
      ph('inviterName', 'Inviter name', true),
      ph('company', 'Company', true),
      ph('role', 'Role', true),
    ],
    values: (d) => ({
      inviterName: d.inviterName || 'Your team',
      company: d.company || 'your team',
      role: d.role === 'admin' ? 'an admin' : 'a member',
    }),
  },
  twoFactorCodeLogin: twoFactorCodeEditable(
    'Use this code to finish signing in on Nautilus:'),
  twoFactorCodeSetup: twoFactorCodeEditable(
    'Use this code to turn on email codes for two-factor authentication on Nautilus:'),
  twoFactorCodeChange: twoFactorCodeEditable(
    'Use this code to confirm a two-factor authentication change on Nautilus:'),
  securityNoticeAuthenticatorEnabled: securityNoticeEditable(
    'Authenticator app was turned on for your Nautilus account.',
    'Login now asks for your password, then a code.'),
  securityNoticeEmailEnabled: securityNoticeEditable(
    'Email codes were turned on for your Nautilus account.',
    'Login now asks for your password, then a code.'),
  securityNoticeAuthenticatorDisabled: securityNoticeEditable(
    'Authenticator app was turned off for your Nautilus account.',
    'Your other two-factor method is still on, so login still asks for a code.'),
  securityNoticeEmailDisabled: securityNoticeEditable(
    'Email codes were turned off for your Nautilus account.',
    'Your other two-factor method is still on, so login still asks for a code.'),
  securityNoticeReset: securityNoticeEditable(
    'Two-factor authentication was reset by Nautilus support for your Nautilus account.',
    'At your next login, set up two-factor authentication again before opening your dashboard.'),
  scalePaymentLink: {
    subject: 'Your Nautilus Scale payment link',
    body: 'Hi {{name}},\n\nYour Nautilus Scale plan is set at {{amount}} a month for {{checks}} scans a month. Use the button below to pay through Stripe.\n\nScale starts when your payment goes through. Until then, your current plan stays as it is.\n\nThis payment link expires on {{expiresAt}}. If it expires, reply to this email and we will send a fresh one.',
    placeholders: [
      namePh(),
      ph('amount', 'Monthly price', true),
      ph('checks', 'Monthly scans', true),
      ph('expiresAt', 'Link expiry', true),
    ],
    values: (d) => ({
      name: nameValue(d),
      amount: formatMoney(d.amountCents, d.currency),
      checks: Number(d.checksLimit || 0).toLocaleString('en-US'),
      expiresAt: formatDateTime(d.expiresAt),
    }),
  },
  billingActive: {
    subject: 'Your Nautilus {{planName}} plan is active',
    body: 'Hi {{name}},\n\nYour Nautilus {{planName}} plan is active. The current billing period ends on {{periodEnd}}.\n\nPaid plans can connect your help desk and use the API. Results live in your dashboard and in the ticket.\n\nStripe handles Nautilus payments. Reply to this email if anything looks wrong.',
    placeholders: [
      namePh(),
      ph('planName', 'Plan name', true),
      ph('periodEnd', 'Billing period end date', true),
    ],
    values: billingValues,
  },
  billingUpdated: {
    subject: 'Your Nautilus plan changed',
    body: 'Hi {{name}},\n\nYour Nautilus account is now on the {{planName}} plan. The current billing period ends on {{periodEnd}}.\n\nStripe handles Nautilus payments. Reply to this email if anything looks wrong.',
    placeholders: [
      namePh(),
      ph('planName', 'Plan name', true),
      ph('periodEnd', 'Billing period end date', true),
    ],
    values: billingValues,
  },
  billingCanceled: {
    subject: 'Your Nautilus subscription was canceled',
    body: 'Hi {{name}},\n\nYour paid Nautilus subscription was canceled and your account moved to the Free plan.\n\nYour dashboard scans still work. Help desk and API access need a paid plan.\n\nStripe handles Nautilus payments. Reply to this email if anything looks wrong.',
    placeholders: [namePh()],
    values: billingValues,
  },
  billingPaymentFailed: {
    subject: 'Your Nautilus payment did not go through',
    body: 'Hi {{name}},\n\nStripe could not collect your Nautilus payment of {{amount}}. Please update your payment method so your plan stays active.\n\nStripe handles Nautilus payments. Reply to this email if anything looks wrong.',
    placeholders: [
      namePh(),
      ph('amount', 'Payment amount', true),
    ],
    values: billingValues,
  },
  billingPaymentSucceeded: {
    subject: 'Your Nautilus payment went through',
    body: 'Hi {{name}},\n\nWe received your Nautilus payment of {{amount}}. The current billing period ends on {{periodEnd}}.\n\nStripe handles Nautilus payments. Reply to this email if anything looks wrong.',
    placeholders: [
      namePh(),
      ph('amount', 'Payment amount', true),
      ph('periodEnd', 'Billing period end date', true),
    ],
    values: billingValues,
  },
};

// Overrides saved before the variant split used sentence placeholders
// like {{welcomeLine}} under one shared id per email. They migrate by
// expanding each old placeholder into the real sentence for the
// variant being rendered or edited, so a saved edit keeps working
// and the editor then shows plain editable text. New saves reject
// the old placeholders as unknown.
const LEGACY_TEMPLATE_IDS = {
  welcomeSignup: 'welcome',
  welcomeAdminCreated: 'welcome',
  emailChangedNew: 'emailChanged',
  emailChangedOld: 'emailChanged',
  usageAlert80: 'usageAlert',
  usageAlert100: 'usageAlert',
  usageAlertAdmin80: 'usageAlertAdmin',
  usageAlertAdmin100: 'usageAlertAdmin',
  twoFactorCodeLogin: 'twoFactorCode',
  twoFactorCodeSetup: 'twoFactorCode',
  twoFactorCodeChange: 'twoFactorCode',
  securityNoticeAuthenticatorEnabled: 'securityNotice',
  securityNoticeEmailEnabled: 'securityNotice',
  securityNoticeAuthenticatorDisabled: 'securityNotice',
  securityNoticeEmailDisabled: 'securityNotice',
  securityNoticeReset: 'securityNotice',
};

function legacyEmailTemplateId(id) {
  return LEGACY_TEMPLATE_IDS[id] || null;
}

function legacyExpansion(id, key) {
  const byId = {
    welcomeSignup: {
      welcomeLine: 'Thanks for creating your Nautilus account. Nautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide.',
    },
    welcomeAdminCreated: {
      welcomeLine: 'Your Nautilus account is ready. Nautilus helps your team review customer-submitted damage photos for signs of AI generation or editing, with evidence before you decide.',
    },
    emailChangedNew: {
      changeLine: 'Use this email with your existing password the next time you sign in. Please verify it so account and billing notices reach the right inbox.',
    },
    emailChangedOld: {
      changeLine: 'Future sign-ins, password resets, and billing notices will use the new email. Your password did not change.',
    },
    usageAlert80: {
      limitLine: 'You still have {{checksLeft}} scans left this month. Your limit resets on the 1st.',
    },
    usageAlert100: {
      limitLine: 'New scans are paused until next month. Upgrade any time to keep scanning sooner.',
    },
    usageAlertAdmin80: {
      limitLine: 'They still have {{checksLeft}} scans left this month.',
    },
    usageAlertAdmin100: {
      limitLine: 'New scans are blocked until next month or a plan change.',
    },
    twoFactorCodeLogin: { purposeLine: 'finish signing in' },
    twoFactorCodeSetup: {
      purposeLine: 'turn on email codes for two-factor authentication',
    },
    twoFactorCodeChange: {
      purposeLine: 'confirm a two-factor authentication change',
    },
    securityNoticeAuthenticatorEnabled: {
      methodLabel: 'Authenticator app', actionLine: 'turned on',
      nextLine: 'Login now asks for your password, then a code.',
    },
    securityNoticeEmailEnabled: {
      methodLabel: 'Email codes', actionLine: 'turned on',
      nextLine: 'Login now asks for your password, then a code.',
    },
    securityNoticeAuthenticatorDisabled: {
      methodLabel: 'Authenticator app', actionLine: 'turned off',
      nextLine: 'Your other two-factor method is still on, so login still asks for a code.',
    },
    securityNoticeEmailDisabled: {
      methodLabel: 'Email codes', actionLine: 'turned off',
      nextLine: 'Your other two-factor method is still on, so login still asks for a code.',
    },
    securityNoticeReset: {
      methodLabel: 'Two-factor authentication',
      actionLine: 'reset by Nautilus support',
      nextLine: 'At your next login, set up two-factor authentication again before opening your dashboard.',
    },
  };
  if (byId[id] && byId[id][key] != null) return byId[id][key];
  return {
    planLine: 'Your {{planName}} plan is active. Please verify this email address so account and billing notices reach the right inbox.',
    noteLine: 'This verification link expires in 24 hours.',
    inviteLine: '{{inviterName}} invited you to join {{company}} on Nautilus as {{role}}.',
    team: '{{company}}',
    roleLabel: '{{role}}',
    sourceLabel: '{{source}} scan',
    periodLine: ' The current billing period ends on {{periodEnd}}.',
    amountLine: ' of {{amount}}',
  }[key];
}

function migrateEmailTemplateOverride(id, override) {
  if (!override) return null;
  const expand = (text) => String(text == null ? '' : text).replace(
    /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g,
    (whole, key) => {
      const replacement = legacyExpansion(id, key);
      return replacement == null ? whole : replacement;
    });
  return {
    ...override,
    subject: expand(override.subject),
    body: expand(override.body),
  };
}

// Which catalog row a real send belongs to, so the right override
// applies and the log can name the exact variant, not just the
// shared function behind it.
function catalogIdForTemplate(template, data = {}) {
  if (template === 'welcome') {
    return data.adminCreated ? 'welcomeAdminCreated' : 'welcomeSignup';
  }
  if (template === 'emailChanged') {
    if (data.recipient === 'old') return 'emailChangedOld';
    return data.verified ? 'emailChangedNewVerified' : 'emailChangedNew';
  }
  if (template === 'usageAlert') {
    const admin = data.audience === 'admin';
    const full = data.threshold === 100;
    return admin
      ? (full ? 'usageAlertAdmin100' : 'usageAlertAdmin80')
      : (full ? 'usageAlert100' : 'usageAlert80');
  }
  if (template === 'failureAlert') {
    return data.audience === 'admin' ? 'failureAlertAdmin' : 'failureAlert';
  }
  if (template === 'twoFactorCode') {
    return {
      setup: 'twoFactorCodeSetup',
      change: 'twoFactorCodeChange',
    }[data.purpose] || 'twoFactorCodeLogin';
  }
  if (template === 'securityNotice') {
    if (data.action === 'reset') return 'securityNoticeReset';
    const email = data.method === 'email';
    if (data.action === 'enabled') {
      return email
        ? 'securityNoticeEmailEnabled'
        : 'securityNoticeAuthenticatorEnabled';
    }
    return email
      ? 'securityNoticeEmailDisabled'
      : 'securityNoticeAuthenticatorDisabled';
  }
  if (template === 'billing') {
    return {
      subscription_active: 'billingActive',
      subscription_updated: 'billingUpdated',
      subscription_canceled: 'billingCanceled',
      payment_failed: 'billingPaymentFailed',
      payment_succeeded: 'billingPaymentSucceeded',
    }[data.kind] || 'billingUpdated';
  }
  return EDITABLE_TEMPLATES[template] ? template : null;
}

function emailTemplateDefinition(id) {
  const entry = TEMPLATE_CATALOG.find((item) => item.id === id);
  const editable = EDITABLE_TEMPLATES[id];
  if (!entry || !editable) return null;
  return {
    id: entry.id,
    template: entry.template,
    label: entry.label,
    description: entry.description,
    trigger: entry.trigger,
    defaultSubject: editable.subject,
    defaultBody: editable.body,
    placeholders: editable.placeholders.map((p) => ({ ...p })),
  };
}

function placeholdersIn(text) {
  const found = [];
  const re = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;
  let match;
  while ((match = re.exec(String(text || '')))) found.push(match[1]);
  return found;
}

// Plain-error validation for an admin edit. Returns the cleaned
// subject/body on success so what is stored is exactly what renders.
function validateEmailTemplateOverride(id, subject, body) {
  const definition = emailTemplateDefinition(id);
  if (!definition) return { ok: false, error: 'Email template not found.' };
  const cleanSubject = cleanHeader(subject);
  const cleanBody = String(body == null ? '' : body)
    .replace(/\r\n?/g, '\n').trim();
  if (!cleanSubject) return { ok: false, error: 'Subject cannot be empty.' };
  if (cleanSubject.length > 200) {
    return { ok: false, error: 'Subject is too long. Keep it under 200 characters.' };
  }
  if (!cleanBody) return { ok: false, error: 'Body cannot be empty.' };
  if (cleanBody.length > 5000) {
    return { ok: false, error: 'Body is too long. Keep it under 5,000 characters.' };
  }
  if ((cleanSubject + cleanBody).includes('\u2014')) {
    return { ok: false, error: 'Use a hyphen instead of an em dash.' };
  }
  if ((cleanSubject + cleanBody).includes('\u00ae')) {
    return {
      ok: false,
      error: 'Nautilus is not a registered trademark yet. Use the footer trademark line only, not the registered symbol.',
    };
  }
  // A pasted one-time link or key in copy would mail a secret to
  // every recipient and land it in logs. The real link rides in the
  // automatic button, so copy never needs one.
  if (/[?&]token=|Bearer\s+\S+|\bsk_(live|test)_|\bre_[A-Za-z0-9]{8,}|checkout\.stripe\.com\/|\bcs_(live|test)_/.test(
    cleanSubject + '\n' + cleanBody)) {
    return {
      ok: false,
      error: 'That looks like a secret link or key. Links are added automatically by the button, so remove it from the copy.',
    };
  }
  for (const [where, text] of [['subject', cleanSubject], ['body', cleanBody]]) {
    const stripped = text.replace(/\{\{\s*[A-Za-z][A-Za-z0-9]*\s*\}\}/g, '');
    if (stripped.includes('{{') || stripped.includes('}}')) {
      return {
        ok: false,
        error: 'A placeholder in the ' + where + ' is not written correctly. Use the form {{name}}.',
      };
    }
  }
  const allowed = new Map(
    definition.placeholders.map((p) => [p.key, p]));
  const usedSubject = placeholdersIn(cleanSubject);
  const usedBody = placeholdersIn(cleanBody);
  const unknown = [...new Set([...usedSubject, ...usedBody])]
    .filter((key) => !allowed.has(key));
  if (unknown.length) {
    return {
      ok: false,
      error: 'Unknown placeholder ' +
        unknown.map((key) => '{{' + key + '}}').join(', ') +
        '. Use only the placeholders listed for this template.',
    };
  }
  const sensitiveInSubject = usedSubject
    .filter((key) => allowed.get(key).sensitive);
  if (sensitiveInSubject.length) {
    return {
      ok: false,
      error: sensitiveInSubject.map((key) => '{{' + key + '}}').join(', ') +
        ' cannot go in the subject. Codes stay in the body only.',
    };
  }
  const used = new Set([...usedSubject, ...usedBody]);
  const missing = definition.placeholders
    .filter((p) => p.required && !used.has(p.key));
  if (missing.length) {
    return {
      ok: false,
      error: 'Keep ' +
        missing.map((p) => '{{' + p.key + '}} (' + p.label.toLowerCase() + ')')
          .join(', ') +
        ' in the subject or body. Recipients need that detail.',
    };
  }
  return { ok: true, subject: cleanSubject, body: cleanBody };
}

function substitutePlaceholders(text, values) {
  return String(text || '').replace(
    /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g,
    (whole, key) => (values[key] == null ? '' : String(values[key])));
}

// Renders one catalog template with sample or real data. The
// editable subject/body (default, saved override, or migrated legacy
// override) is the source of truth for the copy, rendered inside the
// template function's shell, detail box, bullets, and button. That
// way what Cameron reads in the editor is what sends, with no hidden
// code-written sentences.
function renderEmailTemplate(id, data = {}, override = null) {
  const entry = TEMPLATE_CATALOG.find((item) => item.id === id);
  const editable = EDITABLE_TEMPLATES[id];
  if (!entry || !editable) return null;
  const fallback = templates[entry.template](data);
  const effective = override
    ? migrateEmailTemplateOverride(id, override)
    : { subject: editable.subject, body: editable.body };
  const scanned = validateEmailTemplateOverride(
    id, effective.subject, effective.body);
  if (!scanned.ok) {
    const err = new Error(scanned.error);
    err.code = 'invalid_email_template_override';
    throw err;
  }
  const values = editable.values(data || {});
  const subject = cleanHeader(substitutePlaceholders(scanned.subject, values));
  const bodyText = substitutePlaceholders(scanned.body, values)
    .replace(/\n{3,}/g, '\n\n').trim();
  const paragraphs = bodyText.split(/\n\s*\n/)
    .map((p) => p.trim()).filter(Boolean);
  const parts = fallback.parts || {};
  // The detail box stays even when the body carries the code inline:
  // the big boxed code is the part people actually read and copy.
  const details = parts.details || [];
  let bullets = parts.bullets || [];
  if (placeholdersIn(scanned.body).includes('evidence')) bullets = [];
  const rendered = layout({
    title: parts.title || entry.label,
    intro: paragraphs[0] || '',
    paragraphs: paragraphs.slice(1),
    details,
    bullets,
    bulletTitle: parts.bulletTitle,
    ctaLabel: parts.ctaLabel,
    ctaUrl: parts.ctaUrl,
  });
  return { subject, text: rendered.text, html: rendered.html, parts: rendered.parts };
}

function listEmailTemplates() {
  return TEMPLATE_CATALOG.map((entry) => {
    const definition = emailTemplateDefinition(entry.id);
    return {
      id: entry.id,
      template: entry.template,
      label: entry.label,
      description: entry.description,
      trigger: entry.trigger,
      defaultSubject: definition.defaultSubject,
      defaultBody: definition.defaultBody,
      placeholders: definition.placeholders,
    };
  });
}

// Preview renders sample data through the saved override when one
// exists, and carries the editor state (current subject/body,
// defaults, placeholders) alongside the rendered sample.
function previewEmailTemplate(id, appUrl, override = null) {
  const entry = TEMPLATE_CATALOG.find((item) => item.id === id);
  if (!entry) return null;
  const definition = emailTemplateDefinition(id);
  const migrated = override
    ? migrateEmailTemplateOverride(id, override) : null;
  const content = renderEmailTemplate(id, entry.sample(appUrl), migrated);
  return {
    id: entry.id,
    template: entry.template,
    label: entry.label,
    description: entry.description,
    trigger: entry.trigger,
    subject: content.subject,
    text: content.text,
    html: content.html,
    customized: Boolean(override),
    editableSubject: migrated ? migrated.subject : definition.defaultSubject,
    editableBody: migrated ? migrated.body : definition.defaultBody,
    defaultSubject: definition.defaultSubject,
    defaultBody: definition.defaultBody,
    placeholders: definition.placeholders,
    overrideUpdatedAt: override ? (override.updatedAt || null) : null,
    overrideUpdatedBy: override ? (override.updatedBy || '') : '',
  };
}

function encodeHeader(value) {
  const text = cleanHeader(value);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return '=?UTF-8?B?' + Buffer.from(text, 'utf8').toString('base64') + '?=';
}

function base64Lines(text) {
  return Buffer.from(String(text || ''), 'utf8').toString('base64')
    .replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function buildMime(message, config) {
  const boundary = 'nautilus-' + crypto.randomBytes(12).toString('hex');
  const headers = [
    'From: ' + formatAddress(message.from || config.from),
    'To: ' + formatAddress(message.to),
    'Subject: ' + encodeHeader(message.subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + crypto.randomUUID() + '@nautiluscx.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
  ];
  if (message.replyTo || config.replyTo) {
    headers.splice(2, 0, 'Reply-To: ' + formatAddress(message.replyTo || config.replyTo));
  }
  return headers.join('\r\n') + '\r\n\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Type: text/plain; charset=UTF-8\r\n' +
    'Content-Transfer-Encoding: base64\r\n\r\n' +
    base64Lines(message.text) + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Type: text/html; charset=UTF-8\r\n' +
    'Content-Transfer-Encoding: base64\r\n\r\n' +
    base64Lines(message.html) + '\r\n' +
    '--' + boundary + '--\r\n';
}

class SmtpClient {
  constructor(config) {
    this.config = config;
    this.socket = null;
    this.buffer = '';
    this.waiters = [];
    this.lines = [];
  }

  connect() {
    const { host, port, secure } = this.config.smtp;
    return new Promise((resolve, reject) => {
      // Force IPv4 and disable Happy Eyeballs. Render has no IPv6
      // egress, so resolving smtp.gmail.com to AAAA records made
      // Node try unreachable IPv6 addresses and reject with an
      // empty AggregateError. family: 4 limits DNS to A records.
      const connectOptions = {
        host, port, family: 4, autoSelectFamily: false,
        timeout: this.config.timeoutMs,
      };
      const onError = (err) => reject(new Error(
        'SMTP connection to ' + host + ':' + port + ' failed: ' +
        describeError(err)));
      const socket = secure
        ? tls.connect({ ...connectOptions, servername: host }, () => {
          socket.removeListener('error', onError);
          resolve();
        })
        : net.connect(connectOptions, () => {
          socket.removeListener('error', onError);
          resolve();
        });
      this.socket = socket;
      socket.setEncoding('utf8');
      socket.setTimeout(this.config.timeoutMs);
      socket.once('error', onError);
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('timeout', () => {
        const err = new Error('SMTP connection timed out.');
        this.fail(err);
        socket.destroy(err);
      });
      socket.on('error', (err) => this.fail(err));
      socket.on('close', () => {
        if (this.waiters.length) this.fail(new Error('SMTP connection closed.'));
      });
    });
  }

  fail(err) {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      this.lines.push(line);
      this.pump();
    }
  }

  pump() {
    while (this.waiters.length && this.lines.length) {
      const waiter = this.waiters[0];
      const line = this.lines.shift();
      waiter.lines.push(line);
      // Final SMTP reply line is "250 text" or a bare "250".
      if (/^\d{3}( |$)/.test(line)) {
        this.waiters.shift();
        const code = Number(line.slice(0, 3));
        const text = waiter.lines.join('\n');
        if (code >= 200 && code < 400) waiter.resolve({ code, text, lines: waiter.lines });
        else waiter.reject(Object.assign(
          new Error('SMTP error ' + code + ': ' + line.slice(4, 180)),
          { smtpCode: code }));
      }
    }
  }

  readReply() {
    return new Promise((resolve, reject) => {
      this.waiters.push({ lines: [], resolve, reject });
      this.pump();
    });
  }

  async command(line) {
    const reply = this.readReply();
    this.socket.write(line + '\r\n');
    return reply;
  }

  async startTls() {
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('timeout');
    plain.removeAllListeners('error');
    plain.removeAllListeners('close');
    const secureSocket = tls.connect({
      socket: plain,
      servername: this.config.smtp.host,
    });
    this.socket = secureSocket;
    this.buffer = '';
    this.lines = [];
    secureSocket.setEncoding('utf8');
    secureSocket.setTimeout(this.config.timeoutMs);
    secureSocket.on('data', (chunk) => this.onData(chunk));
    secureSocket.on('timeout', () => {
      const err = new Error('SMTP connection timed out.');
      this.fail(err);
      secureSocket.destroy(err);
    });
    secureSocket.on('error', (err) => this.fail(err));
    secureSocket.on('close', () => {
      if (this.waiters.length) this.fail(new Error('SMTP connection closed.'));
    });
    await new Promise((resolve, reject) => {
      secureSocket.once('secureConnect', resolve);
      secureSocket.once('error', reject);
    });
  }

  async ehlo() {
    try {
      return await this.command('EHLO ' + this.config.smtp.heloName);
    } catch {
      return this.command('HELO ' + this.config.smtp.heloName);
    }
  }

  async authenticate(extensions) {
    const { user, pass, auth } = this.config.smtp;
    if (!auth) return;
    const advertised = String(extensions || '').toUpperCase();
    if (advertised.includes('AUTH') && advertised.includes('PLAIN')) {
      const token = Buffer.from('\0' + user + '\0' + pass, 'utf8').toString('base64');
      await this.command('AUTH PLAIN ' + token);
      return;
    }
    await this.command('AUTH LOGIN');
    await this.command(Buffer.from(user, 'utf8').toString('base64'));
    await this.command(Buffer.from(pass, 'utf8').toString('base64'));
  }

  async send(message) {
    await this.connect();
    try {
      await this.readReply(); // greeting
      let ehlo = await this.ehlo();
      const starttlsMode = this.config.smtp.starttls;
      const wantsStartTls = !this.config.smtp.secure && starttlsMode !== 'false' &&
        starttlsMode !== 'off' && starttlsMode !== 'none';
      if (wantsStartTls && /STARTTLS/i.test(ehlo.text)) {
        await this.command('STARTTLS');
        await this.startTls();
        ehlo = await this.ehlo();
      } else if (!this.config.smtp.secure &&
        (starttlsMode === 'true' || starttlsMode === 'required')) {
        throw new Error('SMTP server does not offer STARTTLS.');
      }
      await this.authenticate(ehlo.text);
      const from = parseAddress(message.from || this.config.from).email;
      const to = parseAddress(message.to).email;
      await this.command('MAIL FROM:<' + from + '>');
      await this.command('RCPT TO:<' + to + '>');
      await this.command('DATA');
      const mime = buildMime(message, this.config)
        .replace(/\r\n\./g, '\r\n..');
      const reply = this.readReply();
      this.socket.write(mime + '\r\n.\r\n');
      const accepted = await reply;
      await this.command('QUIT').catch(() => {});
      return { id: accepted.text.slice(0, 180) };
    } finally {
      if (this.socket) this.socket.destroy();
    }
  }
}

async function sendViaResend(message, config, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const res = await fetchImpl(config.resend.apiBase + '/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + config.resend.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: message.from || config.from,
        to: [parseAddress(message.to).email],
        subject: cleanHeader(message.subject),
        text: message.text,
        html: message.html,
        ...(message.replyTo || config.replyTo
          ? { reply_to: parseAddress(message.replyTo || config.replyTo).email }
          : {}),
      }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data.message || data.error || ('Resend error ' + res.status);
      throw new Error(String(detail).slice(0, 240));
    }
    return { id: data.id || null };
  } finally {
    clearTimeout(timer);
  }
}

function validateMessage(message) {
  if (!message || typeof message !== 'object') return 'Email message is missing.';
  if (!EMAIL_RE.test(parseAddress(message.to).email)) return 'Email recipient is invalid.';
  if (!cleanHeader(message.subject)) return 'Email subject is missing.';
  if (!message.text && !message.html) return 'Email body is missing.';
  return null;
}

function createEmailService(options = {}) {
  const env = options.env || process.env;
  const config = options.config || emailConfig(env);
  const logger = options.logger || console;
  const fetchImpl = options.fetch || globalThis.fetch;

  async function send(message) {
    const template = cleanHeader(message && message.template) || 'email';
    const to = parseAddress(message && message.to).email;
    const invalid = validateMessage(message);
    if (invalid) {
      logger.error('[nautilus] email failed:', template, 'to', to || '(invalid)', invalid);
      return { ok: false, skipped: false, provider: config.provider, error: invalid };
    }
    if (!config.configured) {
      logger.log('[nautilus] email skipped (not configured):', template, 'to', to);
      return { ok: false, skipped: true, provider: 'none', error: 'Email is not configured.' };
    }
    try {
      const result = config.provider === 'resend'
        ? await sendViaResend(message, config, fetchImpl)
        : await new SmtpClient(config).send(message);
      logger.log('[nautilus] email sent:', template, 'to', to, 'via', config.provider);
      return { ok: true, skipped: false, provider: config.provider, id: result.id || null };
    } catch (err) {
      // Never log the message body: reset and verification links are secrets.
      // describeError unwraps AggregateError so admin logs show the
      // real connect/auth cause instead of a bare error name.
      const detail = describeError(err).slice(0, 400);
      logger.error('[nautilus] email failed:', template, 'to', to,
        'via', config.provider, detail);
      return {
        ok: false,
        skipped: false,
        provider: config.provider,
        error: detail,
      };
    }
  }

  return {
    config,
    configured: config.configured,
    provider: config.provider,
    send,
    // Fire-and-forget variant for callers that must not wait. send()
    // already catches provider errors, so this cannot reject.
    queue(message) {
      return Promise.resolve().then(() => send(message));
    },
  };
}

async function sendEmail(message, options) {
  return createEmailService(options).send(message);
}

module.exports = {
  templates,
  welcomeEmail,
  verifyEmail,
  passwordResetEmail,
  signInLinkEmail,
  emailChangedEmail,
  emailChangeVerifyEmail,
  emailChangeRequestedEmail,
  billingEmail,
  demoResultEmail,
  usageAlertEmail,
  failureAlertEmail,
  signupAlertAdminEmail,
  subscriptionAlertAdminEmail,
  teamInviteEmail,
  twoFactorCodeEmail,
  securityNoticeEmail,
  scalePaymentLinkEmail,
  listEmailTemplates,
  previewEmailTemplate,
  emailTemplateDefinition,
  validateEmailTemplateOverride,
  renderEmailTemplate,
  catalogIdForTemplate,
  legacyEmailTemplateId,
  migrateEmailTemplateOverride,
  emailConfig,
  emailConfigured,
  publicEmailConfig,
  adminEmailConfig,
  createEmailService,
  sendEmail,
  buildMime,
  parseAddress,
  escapeHtml,
  describeError,
  normalizeSmtpPass,
};
