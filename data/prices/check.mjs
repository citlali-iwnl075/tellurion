#!/usr/bin/env node
// tellurion/data/prices/check.mjs
// 检查 data/prices/*.json 种子价格资料的格式。
// 用法：node check.mjs        （在 data/prices 资料夹或任何位置跑都可以，只读本档所在资料夹）
// 只用 Node 内建模块，不装任何套件。
//
// 检查规则：
//  1. 六家公司档必须齐全：anthropic / openai / google / deepseek / minimax / seedance（不能多也不能少）。
//  2. 每个档是 JSON 物件：{ provider, checked_at, notes?, items[] }，provider 要与档名一致。
//  3. 每笔 record 必备：provider / kind / currency / source / checked_at / status；
//     kind 只能是 subscription 或 api；currency 只能是 TWD、CNY、USD、JPY；status 只能是 ok 或 pending。
//  4. subscription 必备：plan、monthly、channel（web / app_store / google_play）；period 若有只能是 monthly / annual。
//  5. api 必备：model、unit（必须是 per_1m_tokens）、prices（非空阵列）；
//     aliases 若有必须是字串阵列（每个元素都是非空字串），用来放界面上的短名；
//     每笔 price 的 window 只能是 all / offpeak / peak；
//     一般价目三栏 input_cache_hit / input_cache_miss / output 都要有；
//     Seedance 用 input_no_video / input_with_video 两栏（不能和其他三栏混用）。
//  6. status = ok 的所有数字栏位不能是 null，且必须是有限数字（订阅 monthly > 0；单价 >= 0 且不得全为 0）。
//  7. status = pending 的所有数字栏位必须是 null（待核不猜数字）。
//  8. status = ok 时 source 必须是字串网址；pending 时 source 可 null 或字串。
//  9. DeepSeek：status = ok 的每笔必须有 peak_hours { tz: "Asia/Shanghai", ranges: ["HH:MM-HH:MM", ...] }，
//     weekdays_only 若有必须是布林；prices 必须恰好有 offpeak 与 peak 两个 window（不能有 all）。
//     其他公司 status = ok 的 window 只能是 all（没有峰谷价就不该出现 peak / offpeak）。
// 10. 同一个档内，订阅 (plan, currency, channel, period) 不可重复；API (model, currency, resolution) 不可重复。
//
// 有错时列出所有错误并以 exit code 1 结束；全部通过印 PASS、回传 0。

import { readdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const EXPECTED = ['anthropic.json', 'openai.json', 'google.json', 'deepseek.json', 'minimax.json', 'seedance.json'];
const CURRENCIES = new Set(['TWD', 'CNY', 'USD', 'JPY']);
const CHANNELS = new Set(['web', 'app_store', 'google_play']);
const KINDS = new Set(['subscription', 'api']);
const STATUSES = new Set(['ok', 'pending']);
const WINDOWS = new Set(['all', 'offpeak', 'peak']);
const PERIODS = new Set(['monthly', 'annual']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RANGE_RE = /^\d{2}:\d{2}-\d{2}:\d{2}$/;
const STD_PRICE_KEYS = ['input_cache_hit', 'input_cache_miss', 'output'];
const SEEDANCE_PRICE_KEYS = ['input_no_video', 'input_with_video'];

const errors = [];
const statsByFile = {};
let totalOk = 0;
let totalPending = 0;
let totalItems = 0;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function fail(file, idx, msg) {
  const where = idx === null ? file : `${file} items[${idx}]`;
  errors.push(`${where}: ${msg}`);
}

// ---- 档名检查 ----
let entries;
try {
  entries = readdirSync(DIR).filter((f) => f.toLowerCase().endsWith('.json'));
} catch (e) {
  console.error(`读不到资料夹 ${DIR}: ${e.message}`);
  process.exit(1);
}
for (const f of EXPECTED) {
  if (!entries.includes(f)) errors.push(`缺少档案：${f}`);
}
for (const f of entries) {
  if (!EXPECTED.includes(f)) errors.push(`多出来的 json 档：${f}（不在预期清单内）`);
}

// ---- 逐档检查 ----
for (const file of EXPECTED) {
  if (!entries.includes(file)) continue;
  const stem = file.replace(/\.json$/i, '');
  let data;
  try {
    data = JSON.parse(readFileSync(`${DIR}/${file}`, 'utf8'));
  } catch (e) {
    errors.push(`${file}: JSON 解析失败（${e.message}）`);
    continue;
  }
  const st = { ok: 0, pending: 0, total: 0, subscriptions: 0, api: 0 };
  statsByFile[file] = st;

  if (!isObj(data)) {
    errors.push(`${file}: 最外层必须是物件 { provider, checked_at, notes, items }`);
    continue;
  }
  if (data.provider !== stem) errors.push(`${file}: provider 应为 "${stem}"，实际是 ${JSON.stringify(data.provider)}`);
  if (typeof data.checked_at !== 'string' || !DATE_RE.test(data.checked_at)) {
    errors.push(`${file}: checked_at 必须是 YYYY-MM-DD 字串`);
  }
  if (has(data, 'notes')) {
    if (!Array.isArray(data.notes) || data.notes.some((n) => typeof n !== 'string')) {
      errors.push(`${file}: notes 必须是字串阵列`);
    }
  }
  if (!Array.isArray(data.items) || data.items.length === 0) {
    errors.push(`${file}: items 必须是非空阵列`);
    continue;
  }

  const seenSub = new Set();
  const seenApi = new Set();

  data.items.forEach((it, idx) => {
    if (!isObj(it)) {
      fail(file, idx, '每笔必须是物件');
      return;
    }
    // ---- 通用栏位 ----
    if (it.provider !== stem) fail(file, idx, `provider 应为 "${stem}"，实际是 ${JSON.stringify(it.provider)}`);
    if (!KINDS.has(it.kind)) fail(file, idx, `kind 只能是 subscription / api，实际是 ${JSON.stringify(it.kind)}`);
    if (!CURRENCIES.has(it.currency)) {
      fail(file, idx, `currency 只能是 TWD / CNY / USD / JPY，实际是 ${JSON.stringify(it.currency)}`);
    }
    if (typeof it.checked_at !== 'string' || !DATE_RE.test(it.checked_at)) {
      fail(file, idx, 'checked_at 必须是 YYYY-MM-DD 字串');
    } else if (it.checked_at !== data.checked_at) {
      fail(file, idx, `checked_at (${it.checked_at}) 与档头 (${data.checked_at}) 不一致`);
    }
    if (!STATUSES.has(it.status)) {
      fail(file, idx, `status 只能是 ok / pending，实际是 ${JSON.stringify(it.status)}`);
      return;
    }
    const isOk = it.status === 'ok';
    if (isOk) {
      if (!nonEmpty(it.source)) fail(file, idx, 'status=ok 时 source 必须是非空字串（来源网址）');
    } else {
      if (!(it.source === null || nonEmpty(it.source))) fail(file, idx, 'source 必须是 null 或非空字串');
    }
    if (has(it, 'note') && typeof it.note !== 'string') fail(file, idx, 'note 必须是字串');

    if (it.kind === 'subscription') {
      st.subscriptions++;
      if (!nonEmpty(it.plan)) fail(file, idx, 'subscription 必须有非空字串 plan');
      if (!CHANNELS.has(it.channel)) {
        fail(file, idx, `channel 只能是 web / app_store / google_play，实际是 ${JSON.stringify(it.channel)}`);
      }
      if (has(it, 'period') && !PERIODS.has(it.period)) {
        fail(file, idx, `period 只能是 monthly / annual，实际是 ${JSON.stringify(it.period)}`);
      }
      if (!has(it, 'monthly')) {
        fail(file, idx, 'subscription 必须有 monthly 栏位');
      } else if (isOk) {
        if (it.monthly === null) fail(file, idx, 'status=ok 但 monthly 是 null');
        else if (!isNum(it.monthly) || it.monthly <= 0) fail(file, idx, `status=ok 的 monthly 必须是大于 0 的数字，实际是 ${JSON.stringify(it.monthly)}`);
      } else {
        if (it.monthly !== null) fail(file, idx, `status=pending 的 monthly 必须是 null，实际是 ${JSON.stringify(it.monthly)}`);
      }
      const dupKey = [it.plan, it.currency, it.channel, it.period ?? ''].join('|');
      if (seenSub.has(dupKey)) fail(file, idx, `订阅重复：${dupKey}`);
      seenSub.add(dupKey);
    } else if (it.kind === 'api') {
      st.api++;
      if (!nonEmpty(it.model)) fail(file, idx, 'api 必须有非空字串 model');
      if (has(it, 'aliases')) {
        if (!Array.isArray(it.aliases) || it.aliases.some((a) => !nonEmpty(a))) {
          fail(file, idx, 'aliases 若有必须是字串阵列，且每个元素都是非空字串');
        }
      }
      if (it.unit !== 'per_1m_tokens') fail(file, idx, `unit 必须是 "per_1m_tokens"，实际是 ${JSON.stringify(it.unit)}`);
      if (!Array.isArray(it.prices) || it.prices.length === 0) {
        fail(file, idx, 'api 必须有非空 prices 阵列');
      } else {
        const windowsSeen = [];
        it.prices.forEach((p, pi) => {
          const pwhere = `${idx}.prices[${pi}]`;
          if (!isObj(p)) {
            fail(file, pwhere, 'price 必须是物件');
            return;
          }
          if (!WINDOWS.has(p.window)) fail(file, pwhere, `window 只能是 all / offpeak / peak，实际是 ${JSON.stringify(p.window)}`);
          windowsSeen.push(p.window);
          const hasStd = STD_PRICE_KEYS.some((k) => has(p, k));
          const hasSd = SEEDANCE_PRICE_KEYS.some((k) => has(p, k));
          if (hasStd && hasSd) {
            fail(file, pwhere, 'input_cache_hit/miss/output 三栏与 input_no_video/input_with_video 两栏不可混用');
            return;
          }
          let keys;
          if (hasSd) {
            if (it.provider !== 'seedance') fail(file, pwhere, '只有 seedance 能用 input_no_video / input_with_video 两栏');
            keys = SEEDANCE_PRICE_KEYS;
            for (const k of keys) if (!has(p, k)) fail(file, pwhere, `Seedance 价目缺栏位 ${k}`);
          } else if (hasStd) {
            keys = STD_PRICE_KEYS;
            for (const k of keys) if (!has(p, k)) fail(file, pwhere, `价目缺栏位 ${k}`);
          } else {
            fail(file, pwhere, '价目没有数字栏位（要有 input_cache_hit/input_cache_miss/output，或 Seedance 的 input_no_video/input_with_video）');
            return;
          }
          const present = keys.filter((k) => has(p, k));
          if (isOk) {
            for (const k of present) {
              const v = p[k];
              if (v === null) fail(file, pwhere, `status=ok 但 ${k} 是 null`);
              else if (!isNum(v)) fail(file, pwhere, `${k} 必须是数字，实际是 ${JSON.stringify(v)}`);
              else if (v < 0) fail(file, pwhere, `${k} 不能是负数：${v}`);
              else if (v === 0) fail(file, pwhere, `${k} 不能是 0（这个价目要照实填数字）`);
            }
            if (present.length > 0 && present.every((k) => p[k] === 0)) fail(file, pwhere, '所有单价都是 0，不合理');
          } else {
            for (const k of present) {
              if (p[k] !== null) fail(file, pwhere, `status=pending 但 ${k} 是 ${JSON.stringify(p[k])}（待核数字要留 null）`);
            }
          }
        });

        // 峰谷规则
        if (it.provider === 'deepseek' && isOk) {
          const ph = it.peak_hours;
          if (!isObj(ph)) {
            fail(file, idx, 'deepseek status=ok 必须有 peak_hours 物件');
          } else {
            if (ph.tz !== 'Asia/Shanghai') fail(file, idx, 'peak_hours.tz 必须是 "Asia/Shanghai"');
            if (!Array.isArray(ph.ranges) || ph.ranges.length === 0 || ph.ranges.some((r) => typeof r !== 'string' || !TIME_RANGE_RE.test(r))) {
              fail(file, idx, 'peak_hours.ranges 必须是 ["HH:MM-HH:MM", ...] 非空阵列');
            }
          }
          if (has(it, 'weekdays_only') && typeof it.weekdays_only !== 'boolean') {
            fail(file, idx, 'weekdays_only 必须是布林');
          }
          const sorted = [...windowsSeen].sort().join(',');
          if (sorted !== 'offpeak,peak') {
            fail(file, idx, `deepseek status=ok 的 prices 必须恰好有 offpeak 与 peak 两个 window，实际是 [${windowsSeen.join(', ')}]`);
          }
        } else if (isOk) {
          for (const w of windowsSeen) {
            if (w !== 'all') fail(file, idx, `没有峰谷时段的 provider，status=ok 的 window 只能是 all，实际有 ${w}`);
          }
        }
      }
      if (has(it, 'peak_hours') && it.provider !== 'deepseek') {
        fail(file, idx, '只有 deepseek 可以有 peak_hours');
      }
      const dupKey = [it.model, it.currency, it.resolution ?? ''].join('|');
      if (seenApi.has(dupKey)) fail(file, idx, `API 重复：${dupKey}`);
      seenApi.add(dupKey);
    }
    st.total++;
    totalItems++;
    if (isOk) { st.ok++; totalOk++; } else { st.pending++; totalPending++; }
  });
}

// ---- 汇总 ----
console.log('== data/prices 种子资料检查 ==');
const pad = (s, n) => String(s).padEnd(n, ' ');
for (const file of EXPECTED) {
  const st = statsByFile[file];
  if (!st) {
    console.log(`  ${pad(file, 16)}  (读不到)`);
    continue;
  }
  console.log(`  ${pad(file, 16)} 共 ${pad(st.total, 3)} 笔  ok ${pad(st.ok, 1)}  pending ${pad(st.pending, 2)}  (订阅 ${st.subscriptions}、API ${st.api})`);
}
console.log('  ----');
console.log(`  合计 ${totalItems} 笔：ok ${totalOk}、pending ${totalPending}`);

if (errors.length > 0) {
  console.log(`\nFAIL：共 ${errors.length} 个错误`);
  for (const e of errors) console.log('  - ' + e);
  process.exitCode = 1;
} else {
  console.log('\nPASS：格式、币种（只允许 TWD/CNY/USD/JPY）、ok 数字非 null、pending 数字为 null、峰谷规则 全部通过。');
  process.exitCode = 0;
}
