const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Checks an attach URL in the renderer for a quick answer; the engine enforces it again. */
export function checkAttachUrl(
  input: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const text = input.trim();
  if (text === '') {
    return { ok: false, reason: 'Enter the URL of the running app.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    return { ok: false, reason: 'This is not a URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Use an http or https URL.' };
  }
  const host = parsed.hostname.toLowerCase();
  const loopback =
    LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(host);
  if (!loopback) {
    return {
      ok: false,
      reason: 'Only loopback URLs (localhost, 127.0.0.1, [::1]) unless allowed in Settings.',
    };
  }
  return { ok: true, url: parsed.href };
}
