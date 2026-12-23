// Shared by the trusted dispatcher, connection tests and encrypted provider store.
export const customId = (id) =>
  typeof id === 'string' && /^custom-[A-Za-z0-9_-]{1,121}$/.test(id);
export const validKey = (value) =>
  typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value);

/** Keep the API prefix (including path case) in the identity. Never resolve an absolute /models URL. */
export function apiEndpoint(input) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > 2048 ||
      /[\s\p{Cc}\\?#]/u.test(input) || !/^https?:\/\/[^/]/i.test(input)) return;
  const authority = input.split('/')[2];
  if (/[@%]/.test(authority) || authority.endsWith(':')) return;
  try {
    const url = new URL(input);
    const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority);
    if (!url.hostname || url.username || url.password || (!local && url.protocol !== 'https:')) return;
    const baseUrl = url.href.replace(/\/+$/, '');
    if (baseUrl.length <= 2048) return { baseUrl, local };
  } catch {
    return;
  }
}
