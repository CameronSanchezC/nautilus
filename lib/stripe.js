// Stripe billing helpers, no SDK. Plain https form-encoded calls to
// api.stripe.com, plus webhook signature verification with node:crypto.
//
// Env:
//   STRIPE_SECRET_KEY    , required for checkout/portal (503 without it)
//   STRIPE_WEBHOOK_SECRET, required to accept webhooks
//   STRIPE_PRICE_STARTER / STRIPE_PRICE_GROWTH, optional pre-made Price IDs;
//     when absent, a Product + recurring Price is created on first checkout
//     and the IDs are cached in the store's settings table. An env Price ID
//     overrides admin pricing for checkout, so admin saves for that plan are
//     refused while it is set instead of silently doing nothing.
//
// Pricing: PLANS below is only the default. Cameron can edit the Starter
// and Growth price and monthly checks in Admin > Pricing; the live values
// live in settings (pricing_<plan>_amount_cents / _checks_limit) and are
// read through getPricing(). Saving creates a new Stripe monthly Price for
// each changed plan, and for any unchanged plan missing a usable price.
// Existing subscribers never get a worse deal: they
// move down to a lower price and up to a higher checks limit, while a
// price rise or checks cut only applies to new subscribers. Old Price
// IDs are kept in stripe_price_history_<plan> so their webhooks still
// map to the plan.
//
// Scale is the highest tier and has no global price: Cameron assigns a
// custom price and checks limit per customer (Admin > Customers >
// customer > Scale). Each Scale customer gets their own Stripe Product
// and monthly Price carrying plan=scale, their user_id, and their checks
// limit in metadata, so webhooks apply exactly the terms they paid for.
// Scale is never self-serve: the public checkout only sells Starter and
// Growth.
const crypto = require('crypto');

const PLANS = {
  free: { name: 'Free', checksLimit: 20, amountCents: 0 },
  starter: { name: 'Starter', checksLimit: 1000, amountCents: 4900 },
  growth: { name: 'Growth', checksLimit: 5000, amountCents: 14900 },
  // Scale: custom price and checks per customer, assigned by the admin.
  // No global amount or limit, and no self-serve checkout.
  scale: { name: 'Scale', checksLimit: null, amountCents: null, custom: true },
};
const PAID_PLANS = ['starter', 'growth'];
// Sanity bounds for admin edits: $1 to $10,000 a month, 1 to 1,000,000 checks.
const MIN_AMOUNT_CENTS = 100;
const MAX_AMOUNT_CENTS = 1000000;
const MIN_CHECKS_LIMIT = 1;
const MAX_CHECKS_LIMIT = 1000000;
// Scale deals are negotiated, so the ceiling is higher: $1 to $100,000 a
// month, 1 to 10,000,000 checks.
const SCALE_MAX_AMOUNT_CENTS = 10000000;
const SCALE_MAX_CHECKS_LIMIT = 10000000;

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

// ---------- pricing (admin-editable, defaults in PLANS) ----------
const pricingKeys = (plan) => ({
  amountCents: 'pricing_' + plan + '_amount_cents',
  checksLimit: 'pricing_' + plan + '_checks_limit',
});
const envPriceId = (plan) => process.env['STRIPE_PRICE_' + plan.toUpperCase()] || '';

function validAmountCents(v) {
  return Number.isInteger(v) && v >= MIN_AMOUNT_CENTS && v <= MAX_AMOUNT_CENTS;
}
function validChecksLimit(v) {
  return Number.isInteger(v) && v >= MIN_CHECKS_LIMIT && v <= MAX_CHECKS_LIMIT;
}

// Live pricing for every plan. Stored values win; a missing or corrupt
// stored value falls back to the PLANS default for that field only, so a
// bad settings row can never zero out a price or a limit.
async function getPricing(store) {
  const pricing = { free: { ...PLANS.free }, scale: { ...PLANS.scale } };
  for (const plan of PAID_PLANS) {
    const keys = pricingKeys(plan);
    const [amountRaw, checksRaw] = await Promise.all([
      store.getSetting(keys.amountCents),
      store.getSetting(keys.checksLimit),
    ]);
    const amountCents = Number(amountRaw);
    const checksLimit = Number(checksRaw);
    pricing[plan] = {
      name: PLANS[plan].name,
      amountCents: validAmountCents(amountCents) ? amountCents : PLANS[plan].amountCents,
      checksLimit: validChecksLimit(checksLimit) ? checksLimit : PLANS[plan].checksLimit,
    };
  }
  return pricing;
}

// Validate an admin pricing payload: both paid plans, integer cents and
// integer checks inside the sanity bounds. Throws a 400 with a plain
// message naming the field, so the admin UI can show it as is.
function validatePricingInput(input) {
  const out = {};
  for (const plan of PAID_PLANS) {
    const raw = input && typeof input === 'object' ? input[plan] : null;
    if (!raw || typeof raw !== 'object') {
      throw Object.assign(
        new Error('Send pricing for both Starter and Growth.'), { status: 400 });
    }
    const amountCents = raw.amountCents;
    const checksLimit = raw.checksLimit;
    if (!validAmountCents(amountCents)) {
      throw Object.assign(new Error(
        PLANS[plan].name + ' price must be between $1 and $10,000 a month.'),
        { status: 400 });
    }
    if (!validChecksLimit(checksLimit)) {
      throw Object.assign(new Error(
        PLANS[plan].name + ' checks must be a whole number between 1 and 1,000,000.'),
        { status: 400 });
    }
    out[plan] = { amountCents, checksLimit };
  }
  return out;
}

// Validate one customer's Scale terms: integer cents and integer checks
// inside the Scale bounds. Throws a 400 with a plain message.
function validateScaleInput(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const amountCents = raw.amountCents;
  const checksLimit = raw.checksLimit;
  if (!Number.isInteger(amountCents) ||
      amountCents < MIN_AMOUNT_CENTS || amountCents > SCALE_MAX_AMOUNT_CENTS) {
    throw Object.assign(new Error(
      'Scale price must be between $1 and $100,000 a month.'), { status: 400 });
  }
  if (!Number.isInteger(checksLimit) ||
      checksLimit < MIN_CHECKS_LIMIT || checksLimit > SCALE_MAX_CHECKS_LIMIT) {
    throw Object.assign(new Error(
      'Scale checks must be a whole number between 1 and 10,000,000.'),
      { status: 400 });
  }
  return { amountCents, checksLimit };
}

async function priceHistory(store, plan) {
  try {
    const parsed = JSON.parse(await store.getSetting('stripe_price_history_' + plan) || '[]');
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id) : [];
  } catch { return []; }
}

// Remember a replaced Price ID so webhooks for subscriptions still on it
// keep mapping to this plan. Newest first, capped so settings stay small.
async function rememberPriceId(store, plan, priceId) {
  if (!priceId) return;
  const history = await priceHistory(store, plan);
  if (!history.includes(priceId)) history.unshift(priceId);
  await store.setSetting(
    'stripe_price_history_' + plan, JSON.stringify(history.slice(0, 50)));
}

// Create (or refresh) the Stripe Product for a plan and a new monthly
// Price at the given amount. Returns the new IDs; saving them is the
// caller's job, so a failed multi-plan save leaves settings untouched.
async function createStripePrice(store, plan, cfg) {
  const description = cfg.checksLimit.toLocaleString('en-US') +
    ' claim-photo checks per month';
  let productId = await store.getSetting('stripe_product_' + plan);
  if (productId) {
    try {
      // Keep the product name and checks description honest after an edit.
      await stripeRequest('POST', '/v1/products/' + productId, {
        name: 'Nautilus ' + cfg.name, description, metadata: { plan },
      });
    } catch (err) {
      if (!/No such product/.test(err.message)) throw err;
      productId = null; // cached product is from another account/mode
    }
  }
  if (!productId) {
    const product = await stripeRequest('POST', '/v1/products', {
      name: 'Nautilus ' + cfg.name,
      description,
      metadata: { plan },
    });
    productId = product.id;
  }
  const price = await stripeRequest('POST', '/v1/prices', {
    product: productId,
    unit_amount: cfg.amountCents,
    currency: 'usd',
    recurring: { interval: 'month' },
    metadata: { plan, checks_limit: String(cfg.checksLimit) },
  });
  return { priceId: price.id, productId };
}


// Create a monthly Stripe Price for one customer's Scale terms, on that
// customer's own Product (reused across term changes, so their checkout
// and invoices always describe their current checks). The price metadata
// carries plan, user_id, and checks_limit, which is how webhooks apply
// exactly these terms. Returns the new IDs; saving them is the caller's
// job, so a failed assignment can archive the price and change nothing.
async function createScalePrice(user, terms) {
  const description = terms.checksLimit.toLocaleString('en-US') +
    ' claim-photo checks per month';
  const metadata = { plan: 'scale', user_id: String(user.id) };
  let productId = user.scaleStripeProductId || null;
  if (productId) {
    try {
      await stripeRequest('POST', '/v1/products/' + productId, {
        name: 'Nautilus Scale', description, metadata,
      });
    } catch (err) {
      if (!/No such product/.test(err.message)) throw err;
      productId = null; // cached product is from another account/mode
    }
  }
  if (!productId) {
    const product = await stripeRequest('POST', '/v1/products', {
      name: 'Nautilus Scale',
      description,
      metadata,
    });
    productId = product.id;
  }
  const price = await stripeRequest('POST', '/v1/prices', {
    product: productId,
    unit_amount: terms.amountCents,
    currency: 'usd',
    recurring: { interval: 'month' },
    metadata: { ...metadata, checks_limit: String(terms.checksLimit) },
  });
  return { priceId: price.id, productId };
}

const MIGRATABLE_STATUSES = ['active', 'trialing', 'past_due'];

// Every Stripe subscription, paged. status=all so trialing and past_due
// subscribers are included alongside active ones.
async function listSubscriptions() {
  const subscriptions = [];
  let startingAfter = '';
  for (;;) {
    const query = '?limit=100&status=all' +
      (startingAfter ? '&starting_after=' + encodeURIComponent(startingAfter) : '');
    const page = await stripeRequest('GET', '/v1/subscriptions' + query);
    const data = Array.isArray(page.data) ? page.data : [];
    subscriptions.push(...data);
    if (!page.has_more || !data.length) return subscriptions;
    startingAfter = data[data.length - 1].id;
  }
}

// Move existing subscribers on a plan down to the new price whenever it
// is cheaper than the price they are actually on (which may be an older,
// higher historical price, not just the previous live price). Nobody is
// ever moved up to a dearer price. proration_behavior=none means the
// lower price applies from the next renewal, with no mid-cycle credit
// or charge. Returns how many subscriptions were moved.
async function migrateSubscriptionsToLowerPrice(store, plan, newPriceId, newAmountCents) {
  const knownIds = new Set([
    envPriceId(plan),
    await store.getSetting('stripe_price_' + plan),
    ...(await priceHistory(store, plan)),
  ].filter(Boolean));
  let migrated = 0;
  for (const sub of await listSubscriptions()) {
    if (!MIGRATABLE_STATUSES.includes(sub.status)) continue;
    const items = (sub.items && Array.isArray(sub.items.data)) ? sub.items.data : [];
    for (const item of items) {
      const price = item.price || {};
      const isPlan = knownIds.has(price.id) ||
        (price.metadata && price.metadata.plan === plan);
      if (!isPlan || price.id === newPriceId) continue;
      let currentAmount = price.unit_amount;
      if (!Number.isInteger(currentAmount)) {
        const fetched = await stripeRequest('GET', '/v1/prices/' + price.id);
        currentAmount = fetched.unit_amount;
      }
      if (!Number.isInteger(currentAmount) || newAmountCents >= currentAmount) continue;
      await stripeRequest('POST', '/v1/subscriptions/' + sub.id, {
        items: [{ id: item.id, price: newPriceId }],
        proration_behavior: 'none',
      });
      migrated++;
    }
  }
  return migrated;
}

// Does this plan need a Stripe Price created before it can be sold?
// True when no Price ID is cached, the cached ID no longer exists in
// Stripe (e.g. left over from test mode), or the cached price no longer
// matches the live amount, checks metadata, currency, or monthly
// interval. An env Price ID counts as provided, never as missing.
async function stripePriceNeedsCreation(store, plan, cfg) {
  if (envPriceId(plan)) return false;
  const cached = await store.getSetting('stripe_price_' + plan);
  if (!cached) return true;
  let price;
  try {
    price = await stripeRequest('GET', '/v1/prices/' + cached);
  } catch (err) {
    if (/No such price/.test(err.message)) return true;
    throw err;
  }
  const meta = price.metadata || {};
  return !(price.active !== false &&
    price.unit_amount === cfg.amountCents &&
    price.currency === 'usd' &&
    price.recurring && price.recurring.interval === 'month' &&
    (!meta.plan || meta.plan === plan) &&
    (!meta.checks_limit || Number(meta.checks_limit) === cfg.checksLimit));
}

// Save admin pricing. For each changed plan, when billing is configured, a
// new Stripe monthly Price is created first; if Stripe refuses, nothing is
// saved and any price created for the other plan is archived again. A save
// with no pricing changes still creates a Stripe Price for any unchanged
// plan that is missing one (or whose cached price is stale), so Admin >
// Pricing can provision both plans before the first checkout instead of
// reporting "No changes to save." When billing is not configured the
// settings still save and the cached Price ID is cleared, so the first
// checkout creates a price at the new amount.
// Existing subscribers never get a worse deal (Cameron's rule): their
// price only ever moves down to the new price when that is cheaper than
// what they pay now, and their checks limit only ever moves up to the
// new limit. A price rise or a checks cut therefore only applies to new
// subscribers and plan changes. Benefits are applied before the settings
// save, so if a later step fails, retrying the same save finishes the
// job instead of looking like a no-op.
async function updatePricing(store, input) {
  const next = validatePricingInput(input);
  const current = await getPricing(store);
  const changed = PAID_PLANS.filter((plan) =>
    next[plan].amountCents !== current[plan].amountCents ||
    next[plan].checksLimit !== current[plan].checksLimit);
  for (const plan of changed) {
    if (envPriceId(plan)) {
      throw Object.assign(new Error(
        'STRIPE_PRICE_' + plan.toUpperCase() + ' is set in the environment and ' +
        'overrides admin pricing for ' + PLANS[plan].name +
        '. Remove it in Render, then save again.'), { status: 409 });
    }
  }
  // Unchanged plans with no usable Stripe Price get one created by this
  // save too. Env-overridden plans are provided for; without billing
  // there is nothing to create with, so they stay missing until checkout.
  const createdMissingStripePrices = [];
  if (billingConfigured()) {
    for (const plan of PAID_PLANS) {
      if (changed.includes(plan)) continue;
      if (await stripePriceNeedsCreation(store, plan, next[plan])) {
        createdMissingStripePrices.push(plan);
      }
    }
  }
  const creating = PAID_PLANS.filter((plan) =>
    changed.includes(plan) || createdMissingStripePrices.includes(plan));
  const created = {};
  if (billingConfigured()) {
    try {
      for (const plan of creating) {
        created[plan] = await createStripePrice(store, plan, {
          name: PLANS[plan].name, ...next[plan],
        });
      }
    } catch (err) {
      // Roll back the Stripe side as far as possible: archive any price
      // already created so it cannot be sold by accident.
      for (const made of Object.values(created)) {
        await stripeRequest('POST', '/v1/prices/' + made.priceId, { active: false })
          .catch(() => {});
      }
      throw err;
    }
  }
  // Apply the never-worsen benefits first: move existing subscribers
  // down to a cheaper new price, and raise anyone below the new checks
  // limit up to it. Both are idempotent, so a retry after a failure
  // below simply completes the save.
  const migratedSubscriptions = {};
  const updatedUsers = {};
  for (const plan of creating) {
    migratedSubscriptions[plan] = 0;
    if (created[plan]) {
      migratedSubscriptions[plan] = await migrateSubscriptionsToLowerPrice(
        store, plan, created[plan].priceId, next[plan].amountCents);
    }
    updatedUsers[plan] = typeof store.raisePlanChecksLimit === 'function'
      ? await store.raisePlanChecksLimit(plan, next[plan].checksLimit)
      : 0;
  }
  for (const plan of creating) {
    const keys = pricingKeys(plan);
    await store.setSetting(keys.amountCents, String(next[plan].amountCents));
    await store.setSetting(keys.checksLimit, String(next[plan].checksLimit));
    const oldPriceId = await store.getSetting('stripe_price_' + plan);
    if (created[plan]) {
      await rememberPriceId(store, plan, oldPriceId);
      await store.setSetting('stripe_product_' + plan, created[plan].productId);
      await store.setSetting('stripe_price_' + plan, created[plan].priceId);
    } else if (!billingConfigured()) {
      await rememberPriceId(store, plan, oldPriceId);
      await store.setSetting('stripe_price_' + plan, '');
    }
  }
  return {
    pricing: await getPricing(store),
    changed,
    createdMissingStripePrices,
    billingConfigured: billingConfigured(),
    stripePriceIds: Object.fromEntries(
      PAID_PLANS.map((plan) => [plan, created[plan] ? created[plan].priceId : null])),
    updatedUsers,
    migratedSubscriptions,
  };
}

// Resolve the Stripe Price ID for a paid plan: env override first, then the
// cached ID if it still matches the live pricing, otherwise create a new
// Product + monthly Price at the current amount and cache both.
async function ensurePriceId(store, plan) {
  if (!PAID_PLANS.includes(plan)) {
    throw Object.assign(new Error('Unknown plan.'), { status: 400 });
  }
  const cfg = (await getPricing(store))[plan];
  const envId = envPriceId(plan);
  if (envId) return envId;
  const cached = await store.getSetting('stripe_price_' + plan);
  if (cached) {
    if (!(await stripePriceNeedsCreation(store, plan, cfg))) return cached;
    // Missing in Stripe or stale (pricing edited outside the admin save,
    // or an old sandbox price): fall through and mint a correct one.
    await rememberPriceId(store, plan, cached);
  }
  const made = await createStripePrice(store, plan, cfg);
  await store.setSetting('stripe_product_' + plan, made.productId);
  await store.setSetting('stripe_price_' + plan, made.priceId);
  return made.priceId;
}

// Which plan a subscription's price corresponds to: env override, the
// current cached ID, or any replaced ID still on live subscriptions.
async function planForPriceId(store, priceId) {
  if (!priceId) return null;
  for (const plan of PAID_PLANS) {
    if (envPriceId(plan) === priceId) return plan;
    if ((await store.getSetting('stripe_price_' + plan)) === priceId) return plan;
    if ((await priceHistory(store, plan)).includes(priceId)) return plan;
  }
  return null;
}


// ---------- billing overview (Settings > Billing) ----------
// Read-only Stripe facts for the billing page: next charge, payment
// method brand/last4, and past invoices. Only fields the page shows
// are mapped out; card numbers never exist here beyond last4, and
// invoice links only pass through when they are https Stripe URLs.
const isoFromUnix = (seconds) => Number.isFinite(Number(seconds)) && Number(seconds) > 0
  ? new Date(Number(seconds) * 1000).toISOString() : null;

function stripeHttpsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' &&
      (url.hostname === 'stripe.com' || url.hostname.endsWith('.stripe.com'))
      ? url.toString() : null;
  } catch { return null; }
}

function mapPaymentMethod(pm) {
  const card = pm && typeof pm === 'object' ? pm.card : null;
  if (!card || !card.last4) return null;
  return {
    brand: String(card.brand || 'card'),
    last4: String(card.last4),
    expMonth: card.exp_month || null,
    expYear: card.exp_year || null,
  };
}

function mapInvoice(invoice) {
  if (!invoice || typeof invoice !== 'object') return null;
  return {
    id: String(invoice.id || ''),
    number: invoice.number ? String(invoice.number) : null,
    createdAt: isoFromUnix(invoice.created),
    amountPaidCents: Number.isInteger(invoice.amount_paid)
      ? invoice.amount_paid : null,
    amountDueCents: Number.isInteger(invoice.amount_due)
      ? invoice.amount_due : null,
    totalCents: Number.isInteger(invoice.total) ? invoice.total : null,
    currency: String(invoice.currency || 'usd').toLowerCase(),
    status: String(invoice.status || ''),
    hostedInvoiceUrl: stripeHttpsUrl(invoice.hosted_invoice_url),
    invoicePdfUrl: stripeHttpsUrl(invoice.invoice_pdf),
  };
}

// Next charge from a subscription object. Newer Stripe API versions
// carry current_period_end on the subscription item, older ones on
// the subscription itself; read both. A subscription set to cancel
// at period end has no next charge, only an end date.
function mapSubscriptionBilling(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const items = (sub.items && Array.isArray(sub.items.data))
    ? sub.items.data : [];
  const periodEnd = sub.current_period_end ||
    (items[0] && items[0].current_period_end) || null;
  let amountCents = 0;
  let currency = String(sub.currency || 'usd').toLowerCase();
  for (const item of items) {
    const price = item.price || {};
    if (Number.isInteger(price.unit_amount)) {
      amountCents += price.unit_amount * (item.quantity || 1);
    }
    if (price.currency) currency = String(price.currency).toLowerCase();
  }
  const live = ['active', 'trialing', 'past_due'].includes(sub.status);
  return {
    status: String(sub.status || ''),
    currentPeriodEnd: isoFromUnix(periodEnd),
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    amountCents: items.length ? amountCents : null,
    currency,
    nextBilling: live && !sub.cancel_at_period_end && periodEnd
      ? {
          date: isoFromUnix(periodEnd),
          amountCents: items.length ? amountCents : null,
          currency,
        }
      : null,
    paymentMethod: mapPaymentMethod(sub.default_payment_method),
  };
}

// Fetch the Stripe side of the billing page for one account. Throws
// on Stripe failure; the caller turns that into a plain fallback so
// the page (and Manage billing) still works.
async function fetchBillingOverview(account) {
  const customerId = account && account.stripeCustomerId;
  if (!customerId) {
    return { subscription: null, invoices: [], paymentMethod: null };
  }
  const enc = encodeURIComponent;
  const [sub, invoicePage, customer] = await Promise.all([
    account.stripeSubscriptionId
      ? stripeRequest('GET', '/v1/subscriptions/' +
          enc(account.stripeSubscriptionId) +
          '?expand%5B%5D=default_payment_method')
      : Promise.resolve(null),
    stripeRequest('GET', '/v1/invoices?customer=' + enc(customerId) +
      '&limit=12'),
    stripeRequest('GET', '/v1/customers/' + enc(customerId) +
      '?expand%5B%5D=invoice_settings.default_payment_method'),
  ]);
  const subscription = mapSubscriptionBilling(sub);
  let paymentMethod = (subscription && subscription.paymentMethod) ||
    mapPaymentMethod(customer && customer.invoice_settings &&
      customer.invoice_settings.default_payment_method);
  if (!paymentMethod) {
    const methods = await stripeRequest('GET',
      '/v1/payment_methods?customer=' + enc(customerId) +
      '&type=card&limit=1');
    const first = methods && Array.isArray(methods.data)
      ? methods.data[0] : null;
    paymentMethod = mapPaymentMethod(first);
  }
  const invoices = (invoicePage && Array.isArray(invoicePage.data)
    ? invoicePage.data : []).map(mapInvoice).filter(Boolean);
  return { subscription, invoices, paymentMethod };
}

// Keep the Stripe customer's email in step with the login email,
// so invoices and receipts go to the new inbox. Best effort at the
// call site: a Stripe failure never undoes the account change.
async function updateCustomerEmail(customerId, email) {
  if (!customerId || !email || !billingConfigured()) return null;
  return stripeRequest('POST',
    '/v1/customers/' + encodeURIComponent(customerId), { email });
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
  PAID_PLANS,
  billingConfigured,
  stripeRequest,
  getPricing,
  validatePricingInput,
  validateScaleInput,
  updatePricing,
  createStripePrice,
  createScalePrice,
  ensurePriceId,
  planForPriceId,
  verifyWebhookSignature,
  formEncode,
  mapInvoice,
  mapPaymentMethod,
  mapSubscriptionBilling,
  fetchBillingOverview,
  updateCustomerEmail,
};
