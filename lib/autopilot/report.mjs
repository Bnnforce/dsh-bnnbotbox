/**
 * report — 日报生成（markdown 到 Bot/维护/autopilot/日报/）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 隐私红线：日报不含 32 位 hex openid、不含真实凭据。
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reportDir } from './paths.mjs';

/** 脱敏：任何 32 位 hex 都替换。 */
export function scrub(text) {
  return String(text ?? '').replace(/[0-9A-Fa-f]{32}/g, '【某人】');
}

/**
 * 日期串（本地时区）。
 * @param {Date} [d]
 * @returns {string} YYYY-MM-DD
 */
export function ymd(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 生成日报内容（纯函数）。
 *
 * @param {object} data
 * @param {object} [data.selfcheck] 自检结果
 * @param {object} [data.upstream]  上游检查结果
 * @param {string} [data.notes]     额外备注
 * @returns {string}
 */
export function renderReport(data) {
  const d = data ?? {};
  const lines = [`# ${ymd()} 自治日报`, ''];
  lines.push('## 自检', '');
  if (d.selfcheck) {
    lines.push(`- 结果：${d.selfcheck.ok ? '✅ 全部通过' : '❌ 有失败'}`);
    for (const c of (d.selfcheck.checks ?? [])) {
      lines.push(`  - ${c.name}：${c.ok ? '✅' : '❌'}${c.ok ? '' : '（' + scrub(c.tail.slice(0, 100)) + '）'}`);
    }
  } else {
    lines.push('- 未运行');
  }
  lines.push('');
  lines.push('## 上游', '');
  if (d.upstream) {
    if (d.upstream.error) {
      lines.push(`- 检查失败：${scrub(d.upstream.error)}`);
    } else {
      lines.push(`- 当前：${d.upstream.current}`);
      lines.push(`- 最新：${d.upstream.latest}`);
      lines.push(`- 决策：${d.upstream.decision?.action ?? 'none'}（${d.upstream.decision?.level ?? '?'}）`);
    }
  } else {
    lines.push('- 未检查');
  }
  lines.push('');
  lines.push('## 备注', '');
  lines.push(scrub(d.notes || '无'));
  lines.push('');
  lines.push('---');
  lines.push(`生成时间：${new Date().toISOString()}`);
  return lines.join('\n');
}

/**
 * 写日报文件。
 *
 * @param {object} data
 * @returns {{ok:boolean, path:string}}
 */
export function writeReport(data) {
  const dir = reportDir();
  try {
    mkdirSync(dir, { recursive: true });
    const text = renderReport(data);
    const file = join(dir, `${ymd()}.md`);
    writeFileSync(file, text, 'utf8');
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, path: '', error: e instanceof Error ? e.message : String(e) };
  }
}

export default { scrub, ymd, renderReport, writeReport };
