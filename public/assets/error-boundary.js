// Nautilus frontend error boundary, loaded first on every page.
//
// Dec 31, 2026 a rename broke dashboard/admin init and customers
// got a blank main area with no explanation. This catches page
// script errors and unhandled promise rejections and always
// shows a plain fallback with a reload button instead of a
// blank page. If the page already rendered real content, it
// shows a small dismissible notice instead of taking over.
// No error details leave the browser; nothing is sent anywhere.
(function (global) {
  'use strict';

  var shown = false;

  function pageLooksBlank(doc) {
    if (!doc || !doc.body) return true;
    // Dashboard/admin: sections stay display:none until init adds
    // .active. Sidebar text alone is not a working page.
    var sections = doc.querySelectorAll
      ? doc.querySelectorAll('.section') : [];
    if (sections.length) {
      var active = doc.querySelector('.section.active');
      if (!active) return true;
      return !(active.textContent || '').trim();
    }
    var main = doc.querySelector
      ? doc.querySelector('main') : null;
    var text = ((main || doc.body).textContent || '')
      .replace(/\s+/g, ' ').trim();
    return text.length < 20;
  }

  function showFallback(doc, reload) {
    if (shown || !doc || !doc.body || !doc.createElement) return false;
    shown = true;
    var blank = pageLooksBlank(doc);
    var wrap = doc.createElement('div');
    wrap.id = 'nautilus-error-fallback';
    wrap.setAttribute('role', 'alert');
    if (blank) {
      wrap.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:10000',
        'display:flex', 'align-items:center', 'justify-content:center',
        'padding:24px', 'background:#f4f5f3', 'color:#08131a',
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      ].join(';');
      var card = doc.createElement('div');
      card.style.cssText = [
        'max-width:420px', 'background:#fff', 'border:1px solid #dde2de',
        'border-radius:16px', 'padding:28px',
        'box-shadow:0 18px 44px rgba(8,19,26,.09)',
      ].join(';');
      var title = doc.createElement('h1');
      title.textContent = 'Something went wrong';
      title.style.cssText = 'font-size:22px;margin:0 0 8px';
      var body = doc.createElement('p');
      body.textContent = 'This page did not load properly. ' +
        'Reload to try again. If it keeps happening, email ' +
        'support@nautiluscx.com.';
      body.style.cssText = 'font-size:15px;line-height:1.5;margin:0 0 18px';
      card.appendChild(title);
      card.appendChild(body);
      card.appendChild(reloadButton(doc, reload));
      wrap.appendChild(card);
    } else {
      wrap.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:18px',
        'transform:translateX(-50%)', 'z-index:10000',
        'display:flex', 'gap:12px', 'align-items:center',
        'padding:10px 14px', 'border-radius:999px',
        'background:#0d2b2e', 'color:#f4f1ea',
        'font:600 14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'box-shadow:0 8px 28px rgba(0,0,0,.28)',
      ].join(';');
      var msg = doc.createElement('span');
      msg.textContent = 'Something went wrong on this page.';
      wrap.appendChild(msg);
      wrap.appendChild(reloadButton(doc, reload));
      var dismiss = doc.createElement('button');
      dismiss.type = 'button';
      dismiss.textContent = 'Dismiss';
      dismiss.style.cssText = buttonCss(true);
      dismiss.addEventListener('click', function () {
        if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        shown = false;
      });
      wrap.appendChild(dismiss);
    }
    doc.body.appendChild(wrap);
    return true;
  }

  function buttonCss(ghost) {
    return [
      'border:0', 'border-radius:999px', 'padding:9px 16px',
      'font:600 14px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'cursor:pointer',
      ghost ? 'background:transparent;color:#f4f1ea'
        : 'background:#0d2b2e;color:#f4f1ea',
    ].join(';');
  }

  function reloadButton(doc, reload) {
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Reload page';
    btn.style.cssText = buttonCss(false);
    btn.addEventListener('click', function () {
      if (reload) reload();
    });
    return btn;
  }

  function install(win) {
    if (!win || !win.addEventListener) return false;
    var onError = function () {
      // Let the failing script finish unwinding; body may not
      // exist yet if the error happened in <head>.
      var show = function () {
        showFallback(win.document, function () {
          win.location.reload();
        });
      };
      if (win.document && win.document.body) show();
      else win.addEventListener('DOMContentLoaded', show);
    };
    win.addEventListener('error', onError);
    win.addEventListener('unhandledrejection', onError);
    return true;
  }

  var api = {
    pageLooksBlank: pageLooksBlank,
    showFallback: showFallback,
    install: install,
    _reset: function () { shown = false; },
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (global && global.window === global) {
    install(global);
    global.NautilusErrorBoundary = api;
  }
})(typeof window !== 'undefined' ? window : null);
