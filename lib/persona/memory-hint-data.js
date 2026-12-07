/**
 * memory-hint-data — 记忆联想的数据读取（2026-12-06）

 * ══════════════════════════════════════════════════════════════════════════
 * 为什么单独一个文件

 *   把 `memory-assoc-hint` 从扩展包搬到插件时，需要读同一批数据。
 *   数据源在**文件**里，不跨进程，所以插件能直接读。
 *
 * 数据布局（与扩展包 lib/memory/read.mjs 完全一致）：

 *   {EXT_DATA}       = {DATA_ROOT}/.qqbot-extensions/data
 *   {WORKSPACE_ROOT} = /sdcard/DSH

 *   group-memory/      记忆卡片
 *   group-chronicle/   群史（events.jsonl / chronicle.md）
 *   pair-relations/    关系三维
 *   life-stream/       生活流
 *   {WS}/Bot/人格/黑话本/  黑话

 * 纪律：
 *   · **全部只读**，零写入风险
 *   · 任何异常 → 返回空，绝不影响主链路
 *   · 读不到就当作没有（不猜、不编）
 * ══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** 安全读文本。 */
function readText(p) {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

/** 安全读 JSON。 */
function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/** 安全读 JSONL（每行一个 JSON）。 */
function readJsonl(p) {
  try {
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

/** 群号归一（去掉 qq-group- 前缀等）。 */
function bareGid(gid) {
  return String(gid || '').trim().replace(/^(qq[-_]?group[_:.-]|group[_:.-])/iu, '');
}

/**
 * 构造数据根。
 *
 * @param {string} dataRoot qqbot 数据根（如 /sdcard/DSH/01-运行时/Bot/dshqqbot）
 * @param {string} workspaceRoot 工作区根（默认 /sdcard/DSH）
 */
/**
 * 从 dataRoot 推导工作区根（含 Bot 目录的那一级的父级）。
 *
 * ★ 2026-12-06：工作区分区后布局变成 {WS}/01-运行时/Bot/dshqqbot，
 *   不能再假设「dataRoot 上两级就是工作区」。逐层向上找 Bot 目录。
 */
function deriveWorkspaceRoot(dataRoot) {
  const p = String(dataRoot || '');
  if (!p) return '';
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i] === 'Bot') return '/' + parts.slice(0, i).join('/');
  }
  // 兜底：老算法（上两级）
  const segs = p.replace(/\\/g, '/').split('/').filter(Boolean);
  return '/' + segs.slice(0, -2).join('/');
}

export function makeRoots(dataRoot, workspaceRoot) {
  const ext = join(String(dataRoot || ''), '.qqbot-extensions', 'data');
  const ws = String(workspaceRoot || '').trim() || deriveWorkspaceRoot(dataRoot);
  return {
    memory: join(ext, 'group-memory'),
    chronicle: join(ext, 'group-chronicle'),
    relations: join(ext, 'pair-relations'),
    lifeStream: join(ext, 'life-stream'),
    slang: join(ws, 'Bot', '人格', '黑话本'),
  };
}

/** 读群黑话（已确认的）。 */
export function readSlang(roots, gid) {
  const g = bareGid(gid);
  if (!g) return [];
  const dir = join(roots.slang, g);
  const md = readText(join(dir, '黑话.md'));
  if (!md) return [];
  const out = [];
  for (const line of md.split('\n')) {
    const m = /^\s*[-*]\s*([^：:]{1,20})[：:]\s*(.+)$/.exec(line);
    if (m) out.push({ term: m[1].trim(), definition: m[2].trim() });
  }
  return out;
}

/** 读群史事件。 */
export function readChronicle(roots, gid) {
  const g = bareGid(gid);
  if (!g) return [];
  for (const cand of [join(roots.chronicle, 'group_' + g), join(roots.chronicle, g)]) {
    const events = readJsonl(join(cand, 'events.jsonl'));
    if (events.length) return events;
  }
  return [];
}

/** 读关系三维。 */
export function readRelations(roots, gid) {
  const g = bareGid(gid);
  if (!g) return {};
  return readJson(join(roots.relations, g + '.json')) || {};
}

/**
 * 生成「你还能查什么」清单。
 *
 * 与扩展包 associate.mjs 的 hintFor 同款：
 * 告诉模型「你手上有这些能力，自己决定查不查」。
 */
export function hintFor(roots, gid) {
  try {
    const slang = readSlang(roots, gid).length;
    const events = readChronicle(roots, gid).length;
    const rels = Object.keys(readRelations(roots, gid)).length;
    const parts = [];
    if (slang) parts.push(`${slang} 个群黑话`);
    if (events) parts.push(`${events} 段群史`);
    if (rels) parts.push(`${rels} 对关系`);
    if (!parts.length) return '';
    return `（你还能查：${parts.join('、')}。想到相关的就用 memory_query 查一下，别硬编）`;
  } catch { return ''; }
}

export default { makeRoots, readSlang, readChronicle, readRelations, hintFor };
