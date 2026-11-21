// Login page. Kept separate from app.js: the CSP allows no inline script,
// and this page must load before the user has a session.

try { document.documentElement.dataset.theme = localStorage.getItem('sd-theme') || 'dark'; } catch {}

// Already logged in? Happens when you follow a link from another site: the
// session cookie is SameSite=Strict, so that first request arrived without it
// and the server sent you here. This request comes from our own page, so the
// browser includes the cookie.
fetch('/api/session')
  .then((r) => r.json())
  .then((s) => { if (!s.auth || s.loggedIn) location.replace('/'); })
  .catch(() => {});

const form = document.getElementById('loginForm');
const input = document.getElementById('password');
const btn = document.getElementById('loginBtn');
const err = document.getElementById('err');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  btn.disabled = true;
  err.textContent = '';
  try {
    const r = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: input.value }),
    });
    if (r.ok) { location.replace('/'); return; }
    const d = await r.json().catch(() => ({}));
    err.textContent = d.error || 'Login failed';
    input.select();
  } catch {
    err.textContent = 'Could not reach Servedash';
  } finally {
    btn.disabled = false;
  }
});
