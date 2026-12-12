// ========================================================================
// Google Analytics ids for the order server
// ========================================================================
// The order server tells Google Analytics about each paid order (see
// TRACKING-PLAN.md and order-pipeline/Code.gs). To credit the sale to the
// visit it came from, the server needs two ids that only this browser has:
//   client id   which browser (from the _ga cookie)
//   session id  which visit   (from the _ga_<stream> cookie)
//
// Rules:
//   - No _ga cookie (Google Analytics is not running here), or the visitor
//     chose "Only necessary" → send nothing. The sale is still counted by
//     the server, linked to no visit.
//   - Reading the ids must never slow down or break checkout: every read is
//     instant and nothing here can throw.
//
// Tests: node src/lib/ga-ids.test.mjs
// ========================================================================

const CLIENT_ID = /^\d{1,20}\.\d{1,20}$/;
const SESSION_ID = /^\d{1,20}$/;

function cookieValue(cookieString, name) {
  for (const part of String(cookieString || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

/** `_ga=GA1.1.1234567890.1765432100` → `1234567890.1765432100`; '' when absent. */
export function clientIdFromCookie(cookieString) {
  const m = /^GA\d+\.\d+\.(\d{1,20}\.\d{1,20})$/.exec(cookieValue(cookieString, '_ga'));
  return m ? m[1] : '';
}

/**
 * Reads the session id from the stream's cookie (`_ga_V6JJSE8GGH` for G-V6JJSE8GGH).
 * Old format `GS1.1.1765432199.3.1.…` and new format `GS2.1.s1765432199$o3$g1…`
 * both give `1765432199`; '' when absent or not recognised.
 */
export function sessionIdFromCookie(cookieString, measurementId) {
  const value = cookieValue(cookieString, '_ga_' + String(measurementId || '').replace(/^G-/, ''));
  const old = /^GS1\.\d+\.(\d{1,20})(?:\.|$)/.exec(value);
  if (old) return old[1];
  const fresh = /^GS2\.\d+\.(.+)$/.exec(value);
  if (fresh) {
    for (const field of fresh[1].split('$')) {
      const s = /^s(\d{1,20})$/.exec(field);
      if (s) return s[1];
    }
  }
  return '';
}

/**
 * Starts asking Google's tag for the two ids and keeps whatever it answers.
 * `current()` returns `{ clientId?, sessionId? }` at once: the tag's answer
 * when there is one, otherwise the value in the cookie, or `{}` when the ids
 * may not be used. It never waits and never throws.
 */
export function watchGaIds(win, measurementId) {
  const fromTag = { clientId: '', sessionId: '' };
  let asked = false;

  // The ids may be used only when Google Analytics has set its cookie here
  // and the visitor has not chosen "Only necessary". Read fresh every time:
  // both can change after the page loads.
  function cookieIfAllowed() {
    const cookie = String(win.document.cookie || '');
    if (!clientIdFromCookie(cookie)) return '';
    const saved = win.apicareConsent && win.apicareConsent.saved;
    if (saved && saved.analytics === false) return '';
    return cookie;
  }

  function ask() {
    if (asked || typeof win.gtag !== 'function') return;
    asked = true;
    const keep = (key, pattern) => (value) => {
      const text = value == null ? '' : String(value);
      if (pattern.test(text)) fromTag[key] = text;
    };
    try {
      win.gtag('get', measurementId, 'client_id', keep('clientId', CLIENT_ID));
      win.gtag('get', measurementId, 'session_id', keep('sessionId', SESSION_ID));
    } catch {
      // A blocked or broken tag: the cookies are the fallback.
    }
  }

  function current() {
    try {
      const cookie = cookieIfAllowed();
      if (!cookie) return {};
      ask();
      const ids = {};
      const clientId = fromTag.clientId || clientIdFromCookie(cookie);
      const sessionId = fromTag.sessionId || sessionIdFromCookie(cookie, measurementId);
      if (clientId) ids.clientId = clientId;
      if (sessionId) ids.sessionId = sessionId;
      return ids;
    } catch {
      return {};
    }
  }

  try {
    if (cookieIfAllowed()) ask();
  } catch {
    // Nothing to do: current() will try again.
  }
  return { current };
}
