// Nautilus reliability layer, loaded before page scripts.
//
// Deploys and brief network drops used to surface as "Load failed".
// Safe reads (GET/HEAD to our own /api/) now retry with backoff
// behind a calm Reconnecting banner and recover on their own.
// Writes are never auto-retried: a check, payment, or send that
// lost its response may already have landed, so the caller gets a
// plain message and the person decides. Auth answers (401/403,
// including two-factor gating) return immediately, untouched.
(function (global) {
  'use strict';

  var RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 6000];
  var RETRY_STATUSES = { 502: true, 503: true, 504: true };
  var WRITE_LOST_MESSAGE =
    'Connection lost. Check before trying again so nothing is sent twice.';

  function requestMethod(input, init) {
    if (init && init.method) return String(init.method).toUpperCase();
    if (input && typeof input === 'object' && input.method) {
      return String(input.method).toUpperCase();
    }
    return 'GET';
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function isOwnApi(url, origin) {
    if (!url) return false;
    if (url.charAt(0) === '/') return url.indexOf('/api/') === 0;
    if (!origin) return false;
    return url.indexOf(origin + '/api/') === 0;
  }

  function isRetryable(input, init, origin) {
    if (!isOwnApi(requestUrl(input), origin)) return false;
    var method = requestMethod(input, init);
    if (method === 'GET' || method === 'HEAD') return true;
    // Explicit opt-in for calls the caller knows are idempotent.
    return !!(init && init.nautilusRetry === true);
  }

  function cleanInit(init) {
    if (!init || !('nautilusRetry' in init)) return init;
    var copy = {};
    for (var key in init) {
      if (key !== 'nautilusRetry') copy[key] = init[key];
    }
    return copy;
  }

  function createBanner(doc) {
    var el = null;
    var showing = 0;
    function ensure() {
      if (el || !doc || !doc.body || !doc.createElement) return el;
      el = doc.createElement('div');
      el.id = 'nautilus-reconnecting';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.textContent = 'Reconnecting...';
      el.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:18px',
        'transform:translateX(-50%) translateY(8px)',
        'z-index:9999', 'padding:10px 18px', 'border-radius:999px',
        'background:#0d2b2e', 'color:#f4f1ea',
        'font:600 14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'box-shadow:0 8px 28px rgba(0,0,0,.28)',
        'opacity:0', 'pointer-events:none',
        'transition:opacity .25s ease,transform .25s ease',
      ].join(';');
      doc.body.appendChild(el);
      return el;
    }
    return {
      show: function () {
        showing += 1;
        var node = ensure();
        if (!node) return;
        node.style.opacity = '1';
        node.style.transform = 'translateX(-50%) translateY(0)';
      },
      hide: function () {
        showing = Math.max(0, showing - 1);
        if (showing > 0 || !el) return;
        el.style.opacity = '0';
        el.style.transform = 'translateX(-50%) translateY(8px)';
      },
      visible: function () { return showing > 0; },
    };
  }

  function createReliableFetch(options) {
    var baseFetch = options.fetch;
    var banner = options.banner || { show: function () {}, hide: function () {} };
    var sleep = options.sleep || function (ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    };
    var delays = options.delays || RETRY_DELAYS_MS;
    var origin = options.origin || '';
    var ResponseCtor = options.Response ||
      (typeof Response !== 'undefined' ? Response : null);
    function writeLost() {
      if (ResponseCtor) {
        return new ResponseCtor(
          JSON.stringify({ error: WRITE_LOST_MESSAGE }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
      }
      throw new Error(WRITE_LOST_MESSAGE);
    }

    return async function reliableFetch(input, init) {
      var retryable = isRetryable(input, init, origin);
      var sendInit = cleanInit(init);
      var attempt = 0;
      var announced = false;
      for (;;) {
        try {
          var response = await baseFetch(input, sendInit);
          if (retryable && RETRY_STATUSES[response.status] &&
              attempt < delays.length) {
            if (!announced) { banner.show(); announced = true; }
            await sleep(delays[attempt]);
            attempt += 1;
            continue;
          }
          if (announced) banner.hide();
          if (!retryable && RETRY_STATUSES[response.status] &&
              isOwnApi(requestUrl(input), origin)) {
            // A write that met a restarting server: say so plainly
            // instead of letting the page render a raw failure.
            return writeLost();
          }
          return response;
        } catch (err) {
          var aborted = err && (err.name === 'AbortError' ||
            (init && init.signal && init.signal.aborted));
          if (aborted) {
            if (announced) banner.hide();
            throw err;
          }
          if (retryable && attempt < delays.length) {
            if (!announced) { banner.show(); announced = true; }
            await sleep(delays[attempt]);
            attempt += 1;
            continue;
          }
          if (announced) banner.hide();
          if (!retryable && isOwnApi(requestUrl(input), origin) &&
              requestMethod(input, init) !== 'GET' &&
              requestMethod(input, init) !== 'HEAD') {
            return writeLost();
          }
          throw err;
        }
      }
    };
  }

  var api = {
    RETRY_DELAYS_MS: RETRY_DELAYS_MS,
    WRITE_LOST_MESSAGE: WRITE_LOST_MESSAGE,
    isRetryable: isRetryable,
    createBanner: createBanner,
    createReliableFetch: createReliableFetch,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (global && global.window === global && typeof global.fetch === 'function') {
    var banner = createBanner(global.document);
    global.fetch = createReliableFetch({
      fetch: global.fetch.bind(global),
      banner: banner,
      origin: global.location ? global.location.origin : '',
    });
    global.NautilusReliability = api;
  }
})(typeof window !== 'undefined' ? window : null);
