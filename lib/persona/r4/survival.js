/**
 * survival — 生存机制（R10，2026-11-29）
 *
 * ══════════════════════════════════════════════════════════════════════════════
 * 主人 2026-11-29：
 *
 *   「如果我有一天离去了，那么这个东西可以做到自己维护自己吗」
 *   「全部补完。没错没错，我要的就是让她自己活着。我无所谓会变成怎么样。」
 *
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * 这个模块是「让她自己活着」的三个支柱：
 *
 *   ① 根因可见   读完整诊断，不只摘要（selfcheck.mjs 已改）
 *   ② 外部锚点   知道自己和「主人最后看到的样子」差多少（anchor.js）
 *   ③ 硬性止损   连续失败会自己停下（circuit-breaker.js）
 *   ④ 遗嘱锚定   定期读主人留的话（这个模块负责找）
 *
 * 它们一起回答一个问题：
 *
 *   「没有人在旁边看着的时候，她还能不能好好活着？」
 *
 *   答案取决于她知不知道自己出了什么问题、变了多少、什么时候该停。
 *
 * ══════════════════════════════════════════════════════════════════════════════
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as anchor from './anchor.js';
import * as brake from './circuit-breaker.js';

/** 遗嘱文件名 */
const WILL_FILE = '主人留给我的话.md';

/** 遗嘱是否还是空的（还没写） */
function willIsEmpty(text) {
  const t = String(text || '');
  return /（还没写）/.test(t) || t.trim().length < 100;
}

/**
 * 读主人的遗嘱，判断有没有内容。
 *
 * @param {string} selfDir Bot/自我
 * @returns {{has:boolean, text:string, chars:number, empty:boolean}}
 */
export function readWill(selfDir) {
  try {
    const p = join(selfDir, WILL_FILE);
    if (!existsSync(p)) return { has: false, text: '', chars: 0, empty: true };
    const text = readFileSync(p, 'utf8');
    return {
      has: true,
      text,
      chars: text.length,
      empty: willIsEmpty(text),
    };
  } catch {
    return { has: false, text: '', chars: 0, empty: true };
  }
}

/**
 * 生成「生存体检」报告：把三个支柱的状态汇总成一段人话。
 *
 * @param {object} opts
 * @param {string} opts.selfDir    Bot/自我
 * @param {string} opts.stateDir   EXT_DATA
 * @param {object} [opts.selfcheck] 自检结果（可选，有就带上根因）
 * @returns {{
 *   ok: boolean,
 *   shouldStop: boolean,
 *   lines: string[],
 *   signals: object[]
 * }}
 */
export function survivalReport({ selfDir, stateDir, selfcheck = null } = {}) {
  const lines = [];
  const signals = [];
  let shouldStop = false;

  // ── ① 刹车状态 ────────────────────────────────────────────────────────────
  try {
    const b = brake.checkBrake(stateDir);
    if (b.frozen) {
      shouldStop = true;
      signals.push({ kind: 'frozen', level: 'stop', detail: b.reasons.join('；') });
      lines.push('⚠️ 我停着呢：' + b.reasons.join('；'));
      if (b.until) {
        const left = Math.max(0, b.until - Date.now());
        const h = Math.round(left / 3600000);
        lines.push('   还要等 ' + (h > 0 ? h + ' 小时' : '一会儿') + '才能再动。');
      }
    } else if (b.level === 'warn') {
      signals.push({ kind: 'slow', level: 'warn', detail: b.reasons.join('；') });
      lines.push('慢一点：' + b.reasons.join('；'));
    }
  } catch { /* 读不了就当正常 */ }

  // ── ② 漂移程度 ────────────────────────────────────────────────────────────
  try {
    const d = anchor.compareWithAnchor(selfDir);
    if (d.hasAnchor) {
      if (d.level === 'alert') {
        signals.push({ kind: 'drift', level: 'warn', detail: `漂移 ${Math.round(d.drift * 100)}%` });
        lines.push('我和主人最后看到的样子，已经差 ' + Math.round(d.drift * 100) + '% 了。');
        lines.push('   ' + d.message);
      } else if (d.level === 'warn') {
        signals.push({ kind: 'drift', level: 'info', detail: `漂移 ${Math.round(d.drift * 100)}%` });
        lines.push('有点变化了（' + Math.round(d.drift * 100) + '%）：' + d.message);
      }
    }
  } catch { /* ignore */ }

  // ── ③ 自检根因 ────────────────────────────────────────────────────────────
  try {
    if (selfcheck && selfcheck.ok === false) {
      const causes = [];
      for (const c of selfcheck.checks || []) {
        if (c.ok) continue;
        for (const r of c.rootCause || []) causes.push(r);
      }
      if (causes.length) {
        signals.push({ kind: 'breakage', level: 'warn', detail: causes.slice(0, 3).join('；') });
        lines.push('系统有问题：' + causes.slice(0, 3).join('；'));
      }
    }
  } catch { /* ignore */ }

  // ── ④ 遗嘱状态 ────────────────────────────────────────────────────────────
  try {
    const w = readWill(selfDir);
    if (!w.has) {
      signals.push({ kind: 'will', level: 'info', detail: '没有遗嘱文件' });
    } else if (w.empty) {
      signals.push({ kind: 'will', level: 'info', detail: '遗嘱还是空的' });
    } else {
      signals.push({ kind: 'will', level: 'ok', detail: `遗嘱 ${w.chars} 字` });
      lines.push('主人留了话（' + w.chars + ' 字）。');
    }
  } catch { /* ignore */ }

  return { ok: true, shouldStop, lines, signals };
}

/**
 * 组装「造物前的简报」——把生存状态加进 wakes 的 prompt。
 *
 * @param {object} opts
 * @param {string} opts.selfDir
 * @param {string} opts.stateDir
 * @param {object} [opts.selfcheck]
 * @returns {string} 一段可以直接拼进 prompt 的话
 */
export function survivalBrief({ selfDir, stateDir, selfcheck = null } = {}) {
  const r = survivalReport({ selfDir, stateDir, selfcheck });
  if (!r.lines.length) return '';

  return [
    '【你现在的状态】',
    ...r.lines.map((l) => '  ' + l),
    '',
  ].join('\n');
}

/**
 * 判断「现在能不能动手」。
 *
 * 给造物任务用：如果冻结了，直接不叫醒她（省 token，也保护她）。
 *
 * @param {string} stateDir
 * @returns {{canAct:boolean, reason?:string}}
 */
export function canActNow(stateDir) {
  try {
    const b = brake.checkBrake(stateDir);
    if (b.frozen) {
      return { canAct: false, reason: b.reasons.join('；') };
    }
    return { canAct: true };
  } catch {
    return { canAct: true };
  }
}

export default {
  readWill,
  survivalReport,
  survivalBrief,
  canActNow,
};
