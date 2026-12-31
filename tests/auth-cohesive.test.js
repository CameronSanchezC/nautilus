const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const pub = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");

test("login is magic-link primary, password behind toggle", () => {
  const s = pub("login.html");
  assert.match(s, /<h1>Log in<\/h1>/);
  assert.match(s, /id="magic-btn" type="submit">Email me a sign-in link/);
  assert.match(s, /id="password-toggle"[^>]*>Use password instead/);
  assert.match(s, /id="password-section" style="display:none"/);
  assert.match(s, /id="btn" type="submit" style="display:none">Log in/);
  assert.match(s, /Use a sign-in link instead/);
  assert.match(s, /if \(!passwordMode && !twoFactorStep\) \{ sendMagicLink\(\); return; \}/);
  assert.match(s, /\/api\/auth\/magic-link/);
  assert.match(s, /\/api\/auth\/login"/);
  assert.match(s, /\/api\/auth\/login\/2fa"/);
  assert.match(s, /href="\/forgot-password"/);
  assert.match(s, /href="\/signup"/);
  assert.doesNotMatch(s, /class="divider"/);
});

test("auth pages share dashboard card scale and night mode", () => {
  for (const f of ["login.html","signup.html","forgot-password.html","reset-password.html",
    "verify-email.html","accept-invite.html","magic-login.html","confirm-email.html",
    "two-factor-setup.html"]) {
    const s = pub(f);
    assert.match(s, /Cohesive auth scale/, f);
    assert.match(s, /border-radius:16px;box-shadow:var\(--shadow-sm\);padding:22px/, f);
    assert.match(s, /nautilus-theme/, f);
    assert.match(s, /html\[data-theme="dark"\]\{--bg:#050505/, f);
    assert.match(s, /main\{max-width:440px/, f);
  }
});
