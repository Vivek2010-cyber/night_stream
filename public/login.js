const form = document.getElementById('loginForm');
const input = document.getElementById('password');
const button = document.getElementById('submitBtn');
const error = document.getElementById('error');

function safeNext() {
  const next = new URLSearchParams(location.search).get('next') || '/';
  // Reject protocol-relative URLs and backslashes: browsers treat /\host as //host.
  if (!next.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(next)) return '/';
  try {
    const url = new URL(next, location.origin);
    if (url.origin !== location.origin) return '/';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/';
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.textContent = '';
  button.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: input.value }),
    });
    if (res.ok) {
      location.replace(safeNext());
      return;
    }
    const data = await res.json().catch(() => ({}));
    error.textContent = data.error || 'Sign in failed';
  } catch {
    error.textContent = 'Network error — is the service awake?';
  } finally {
    button.disabled = false;
  }
});
