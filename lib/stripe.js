// Stripe billing helpers, no SDK. Plain https form-encoded calls to
// api.stripe.com, plus webhook signature verification with node:crypto.
//
// Env:
//   STRIPE_SECRET_KEY    , required for checkout/portal (503 without it)
//   STRIPE_WEBHOOK_SECRET, required to accept webhooks
//   STRIPE_PRICE_STARTER / STRIPE_PRICE_GROWTH, optional pre-made Price IDs;
//     when absent, a Product + recurring Price is created on first checkout
//     and the IDs are cached in the store's settings table.
const crypto = require('crypto');

const PLANS = {
  free: { name: 'Free', checksLimit: 20, amountCents: 0 },
  starter: { name: 'Starter', checksLimit: 1000, amountCents: 4900 },
  growth: { name: 'Growth', checksLimit: 5000, amountCents: 14900 },
  // scale: custom / contact, no self-serve checkout
};

const apiBase = () => (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, '');
const secretKey = () => process.env.STRIPE_SECRET_KEY || '';
const billingConfigured = () => Boolean(secretKey());

// Stripe's API takes application/x-www-form-urlencoded with bracketed keys
// for nested objects/arrays: metadata[user_id]=1, line_items[0][price]=...
function formEncode(params, prefix, out) {
  out = out || [];
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item !== null && typeof item === 'object') formEncode(item, `${name}[${i}]`, out);
        else out.push([`${name}[${i}]`, String(item)]);
      });
    } else if (typeof value === 'object') {
      formEncode(value, name, out);
    } else {
      out.push([name, String(value)]);
    }
  }
  return out;
}

async function stripeRequest(method, path, params) {
  const res = await fetch(apiBase() + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + secretKey(),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: method === 'GET' ? undefined
      : new URLSearchParams(formEncode(params)).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (data.error && data.error.message) || ('Stripe error ' + res.status);
    throw Object.assign(new Error(message), { status: 502, stripeStatus: res.status });
  }
  return data;
}

// Resolve the Stripe Price ID for a paid plan: env override first, then the
// cached ID in settings, otherwise create Product + Price and cache both.
async function ensurePriceId(store, plan) {
  const cfg = PLANS[plan];
  if (!cfg || !cfg.amountCents) throw Object.assign(new Error('Unknown plan.'), { status: 400 });
  const envId = process.env['STRIPE_PRICE_' + plan.toUpperCase()];
  if (envId) return envId;
  const cached = await store.getSetting('stripe_price_' + plan);
  if (cached) {
    try { await stripeRequest('GET', '/v1/prices/' + cached); return cached; }
    catch (e) { if (!/No such price/.test(e.message)) throw e; await store.setSetting('stripe_price_' + plan, ''); await store.setSetting('stripe_product_' + plan, ''); }
  }
  let productId = await store.getSetting('stripe_product_' + plan);
  if (!productId) {
    const product = await stripeRequest('POST', '/v1/products', {
      name: 'Nautilus ' + cfg.name,
      description: cfg.checksLimit + ' claim-photo checks per month',
      metadata: { plan },
    });
    productId = product.id;
    await store.setSetting('stripe_product_' + plan, productId);
  }
  const price = await stripeRequest('POST', '/v1/prices', {
    product: productId,
    unit_amount: cfg.amountCents,
    currency: 'usd',
    recurring: { interval: 'month' },
    metadata: { plan },
  });
  await store.setSetting('stripe_price_' + plan, price.id);
  return price.id;
}

// Which plan a subscription's price corresponds to (env or cached IDs).
async function planForPriceId(store, priceId) {
  if (!priceId) return null;
  for (const plan of ['starter', 'growth']) {
    if (process.env['STRIPE_PRICE_' + plan.toUpperCase()] === priceId) return plan;
    if ((await store.getSetting('stripe_price_' + plan)) === priceId) return plan;
  }
  return null;
}

// Verify a Stripe webhook signature header: t=<ts>,v1=<hmac>[,v1=<hmac>...]
// Signed payload is "<t>.<raw body>", HMAC-SHA256 with the webhook secret.
function verifyWebhookSignature(rawBody, header, secret, toleranceSec = 300) {
  if (!header || !secret) return false;
  let timestamp = null;
  const signatures = [];
  for (const part of String(header).split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !signatures.length) return false;
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(timestamp + '.' + rawBody, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expected);
  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig);
    return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
  });
}

module.exports = {
  PLANS,
  billingConfigured,
  stripeRequest,
  ensurePriceId,
  planForPriceId,
  verifyWebhookSignature,
  formEncode,
};
