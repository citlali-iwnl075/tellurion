#!/usr/bin/env node
// S246 · G5 目标流程真机测试的只读核对脚本。
//
// 做什么
//   --userdata 指到 G5 的沙盒 userData，脚本会把 <userData>/local/tellurion.sqlite（连 -wal）复制一份到
//   临时目录，用本机编好的 tellurion-service.exe 对这个「副本 profile」起一个一次性服务（不开 --dispatch、
//   不传 providers），只 GET 只读路由，把目标树、问题卡、进行中的链、系统行、事件印出来。读完就停掉服务、
//   删掉副本。
//
// 不做什么
//   - 不呼叫任何付费 API：那个一次性服务没有 --dispatch，也没有 providers，不会启动任何伙伴程序。
//   - 不写回沙盒资料：改的只是临时副本（服务启动时会做 recover / 迁移，都落在副本上）。
//   - 不碰真 userData：--userdata 必填，不给就不会自己猜路径。
//
// 用法
//   node service/tests/manual/g5-check.mjs --userdata <userdata copy>
//   node service/tests/manual/g5-check.mjs --userdata <userdata copy> --channel "G5 目标测试"
//   node service/tests/manual/g5-check.mjs --userdata ... --messages 40 --events 60 --json
//
// 选项
//   --userdata <dir>   必填。沙盒 userData（里面应有 local/tellurion.sqlite）
//   --channel <id|名字> 可选。选哪个频道；不给就自动挑「有目标标题」的团队频道
//   --messages <n>     最近多少条消息（默认 30）
//   --events <n>       最近多少条事件（默认 40）
//   --json             只印一份 JSON（给别的脚本吃）
//   --help             看这段说明
//
// 环境变量
//   TELLURION_EXE      可选。指定 tellurion-service.exe（默认 service/target/debug/tellurion-service.exe）
//
// 跑的时候 Electron app 可以开着：SQLite 是 WAL，副本里 db + -wal 一起复制一份就能读；复制和读取
// 都不碰原件。想对照「跑前 / 跑后」可以两边各跑一次。

import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocal } from '../../../protocol/local.mjs';
import { serviceExe } from '../support/exe.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = `用法: node ${HERE}\\g5-check.mjs --userdata <沙盒 userData 目录> [--channel <频道 id 或名字>] [--messages 30] [--events 40] [--json]`;

function fail(msg) {
  console.error(`g5-check: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { userdata: '', channel: '', messages: 30, events: 40, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`选项 ${a} 后面缺值`);
      return argv[++i];
    };
    if (a === '--userdata') opts.userdata = next();
    else if (a === '--channel') opts.channel = next();
    else if (a === '--messages') opts.messages = Number(next());
    else if (a === '--events') opts.events = Number(next());
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else fail(`不认识的选项: ${a}`);
  }
  if (!opts.help) {
    if (!opts.userdata) fail('--userdata 必填（要指沙盒 userData，不要指真的）');
    if (!Number.isFinite(opts.messages) || opts.messages < 0) fail('--messages 要是非负整数');
    if (!Number.isFinite(opts.events) || opts.events < 0) fail('--events 要是非负整数');
  }
  return opts;
}

// 与 GoalPanel 的状态口径一致（app/src/renderer/src/screens/team/goalModel.ts 的 goalStateOfRow）
function stateOf(t) {
  if (t.status === 'completed') return 'done';
  if (t.reviewState === 'waiting' || t.reviewState === 'reviewing') return 'reviewing';
  if (t.status === 'pending' && !t.owner) return 'unclaimed';
  return 'working';
}

const STATE_LABEL = { done: '做完', reviewing: '审查中', working: '在做', unclaimed: '没人认领' };
const STATE_ICON = { done: '✓', reviewing: '◎', working: '◐', unclaimed: '○' };

function oneLine(text, max = 100) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function stamp(ms) {
  if (!ms) return '?';
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function printTree(tasks) {
  const byParent = new Map();
  for (const t of tasks) {
    const key = t.parentId || '';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(t);
  }
  const lines = [];
  const seen = new Set();
  const walk = (parent, depth) => {
    const kids = byParent.get(parent) || [];
    for (const t of kids) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const state = stateOf(t);
      const bits = [`${'  '.repeat(depth)}${STATE_ICON[state]} ${t.title}  [${STATE_LABEL[state]}]`];
      if (t.owner) bits.push(`owner=${t.owner}`);
      if (t.reviewState) bits.push(`review=${t.reviewState}`);
      if (t.reviewer) bits.push(`reviewer=${t.reviewer}`);
      if (t.reviewRound) bits.push(`round=${t.reviewRound}`);
      if (t.needsReview === false) bits.push('needsReview=false');
      if (t.blockedBy && t.blockedBy.length) bits.push(`blockedBy=${t.blockedBy.length}`);
      if (t.autoHold) bits.push('autoHold');
      if (t.failStreak) bits.push(`failStreak=${t.failStreak}`);
      const steps = Array.isArray(t.checklist) ? t.checklist : [];
      if (steps.length) {
        const done = steps.filter((s) => s && s.done).length;
        bits.push(`steps=${done}/${steps.length}`);
      }
      lines.push(bits.join('  '));
      if (t.reviewNote) lines.push(`${'  '.repeat(depth + 1)}└ 审查意见: ${oneLine(t.reviewNote, 120)}`);
      walk(t.id, depth + 1);
    }
  };
  walk('', 0);
  // 父任务不在本页里的（极端情况）也印出来
  for (const t of tasks) {
    if (!seen.has(t.id)) lines.push(`? ${t.title} [${STATE_LABEL[stateOf(t)]}] (parentId=${t.parentId})`);
  }
  return lines;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const userdata = resolve(opts.userdata);
  const dbFile = join(userdata, 'local', 'tellurion.sqlite');
  if (!existsSync(dbFile)) {
    fail(`找不到 ${dbFile}\n  --userdata 要给沙盒 userData 目录（里面应有 local/tellurion.sqlite）。`);
  }
  const size = statSync(dbFile).size;
  const tmp = mkdtempSync(join(tmpdir(), 'g5-check-'));
  let client;
  try {
    copyFileSync(dbFile, join(tmp, 'tellurion.sqlite'));
    const wal = `${dbFile}-wal`;
    if (existsSync(wal)) copyFileSync(wal, join(tmp, 'tellurion.sqlite-wal'));

    console.log('[g5-check] 沙盒 userData:', userdata);
    console.log(`[g5-check] 数据库副本: ${tmp}\\tellurion.sqlite (${size} B${existsSync(wal) ? ' + -wal' : ''})`);
    console.log('[g5-check] 临时服务只开只读路由（无 --dispatch、无 providers）：不会呼叫任何付费 API，也不会写回沙盒。');

    client = await startLocal(serviceExe(), tmp);

    const channelsRes = await client.request('/v1/channels');
    const channels = Array.isArray(channelsRes) ? channelsRes : (channelsRes && channelsRes.items) || [];
    if (!Array.isArray(channels)) throw new Error(`GET /v1/channels 回的形状不对: ${JSON.stringify(channelsRes).slice(0, 200)}`);

    // 给每个频道抓一份 goal（拿得到 goalTitle 的才好选）
    const withGoal = [];
    for (const c of channels) {
      if (!c || typeof c.id !== 'string') continue;
      let goal = null;
      try {
        goal = await client.request(`/v1/channels/${encodeURIComponent(c.id)}/goal`);
      } catch {
        goal = null;
      }
      withGoal.push({ channel: c, goal });
    }

    let picked = null;
    if (opts.channel) {
      picked = withGoal.find((x) => x.channel.id === opts.channel)
        || withGoal.find((x) => String(x.channel.name || '').includes(opts.channel));
      if (!picked) fail(`找不到频道: ${opts.channel}（可用: ${channels.map((c) => `${c.id}=${c.name}`).join(', ')}）`);
    } else {
      picked = withGoal.find((x) => x.goal && x.goal.goalTitle)
        || withGoal.find((x) => x.goal && Array.isArray(x.goal.tasks) && x.goal.tasks.length > 0)
        || withGoal.find((x) => x.channel.kind === 'team')
        || withGoal[0];
    }
    if (!picked) fail('这个沙盒里没有频道');

    const ch = picked.channel;
    const cid = encodeURIComponent(ch.id);

    const goal = picked.goal || (await client.request(`/v1/channels/${cid}/goal`));
    let panel = null;
    try {
      panel = await client.request(`/v1/channels/${cid}/collaboration`);
    } catch (e) {
      panel = { __error: String(e && e.message ? e.message : e) };
    }
    let chains = null;
    try {
      chains = await client.request(`/v1/channels/${cid}/chains/active`);
    } catch (e) {
      chains = { __error: String(e && e.message ? e.message : e) };
    }
    let msgPage = null;
    try {
      // 服务端 messages 的 limit 只收 1..=100
      const msgLimit = Math.min(100, Math.max(1, Math.floor(opts.messages)));
      msgPage = opts.messages > 0 ? await client.request(`/v1/channels/${cid}/messages?limit=${msgLimit}`) : { items: [] };
    } catch (e) {
      msgPage = { __error: String(e && e.message ? e.message : e) };
    }

    // 事件：/v1/events?after=<seq>&limit=64 一页页往后翻，留最后 N 条（服务端一页最多 64 条，BATCH）
    const allEvents = [];
    let after = 0;
    for (let page = 0; page < 200; page++) {
      const evp = await client.request(`/v1/events?after=${after}&limit=64`);
      const items = (evp && evp.items) || [];
      allEvents.push(...items);
      const last = Number(items.length ? items[items.length - 1].seq : 0);
      if (items.length < 64 || last <= after) break;
      after = last;
    }
    const tailEvents = opts.events > 0 ? allEvents.slice(-opts.events) : [];

    const tasks = Array.isArray(goal && goal.tasks) ? goal.tasks : [];
    const counts = { done: 0, total: tasks.length };
    for (const t of tasks) if (t.status === 'completed') counts.done += 1;

    if (opts.json) {
      console.log(JSON.stringify({
        userdata,
        channel: ch,
        goal,
        questions: (panel && panel.questions) || [],
        chains,
        systemLines: ((msgPage && msgPage.items) || []).filter((m) => m.kind === 'system'),
        events: tailEvents,
      }, null, 2));
      return;
    }

    console.log('');
    console.log(`== 频道: ${ch.name}  (id=${ch.id}, kind=${ch.kind}${ch.teamId ? `, teamId=${ch.teamId}` : ''})`);
    console.log(`== 目标标题: ${goal && goal.goalTitle ? goal.goalTitle : '（没设）'}`);
    console.log(`== 自动分配: ${goal && goal.autopilot ? '开着' : '已暂停'}  (autopilot=${goal && goal.autopilot})`);
    console.log(`== 件数: 共 ${counts.total} 件，做完 ${counts.done} 件（goal.progress 文案按 {{total}} 件做完 {{done}} 件 显示）`);

    console.log('');
    console.log('-- 目标树 --');
    if (!tasks.length) console.log('  （没有任务）');
    else for (const line of printTree(tasks)) console.log(`  ${line}`);

    console.log('');
    console.log('-- 「给你的」（panel.questions，state=open）--');
    const qs = (panel && panel.questions) || [];
    if (!qs.length) console.log('  （没有）');
    for (const q of qs) {
      const kind = q.kind || 'question';
      console.log(`  - [${kind}] ${q.partnerId}  ${oneLine(q.body, 110)}  id=${q.id}`);
      if (q.options && q.options.length) console.log(`      选项: ${JSON.stringify(q.options)}`);
      if (q.kind === 'task_change' && q.payload) console.log(`      payload: ${oneLine(JSON.stringify(q.payload), 160)}`);
    }

    console.log('');
    console.log('-- 进行中的链（chains/active）--');
    const chainList = (chains && chains.chains) || [];
    if (chains && chains.__error) console.log(`  （读取失败: ${chains.__error}）`);
    else if (!chainList.length) console.log('  （没有）');
    else for (const c of chainList) console.log(`  chain=${c.chainId} rounds=${c.rounds}/${c.maxRounds} startedAt=${stamp(c.startedAt)}`);

    console.log('');
    console.log(`-- 最近系统行（messages 里 kind=system，最多 ${opts.messages} 条）--`);
    const sys = ((msgPage && msgPage.items) || []).filter((m) => m.kind === 'system');
    if (msgPage && msgPage.__error) console.log(`  （读取失败: ${msgPage.__error}）`);
    else if (!sys.length) console.log('  （没有）');
    else for (const m of sys.slice().reverse()) console.log(`  [${stamp(m.createdAt)}] ${oneLine(m.text, 160)}`);

    console.log('');
    console.log(`-- 最近事件（/v1/events，最后 ${tailEvents.length} / 共 ${allEvents.length} 条）--`);
    if (!tailEvents.length) console.log('  （没有）');
    for (const e of tailEvents) {
      let extra = '';
      if (e.message && e.message.kind === 'system') extra = ` text=${oneLine(e.message.text, 80)}`;
      else if (e.kind && /task|goal/i.test(String(e.kind))) extra = ` entityId=${e.entityId ?? ''}`;
      console.log(`  seq=${e.seq} ${stamp(e.createdAt)} kind=${e.kind} channel=${e.channelId ?? '-'}${extra}`);
    }
    console.log('');
  } finally {
    try {
      await client?.stop();
    } catch {
      // ignore
    }
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((e) => {
  console.error(`g5-check 失败: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
