import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import type { LocalClient } from '../../../../protocol/local.mjs';
import { PHONE_TRANSFER_BYTES, phoneFileName } from '../../shared/phone/files';

const STEP = 1024 * 1024;

/** Only the trusted native picker can choose the destination. Never auto-open or replace an existing file. */
export async function saveAttachmentCopy(
  client: Pick<LocalClient, 'attachmentMeta' | 'attachmentContent'>,
  id: string,
  picker: (name: string) => Promise<string | undefined>,
): Promise<boolean> {
  const meta = await client.attachmentMeta(id);
  if (meta.id !== id || !phoneFileName(meta.name) || !Number.isSafeInteger(meta.bytes) ||
      meta.bytes < 1 || meta.bytes > PHONE_TRANSFER_BYTES) throw Error('INVALID');
  const target = await picker(meta.name);
  if (!target) return false;
  if (!isAbsolute(target) || !phoneFileName(basename(target)) ||
      extname(target).toLowerCase() !== extname(meta.name).toLowerCase()) throw Error('INVALID');
  const temp = join(dirname(target), '.tellurion-' + randomUUID() + '.part');
  const out = await open(temp, 'wx', 0o600);
  try {
    try {
      for (let offset = 0; offset < meta.bytes; offset += STEP) {
        const chunk = await client.attachmentContent(id, offset);
        if (chunk.length !== Math.min(STEP, meta.bytes - offset)) throw Error('UNAVAILABLE');
        await out.writeFile(chunk);
      }
      await out.sync();
    } finally {
      await out.close();
    }
    // A competing file or symlink created after the dialog must survive.
    await link(temp, target);
    return true;
  } finally {
    await unlink(temp).catch(() => {});
  }
}
