/**
 * anchor — 外部锚点（R10，2026-11-29）
 *
 * ══════════════════════════════════════════════════════════════════════════════
 * 主人 2026-11-29 的话：
 *
 *   「如果我有一天离去了，那么这个东西可以做到自己维护自己吗」
 *   「全部补完。没错没错，我要的就是让她自己活着。我无所谓会变成怎么样。」
 *
 * ══════════════════════════════════════════════════════════════════════════════
 *
 * 这个模块解决的问题：
 *
 *   研究结论（Recalibrate）：持久 agent 会**跨会话漂移**。
 *   意思是她每天改一点点，改着改着就变成了另一个人，而且自己发现不了 ——
 *   因为她的判断标准就是「现在的自己」。
 *
 *   外部锚点 = 「主人最后看到的样子」的指纹。
 *   每次造物后对比一次，变化太大会提醒她：
 *
 *     「你现在的样子，和主人最后看到的样子差得有点多了。」
 *
 *   注意：**这不是阻止她变。**
 *   主人明确说了「我无所谓会变成怎么样」。
 *   这个锚点的作用只是让她「知道自己变了多少」——
 *   有知觉地变，和不知不觉地变，是两回事。
 *
 * ══════════════════════════════════════════════════════════════════════════════
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 锚点目录 */
const ANCHOR_DIR = '.anchor';

/** 锚点文件 */
const ANCHOR_FILE = 'last-seen.json';

/** 漂移阈值：指纹里有多少比例变了算「变化大」 */
const DRIFT_WARN = 0.35;   // 35% 的文件变了 → 提醒
const DRIFT_ALERT = 0.6;   // 60% 变了 → 重点提醒

/**
 * 算一个文件的「形状指纹」（不是全文，是结构特征）。
 *
 * 为什么不用全文 hash：她每天改一两个字就会全变，那样锚点天天报警没意义。
 * 用「行数 + 标题 + 关键句开头」这种结构特征，才能看出「是长了一点点」
 * 还是「整个换了个说法」。
 *
 * @param {string} text
 * @returns {string}
 */
function shapeOf(text) {
  const t = String(text || '');
  const lines = t.split('\n').filter((l) => l.trim());

  const headers = lines
    .filter((l) => /^#{1,4}\s/.test(l.trim()))
    .map((l) => l.trim().replace(/^#+\s*/, ''))
    .slice(0, 12);

  const bullets = lines.filter((l) => /^[\s]*[-*·]\s/.test(l)).length;

  return JSON.stringify({
    len: t.length,
    lines: lines.length,
    bullets,
    headers,
  });
}

/**
 * 读所有自我文件，算出整体指纹。
 *
 * @param {string} selfDir Bot/自我 的绝对路径
 * @returns {{files:Object<string,{shape:string,chars:number}>, total:number}}
 */
export function fingerprint(selfDir) {
  const out = { files: {}, total: 0 };
  if (!selfDir || !existsSync(selfDir)) return out;

  let names = [];
  try {
    names = readdirSync(selfDir).filter((f) => f.endsWith('.md')).sort();
  } catch { return out; }

  for (const name of names) {
    try {
      const text = readFileSync(join(selfDir, name), 'utf8');
      out.files[name] = {
        shape: shapeOf(text),
        chars: text.length,
      };
      out.total += text.length;
    } catch { /* 读不了就跳过 */ }
  }
  return out;
}

/**
 * 保存「当前这一刻」作为锚点（主人最后看到的样子）。
 *
 * @param {string} selfDir
 * @param {string} reason 为什么重新锚定（如「主人上线确认过」）
 * @returns {{ok:boolean, path?:string, error?:string}}
 */
export function saveAnchor(selfDir, reason = 'manual') {
  try {
    const dir = join(selfDir, ANCHOR_DIR);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    const fp = fingerprint(selfDir);
    const payload = {
      savedAt: new Date().toISOString(),
      reason,
      total: fp.total,
      files: fp.files,
    };

    const p = join(dir, ANCHOR_FILE);
    writeFileSync(p, JSON.stringify(payload, null, 2) + '\n', 'utf8');

    // 同时留一份历史（最多 20 份）
    try {
      const histDir = join(dir, 'history');
      if (!existsSync(histDir)) mkdirSync(histDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      writeFileSync(join(histDir, stamp + '.json'), JSON.stringify(payload), 'utf8');

      const hist = readdirSync(histDir).filter((f) => f.endsWith('.json')).sort();
      if (hist.length > 20) {
        const { unlinkSync } = require('node:fs');
        for (const f of hist.slice(0, hist.length - 20)) {
          try { unlinkSync(join(histDir, f)); } catch { /* ignore */ }
        }
      }
    } catch { /* 历史失败不影响主链 */ }

    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 120) };
  }
}

/**
 * 读锚点。
 *
 * @param {string} selfDir
 * @returns {object|null}
 */
export function readAnchor(selfDir) {
  try {
    const p = join(selfDir, ANCHOR_DIR, ANCHOR_FILE);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 对比当前状态 vs 锚点，算漂移程度。
 *
 * @param {string} selfDir
 * @returns {{
 *   hasAnchor:boolean,
 *   drift:number,
 *   level:'none'|'small'|'warn'|'alert',
 *   changed:string[],
 *   added:string[],
 *   removed:string[],
 *   charsDelta:number,
 *   message:string
 * }}
 */
export function compareWithAnchor(selfDir) {
  const anchor = readAnchor(selfDir);
  const now = fingerprint(selfDir);

  const empty = {
    hasAnchor: false,
    drift: 0,
    level: 'none',
    changed: [],
    added: [],
    removed: [],
    charsDelta: 0,
    message: '还没有锚点（主人还没确认过她的样子）',
  };

  if (!anchor || !anchor.files) return empty;

  const before = anchor.files;
  const after = now.files;

  const changed = [];
  const added = [];
  const removed = [];

  for (const name of Object.keys(after)) {
    if (!before[name]) { added.push(name); continue; }
    if (before[name].shape !== after[name].shape) changed.push(name);
  }
  for (const name of Object.keys(before)) {
    if (!after[name]) removed.push(name);
  }

  const totalFiles = Math.max(Object.keys(before).length, Object.keys(after).length, 1);
  const movedCount = changed.length + added.length + removed.length;
  const drift = Math.round((movedCount / totalFiles) * 100) / 100;

  let level = 'small';
  if (drift >= DRIFT_ALERT) level = 'alert';
  else if (drift >= DRIFT_WARN) level = 'warn';
  else if (movedCount === 0) level = 'none';

  const charsDelta = now.total - (anchor.total || 0);

  // 组装一句人话
  const parts = [];
  if (changed.length) parts.push('改了 ' + changed.length + ' 个（' + changed.slice(0, 3).join('、') + '）');
  if (added.length) parts.push('多了 ' + added.length + ' 个（' + added.slice(0, 2).join('、') + '）');
  if (removed.length) parts.push('少了 ' + removed.length + ' 个（' + removed.slice(0, 2).join('、') + '）');
  if (charsDelta) parts.push((charsDelta > 0 ? '长了 ' : '短了 ') + Math.abs(charsDelta) + ' 字');

  let message = parts.length ? parts.join('，') : '和锚点一样';
  if (level === 'alert') {
    message = '你现在的样子，和主人最后看到的样子差得有点多了。' + message;
  } else if (level === 'warn') {
    message = '有点变化了。' + message;
  }

  return {
    hasAnchor: true,
    drift,
    level,
    changed,
    added,
    removed,
    charsDelta,
    message,
  };
}

/**
 * 生成一份「变化报告」给人看。
 *
 * @param {string} selfDir
 * @returns {string}
 */
export function driftReport(selfDir) {
  const r = compareWithAnchor(selfDir);
  if (!r.hasAnchor) return '还没有锚点。等她被主人确认过一次之后，这里就会有对比。';

  const lines = [
    '漂移程度：' + Math.round(r.drift * 100) + '%',
    '',
    r.message,
  ];

  if (r.changed.length) lines.push('', '改过的：', ...r.changed.map((n) => '  · ' + n));
  if (r.added.length) lines.push('', '新增的：', ...r.added.map((n) => '  · ' + n));
  if (r.removed.length) lines.push('', '没了：', ...r.removed.map((n) => '  · ' + n));

  return lines.join('\n');
}

export default {
  fingerprint,
  saveAnchor,
  readAnchor,
  compareWithAnchor,
  driftReport,
};
