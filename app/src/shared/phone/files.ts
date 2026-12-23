// File bytes never travel in a progress snapshot. Caps include empty files.
export const PHONE_FILE_BYTES = 4 * 1024 * 1024;
// Preserve the legacy single-exchange limit. Larger transfers are negotiated separately.
export const PHONE_TRANSFER_BYTES = 200 * 1024 * 1024;
export const PHONE_CHUNK = 384_000; // base64 + envelope always fits a 512 KiB response.
export const PHONE_PART_BODY = 524_288;
export const PHONE_FILE_COUNT = 20;
export const PHONE_FILE_TYPES = ['txt','md','csv','json','png','jpg','jpeg','webp','gif','pdf','docx','xlsx','pptx','mp4','mov','m4v','webm'];
export type PhoneFile = { ref: string; name: string; bytes: number };
export type FileAccess = { deviceId: string; generation: number; room: string; allow: boolean; files: true };

export const validFileRef = (ref: unknown): ref is string =>
  typeof ref === 'string' && /^[0-9a-f]{32}$/.test(ref);

export function phoneFileName(name: string) {
  if (typeof name !== 'string' || !name || name !== name.trim() || name.length > 160 ||
      new TextEncoder().encode(name).length > 240 || /^[.~]/.test(name) ||
      /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(name) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*\./i.test(name) ||
      /(?:^|[. _-])(?:credentials?|passwords?|secrets?|tokens?|auth|api[-_]?keys?|id_rsa|id_ed25519|service[-_]?account|private[-_]?key)(?:[. _-]|$)/i.test(name)) return false;
  const dot = name.lastIndexOf('.');
  return dot > 0 && PHONE_FILE_TYPES.includes(name.slice(dot + 1).toLowerCase());
}

export function validPhoneFile(item: PhoneFile) {
  return !!item && Object.keys(item).sort().join(',') === 'bytes,name,ref' &&
    validFileRef(item.ref) && phoneFileName(item.name) && Number.isSafeInteger(item.bytes) && item.bytes >= 0;
}

export type TransferRequest =
  | { direction: 'up'; room: string; name: string; bytes: number; version: string }
  | { direction: 'down'; room: string; ref: string };

export function validTransferId(token: unknown): token is string {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
}

export function validUpload(u: import('../../../../protocol/index').PhoneUpload) {
  return !!u && Object.keys(u).sort().join(',') === 'bytes,expiresAt,name,sha256,token' &&
    validTransferId(u.token) && validTransferId(u.sha256) && phoneFileName(u.name) &&
    Number.isSafeInteger(u.bytes) && u.bytes > 0 && u.bytes <= PHONE_TRANSFER_BYTES &&
    Number.isSafeInteger(u.expiresAt) && u.expiresAt > 0;
}

export function previewText(file: PhoneFile) {
  return file.bytes <= 128 * 1024 && /\.(?:txt|md|json|csv)$/i.test(file.name);
}
