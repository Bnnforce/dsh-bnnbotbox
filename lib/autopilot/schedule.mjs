/**
 * schedule — 自适应调度核心（2026-12-01 重写）
 *
 * 为什么重写（审计实测的三个致命缺陷）：
 *
 *   ① 永不补跑：setInterval(once, 24h) 不立即执行，而 __mounted 是模块级布尔，
 *      进程每次重建都要重新等满 24h。证据：日报只有 11/27、11/30、12/01 三份，全是人工点的。
 *
 *   ② 无漂移感知：整轮丢失（进程重启、任务中心 shadow 期）毫无痕迹，
 *      宣称的「每日自检」实际是「开机满 24 小时检一次」。
 *
 *   ③ 兜底与引擎互斥判断不可靠：只看 engine.mode === 'live' 就停兜底，
 *      但 live 不等于 会跑你的任务（tasks.json 里没这条 run 键就不跑）导致任务真空。
 *
 * 新模型：水位线（watermark）+ 到期判定
 *
 *   不再依赖「距上次 setInterval 触发多久」，而是每次 tick 问一句：
 *     「按计划，上一次该跑的时刻是否已经跑过了？」
 *
 *   状态落盘 state/schedule.json：
 *     { lastRunAt, lastRunDay, lastResult, consecutiveFail, nextDueAt }
 *
 *   tick 判定（纯函数 shouldRun）：
 *     · 从未跑过 → 立即跑（补上错过的）
 *     · 已过当日计划时刻且当天没跑过 → 跑（含启动时补跑）
 *     · 否则 → 不跑，算出下次到期时间
 *
 *   进程无论何时启动，只要「今天该跑的还没跑」，就会立刻补一次。
 *
 * 与任务中心的分工（不再互斥猜测）
 *
 *   水位线模型让「谁驱动」变得无关紧要：
 *     · 引擎驱动 → registry 里的 fn 调 tick()
 *     · 引擎不在 → 自带定时器调 tick()
 *   两条路径都走同一个 tick()，水位线保证同一天不会跑两次，
 *   不需要 10 秒轮询去猜「引擎会不会跑我」，也就不存在任务真空。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

/** 计划时刻（本地时区 HH:MM）。 */
export const DEFAULT_AT = '05:30';

/**
 * 自带定时器的检查间隔：15 分钟。
 * 为什么不是 24h：水位线模型下，短间隔才有「到点就跑」的能力。
 * 15 分钟意味着计划时刻最多晚 15 分钟执行，足够；每次 tick 只读一个小 JSON。
 */
export const TICK_MS = 15 * 60_000;

// ─────────────────────── 一、时间工具（纯函数） ───────────────────────

/** 本地日期键 YYYY-MM-DD。 */
export function dayKeyOf(nowMs) {
  const d = new Date(Number(nowMs) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 解析 HH:MM。
 * @param {string} at
 * @returns {{h:number, m:number}|null}
 */
export function parseAt(at) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(at || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return { h, m: mi };
}

/**
 * 今天（或明天）的计划时刻时间戳。
 * @param {number} nowMs
 * @param {string} at HH:MM
 * @param {boolean} tomorrow 是否取明天
 * @returns {number}
 */
export function dueAtOf(nowMs, at, tomorrow = false) {
  const p = parseAt(at) || parseAt(DEFAULT_AT);
  const d = new Date(Number(nowMs) || Date.now());
  d.setHours(p.h, p.m, 0, 0);
  if (tomorrow) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ─────────────────────── 二、到期判定（纯函数，可单测） ───────────────────────

/**
 * 该不该现在跑。这是整个调度的核心判定。
 *
 * @param {object} p
 * @param {number} p.nowMs
 * @param {string} p.at 计划时刻 HH:MM
 * @param {object} p.state 水位线状态 { lastRunAt, lastRunDay }
 * @returns {{run:boolean, reason:string, lastRunDay?:string, dueAt?:number}}
 */
export function shouldRun(p) {
  const nowMs = Number(p?.nowMs) || Date.now();
  const at = String(p?.at || DEFAULT_AT);
  const st = p?.state && typeof p.state === 'object' ? p.state : {};
  const today = dayKeyOf(nowMs);
  const lastDay = String(st.lastRunDay || '');
  const due = dueAtOf(nowMs, at);

  // ① 今天已经跑过 → 不再跑
  if (lastDay === today) {
    return { run: false, reason: 'already-today', lastRunDay: lastDay, dueAt: dueAtOf(nowMs, at, true) };
  }

  // ② 从未跑过 → 立即补跑（旧实现最缺的一条）
  if (!lastDay) {
    return { run: true, reason: 'never-ran', dueAt: due };
  }

  // ③ 已过今天的计划时刻 → 跑（含启动时补跑：进程 06:00 启动，05:30 的还没跑）
  if (nowMs >= due) {
    return { run: true, reason: 'due-today', dueAt: due };
  }

  // ④ 今天还没到点，但昨天/更早该跑没跑（漂移补跑）
  if (lastDay < today) {
    return { run: true, reason: 'backlog', dueAt: due };
  }

  return { run: false, reason: 'not-due', dueAt: due };
}

// ─────────────────────── 三、状态读写 ───────────────────────

/**
 * 读调度状态（失败返回空对象，绝不抛）。
 * @param {string} file
 * @returns {object}
 */
export function readScheduleState(file) {
  try {
    if (!existsSync(file)) return {};
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

/**
 * 写调度状态（原子写，失败静默）。
 * @param {string} file
 * @param {object} st
 * @returns {boolean}
 */
export function writeScheduleState(file, st) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', 'utf8');
    renameSync(tmp, file);
    return true;
  } catch { return false; }
}

export default {
  DEFAULT_AT, TICK_MS, dayKeyOf, parseAt, dueAtOf, shouldRun,
  readScheduleState, writeScheduleState,
};
