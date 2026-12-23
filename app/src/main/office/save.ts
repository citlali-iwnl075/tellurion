import { isDeepStrictEqual } from 'node:util';
import { parseAction } from '../../shared/appTools/tool';
import { randomUUID } from 'node:crypto';
import fs, { closeSync, fstatSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { LocalClient } from '../../../../protocol/local.mjs';
import { permissionFor, workspaceAgent } from '../../shared/memberPermission';
import type { NotifyLocale } from '../../shared/notify/settings';
import type { AppHost } from '../appTools/actions';
import type { CliApprovals } from '../cliApprovals';
import { pinnedRoot } from '../teamTools/apiProjectDisk';
import { parseOfficeOutline, writeOffice } from './write';

const label = { en:'Create Office file', 'zh-CN':'新建 Office 文件', 'zh-TW':'新增 Office 檔案', ja:'Office ファイルを作成' };
const units = {
  en:['blocks','sheets','slides'], 'zh-CN':['段','张工作表','页'],
  'zh-TW':['段','張工作表','頁'], ja:['ブロック','シート','スライド'],
};
const exists = { ok:false, code:'FILE_EXISTS' } as const;
const denied = { ok:false, code:'FORBIDDEN' } as const;

export function officeWriter(access: {
  client(): Pick<LocalClient,'request'> | null;
  pinned(root:string): boolean;
  locale(): NotifyLocale;
  ask: CliApprovals['ask'];
}): NonNullable<AppHost['office']> {
  return async (ctx, action, authorized, signal) => {
    const root = ctx.officeRoot;
    const service = access.client();
    if (!ctx.teamChannel || !service || !root || !isAbsolute(root) || signal.aborted || !access.pinned(root)) return denied;
    const pin = pinnedRoot(root);
    const live = () => !signal.aborted && service === access.client() && access.pinned(root) && pinnedRoot(root) === pin;
    async function state() {
      if (!await authorized() || !live()) return null;
      const { items } = await service!.request('/v1/channels');
      const ch = items.find(c => c.id === ctx.channelId);
      const member = ch?.members?.find(m => m.partnerId === ctx.partnerId);
      if (!ch || ch.archived || ch.kind !== 'team' || ch.workspaceDir !== root || !member || !live()) return null;
      const mode = workspaceAgent(ctx.partnerId) ? permissionFor(ch,member,Date.now()) : 'ask';
      return { teamId:ch.teamId, incarnation:ch.incarnation, policy:ch.filePolicy, permission:member.permission, until:member.permissionUntil, mode };
    }
    const {filename,outline:raw} = action;
    if (!parseAction('office_create',{filename,outline:raw})) return {ok:false,code:'INVALID'};
    const outline = parseOfficeOutline(raw);
    if (!outline || Buffer.byteLength(JSON.stringify(outline)) > 512 * 1024) return { ok:false, code:'INVALID' };
    const before = await state();
    if (!before) return denied;
    const bytes = writeOffice(outline);
    if (!bytes.length || bytes.length > 4 * 1024 * 1024) return { ok:false, code:'TOO_LARGE' };
    const path = join(root,filename);
    if (lstatSync(path,{throwIfNoEntry:false})) return exists;
    if (before.mode === 'ask') {
      const locale = access.locale();
      const [format,count,unit] = outline.kind === 'docx' ? ['Word',outline.blocks.length,units[locale][0]!] as const
        : outline.kind === 'xlsx' ? ['Excel',outline.sheets.length,units[locale][1]!] as const
          : ['PowerPoint',outline.slides.length,units[locale][2]!] as const;
      const content = format + ' · ' + count + ' ' + (locale === 'en' && count === 1 ? unit.slice(0,-1) : unit);
      const summary = [label[locale],path,content].join('\n');
      if (Buffer.byteLength(summary) > 4096 || await access.ask({
        runId:ctx.runId, operation:'file_edit', summary, desktopOnly:true, signal,
      }) !== 'allowed') return denied;
    }
    if (!isDeepStrictEqual(await state(),before) || !live()) return denied;

    // Publish only a complete file. Hard-link creation cannot replace a racing
    // destination (including a dangling symlink). Fail closed on unsupported disks.
    const temp = join(root,'.tellurion-' + randomUUID() + '.tmp');
    const fd = openSync(temp,'wx',0o600);
    try {
      let written;
      try {
        writeFileSync(fd,bytes);
        written = fstatSync(fd,{bigint:true});
        fs.fsyncSync(fd);
      } finally { closeSync(fd); }
      if (!live()) return denied;
      const actual = lstatSync(temp,{bigint:true});
      if (!actual.isFile() || actual.nlink !== 1n || actual.ino !== written.ino || actual.dev !== written.dev
        || actual.size !== BigInt(bytes.length)) return denied;
      linkSync(temp,path);
      return {ok:true,data:{filename,bytes:bytes.length}};
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EEXIST' ? exists : {ok:false,code:'UNAVAILABLE'};
    } finally { unlinkSync(temp); }
  };
}
