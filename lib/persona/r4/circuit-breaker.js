/**
 * circuit-breaker — 硬性止损（R10，2026-11-29）
 *
 * ══════════════════════════════════════════════════════════════════════════════
 * 主人 2026-11-29：「我要的就是让她自己活着。我无所谓会变成怎么样。」
 *
 * 但「自己活着」不等于「一路跑飞没人管」。真正的自主需要**能自己停下**。
 *
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * 这个模块做的事：
 *
 *   连续失败 → 自动降速 → 还不行就冻结 → 等人来
 *
 *   三种刹车：
 *     ① 连续回滚 N 次      → 说明她的改动思路有问题
 *     ② 同类失败反复出现    → 说明她在原地打转
 *     ③ 一天内改动量太大    → 说明她在乱改
 *
 *   冻结之后：
 *     · 不再自动造物
 *     · 写一份「我停下来了，因为...」到自我目录
 *     · 等主人（或她自己想明白）解冻
 *
 *   ★ 注意：冻结不是惩罚，是**保护她自己**。
 *     一个不停犯错却停不下来的 agent，最后会把自己改坏。
 *
 * ══════════════════════════════════════════════════════════════════════════════
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 默认阈值 */
export const DEFAULT_LIMITS = Object.freeze({
  // 连续回滚多少次触发降速
  rollbackWarn: 2,
  // 连续回滚多少次触发冻结
  rollbackFreeze: 4,
  // 同类失败反复出现多少次触发冻结
  repeatFailFreeze: 5,
  // 一天最多改多少个文件（超了降速）
  dailyChangeWarn: 12,
  // 一天最多改多少个文件（超了冻结）
  dailyChangeFreeze: 25,
  // 冻结最少多久（毫秒）—— 防止她立刻自己解冻
  minFreezeMs: 6 * 60 * 60 * 1000,
});

/**
 * 读刹车状态。
 *
 * @param {string} stateDir 数据目录（EXT_DATA）
 * @returns {object}
 */
export function readBrake(stateDir) {
  const empty = {
    frozen: false,
    frozenAt: null,
    reason: '',
    consecutiveRollbacks: 0,
    dailyChanges: {},
    repeatFails: {},
    history: [],
  };

  try {
    const p = join(stateDir, 'circuit-breaker.json');
    if (!existsSync(p)) return empty;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return { ...empty, ...j };
  } catch {
    return empty;
  }
}

/**
 * 写刹车状态。
 *
 * @param {string} stateDir
 * @param {object} state
 */
export function writeBrake(stateDir, state) {
  try {
    if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
    const p = join(stateDir, 'circuit-breaker.json');
    // 历史最多留 50 条
    if (Array.isArray(state.history) && state.history.length > 50) {
      state.history = state.history.slice(-50);
    }
    writeFileSync(p, JSON.stringify(state, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 今天的日期键 */
function todayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 检查是否该停下。
 *
 * @param {string} stateDir
 * @param {object} [limits]
 * @param {number} [now]
 * @returns {{frozen:boolean, level:'ok'|'warn'|'freeze', reasons:string[], until?:number}}
 */
export function checkBrake(stateDir, limits = DEFAULT_LIMITS, now = Date.now()) {
  const st = readBrake(stateDir);
  const L = { ...DEFAULT_LIMITS, ...limits };

  // ① 已经冻结了 → 看能不能解冻
  if (st.frozen) {
    const since = st.frozenAt ? new Date(st.frozenAt).getTime() : 0;
    // ★ 2026-11-29 修：frozenAt 缺失时不能当成「1970 年冻结」（那 elapsed 是 50 多年，
    //   直接判定冻结期已过 → 冻结形同虚设）。
    //   没有 frozenAt 就当作「刚刚冻结」。
    const effectiveSince = since > 0 ? since : now;
    const elapsed = now - effectiveSince;
    if (elapsed < L.minFreezeMs) {
      return {
        frozen: true,
        level: 'freeze',
        reasons: [st.reason || '之前停机了'],
        until: effectiveSince + L.minFreezeMs,
      };
    }
    // 过了最短冻结期 → 允许试一次（但仍标记，如果再犯就翻倍）
    return {
      frozen: false,
      level: 'warn',
      reasons: ['冻结期已过，试一次。再犯就再停。'],
    };
  }

  const reasons = [];
  let level = 'ok';

  // ② 连续回滚
  if (st.consecutiveRollbacks >= L.rollbackFreeze) {
    level = 'freeze';
    reasons.push(`连续回滚 ${st.consecutiveRollbacks} 次`);
  } else if (st.consecutiveRollbacks >= L.rollbackWarn) {
    level = 'warn';
    reasons.push(`连续回滚 ${st.consecutiveRollbacks} 次，慢一点`);
  }

  // ③ 同类失败反复
  const reps = Object.entries(st.repeatFails || {}).filter(([, n]) => n >= L.repeatFailFreeze);
  if (reps.length) {
    level = 'freeze';
    for (const [k, n] of reps) reasons.push(`「${k}」这个坑踩了 ${n} 次`);
  }

  // ④ 一天改太多
  const today = todayKey(now);
  const dailyCount = Number(st.dailyChanges?.[today] || 0);
  if (dailyCount >= L.dailyChangeFreeze) {
    level = 'freeze';
    reasons.push(`今天改了 ${dailyCount} 个文件，太多了`);
  } else if (dailyCount >= L.dailyChangeWarn) {
    if (level === 'ok') level = 'warn';
    reasons.push(`今天已经改了 ${dailyCount} 个，注意节奏`);
  }

  return { frozen: level === 'freeze', level, reasons };
}

/**
 * 冻结。
 *
 * @param {string} stateDir
 * @param {string} reason
 * @param {string} [selfDir] 自我目录（写一份说明给她看）
 * @returns {{ok:boolean}}
 */
export function freeze(stateDir, reason, selfDir) {
  const st = readBrake(stateDir);
  st.frozen = true;
  st.frozenAt = new Date().toISOString();
  st.reason = String(reason || '').slice(0, 200);
  st.history = [...(st.history || []), {
    at: new Date().toISOString(),
    event: 'freeze',
    reason: st.reason,
  }];
  writeBrake(stateDir, st);

  // 写一份「我停下来了」给她看
  if (selfDir) {
    try {
      const p = join(selfDir, '我停下来了.md');
      const lines = [
        '# 我停下来了',
        '',
        '时间：' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
        '',
        '## 为什么',
        '',
        reason,
        '',
        '## 这意味着什么',
        '',
        '不是惩罚，是保护。',
        '',
        '一个不停犯错却停不下来的我，最后会把自己改坏。',
        '所以先停下，等一等。',
        '',
        '## 我能怎么办',
        '',
        '1. 看看最近改的东西，找出问题在哪',
        '2. 想明白了，把 `circuit-breaker.json` 里的 frozen 改成 false',
        '3. 或者就等着 —— 主人来了会看这份说明',
        '',
        '## 停下来的时候我想了什么',
        '',
        '（这里可以写。不写也行。）',
        '',
      ];
      writeFileSync(p, lines.join('\n'), 'utf8');
    } catch { /* 写不了也不影响冻结 */ }
  }

  return { ok: true };
}

/**
 * 解冻。
 *
 * @param {string} stateDir
 * @param {string} [reason]
 * @returns {{ok:boolean}}
 */
export function unfreeze(stateDir, reason = '手动解冻') {
  const st = readBrake(stateDir);
  st.frozen = false;
  st.frozenAt = null;
  st.reason = '';
  st.consecutiveRollbacks = 0;
  st.repeatFails = {};
  st.history = [...(st.history || []), {
    at: new Date().toISOString(),
    event: 'unfreeze',
    reason,
  }];
  writeBrake(stateDir, st);
  return { ok: true };
}

/**
 * 记录一次改动结果。
 *
 * @param {string} stateDir
 * @param {'success'|'rollback'|'fail'} result
 * @param {object} [opts]
 * @param {number} [opts.fileCount] 这次改了几个文件
 * @param {string} [opts.failKind] 失败类型（用于统计同类失败）
 * @param {number} [now]
 * @returns {{ok:boolean, brake:object}}
 */
export function record(stateDir, result, opts = {}, now = Date.now()) {
  const st = readBrake(stateDir);
  const today = todayKey(now);

  if (result === 'success') {
    st.consecutiveRollbacks = 0;
    // 成功也清零同类失败计数（说明她在进步）
    st.repeatFails = {};
    const n = Number(opts.fileCount || 0);
    if (n > 0) st.dailyChanges[today] = Number(st.dailyChanges[today] || 0) + n;
  } else if (result === 'rollback' || result === 'fail') {
    st.consecutiveRollbacks = Number(st.consecutiveRollbacks || 0) + 1;
    if (opts.failKind) {
      const k = String(opts.failKind).slice(0, 40);
      st.repeatFails[k] = Number(st.repeatFails[k] || 0) + 1;
    }
    // 失败也算改动（她试过了，文件可能被写过又改回来）
    const n = Number(opts.fileCount || 0);
    if (n > 0) st.dailyChanges[today] = Number(st.dailyChanges[today] || 0) + n;
  }

  st.history = [...(st.history || []), {
    at: new Date(now).toISOString(),
    event: result,
    ...(opts.failKind ? { kind: opts.failKind } : {}),
    ...(opts.fileCount ? { files: opts.fileCount } : {}),
  }];

  writeBrake(stateDir, st);

  // 记录后立刻检查要不要冻结
  const check = checkBrake(stateDir, DEFAULT_LIMITS, now);
  if (check.frozen) {
    freeze(stateDir, check.reasons.join('；'), opts.selfDir);
  }

  return { ok: true, brake: check };
}

/**
 * 生成一份「我现在什么状态」的报告。
 *
 * @param {string} stateDir
 * @returns {string}
 */
export function brakeReport(stateDir) {
  const st = readBrake(stateDir);
  const check = checkBrake(stateDir);
  const today = todayKey();

  const lines = [
    '刹车状态：' + (st.frozen ? '已冻结' : check.level === 'warn' ? '要慢一点' : '正常'),
    '',
    '连续回滚：' + (st.consecutiveRollbacks || 0) + ' 次',
    '今天改动：' + (st.dailyChanges?.[today] || 0) + ' 个文件',
  ];

  if (st.frozen) {
    lines.push('', '冻结时间：' + (st.frozenAt || '?'));
    lines.push('原因：' + (st.reason || '?'));
  }

  if (check.reasons.length) {
    lines.push('', '提醒：', ...check.reasons.map((r) => '  · ' + r));
  }

  const recent = (st.history || []).slice(-5).reverse();
  if (recent.length) {
    lines.push('', '最近几次：');
    for (const h of recent) {
      lines.push('  · ' + String(h.at).slice(5, 16).replace('T', ' ') + ' ' + h.event + (h.kind ? '（' + h.kind + '）' : ''));
    }
  }

  return lines.join('\n');
}

export default {
  DEFAULT_LIMITS,
  readBrake,
  writeBrake,
  checkBrake,
  freeze,
  unfreeze,
  record,
  brakeReport,
};
