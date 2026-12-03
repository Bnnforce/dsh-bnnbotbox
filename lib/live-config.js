/**
 * live-config — 读「当前生效的配置」（2026-12-03）
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 为什么要这个文件（真 bug：「保存成功但读回还是旧值」）
 *
 *   旧实现：installSettingsRoute(ctx, () => resolveConfigFn(rawConfig ?? {}))
 *   —— rawConfig 是 apply() 那一刻的入参**快照**，之后永远不变。
 *
 *   configEditor.edit() 把新值写进 {profile}/cordis.patch.yml 后：
 *     · 文件确实变了（实测 patch yml 里 maintenanceEveryMs: 10800000）
 *     · 但 rawConfig 还是旧的
 *     · 面板 GET 读的是 rawConfig ⇒ **读回旧值**
 *   ⇒ 用户看到「保存了没反应 / 改了又变回去」。
 *
 *   试过但**不行**的两条路：
 *     ① ctx.get('configEditor').read(entry) —— configEditor 只有 edit()，没有 read()。
 *     ② ctx.fiber.entry.options.config —— 实测不随 configEditor 写入更新。
 *
 *   最终方案：**直接读 patch yml**（configEditor 写的唯一落盘位置），
 *   找到本插件那条 `- id: bnnbotbox` 的 config，合并到快照上。
 *   读不到就回退快照 —— 绝不因为读文件失败而让面板变空。
 * ══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** 把 YAML 标量文本转成 JS 值。 */
function parseScalar(s) {
  const t = String(s ?? '').trim();
  if (t === '') return '';
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (t === '[]') return [];
  if (t === '{}') return {};
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/**
 * 从 cordis.patch.yml 文本里抠出某个插件条目的 config 块。
 *
 * 只支持本文件用到的极小子集：key: value、key: 后跟缩进子块、以及 - item 列表。
 * 刻意不引 yaml 库 —— 面板读配置是热路径，且 patch 文件格式是我们自己写的。
 *
 * @param {string} text patch 文件全文
 * @param {string} id 插件 id（如 'bnnbotbox'）
 * @returns {object|null}
 */
export function extractBlockConfig(text, id) {
  const lines = String(text ?? '').split('\n');
  const esc = String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idRe = new RegExp('^\\s*-\\s+id:\\s*' + esc + '\\s*$');

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (idRe.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return null;

  // 找 config: 行
  let cfgLine = -1;
  let cfgIndent = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*-\s+id:/.test(l)) break;
    const m = /^(\s*)config:\s*$/.exec(l);
    if (m) { cfgLine = i; cfgIndent = m[1].length; break; }
  }
  if (cfgLine < 0) return null;

  // 收集 config 块（缩进 > cfgIndent）
  const body = [];
  for (let i = cfgLine + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) { body.push(''); continue; }
    const ind = l.length - l.trimStart().length;
    if (ind <= cfgIndent) break;
    body.push(l);
  }
  if (!body.length) return null;

  const out = {};
  const stack = [{ indent: cfgIndent, obj: out }];
  let pendingKey = null;

  for (const raw of body) {
    if (!raw.trim()) continue;
    const ind = raw.length - raw.trimStart().length;
    const line = raw.trim();

    if (line.startsWith('- ')) {
      const parent = stack[stack.length - 1].obj;
      if (pendingKey) {
        if (!Array.isArray(parent[pendingKey])) parent[pendingKey] = [];
        parent[pendingKey].push(parseScalar(line.slice(2)));
      }
      continue;
    }

    const kv = /^([A-Za-z_$][\w$]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const valText = kv[2];

    while (stack.length > 1 && ind <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].obj;

    if (valText === '') {
      const rest = body.slice(body.indexOf(raw) + 1).filter((x) => x.trim());
      const isList = rest.length > 0 && rest[0].trim().startsWith('- ');
      if (isList) {
        parent[key] = [];
        pendingKey = key;
      } else {
        parent[key] = {};
        stack.push({ indent: ind, obj: parent[key] });
        pendingKey = null;
      }
    } else {
      parent[key] = parseScalar(valText);
      pendingKey = null;
    }
  }
  return out;
}

/**
 * 定位当前 profile 的 cordis.patch.yml。
 * @param {object} ctx
 * @returns {string}
 */
export function patchFilePath(ctx) {
  try {
    const dir = ctx?.fiber?.entry?.options?.dir
      || ctx?.fiber?.entry?.profileContext?.dir
      || ctx?.profileContext?.dir
      || '';
    if (dir) return join(dir, 'cordis.patch.yml');
  } catch { /* 忽略 */ }
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh');
    const prof = String(process.env.DSH_PROFILE || 'web').trim() || 'web';
    return join(home, 'profiles', prof, 'cordis.patch.yml');
  } catch { return ''; }
}

/**
 * 读当前生效的配置：磁盘 patch yml 优先，失败回退快照。
 *
 * @param {object} ctx cordis 上下文
 * @param {object} snapshot apply 时的 rawConfig（兜底）
 * @param {string} id 插件 id
 * @param {(raw:object)=>object} resolve 配置解析函数
 * @returns {object}
 */
export function readLiveConfig(ctx, snapshot, id, resolve) {
  const base = snapshot ?? {};
  let live = null;
  try {
    const p = patchFilePath(ctx);
    if (p && existsSync(p)) live = extractBlockConfig(readFileSync(p, 'utf8'), id);
  } catch { /* 读不到就用快照 */ }

  if (!live || typeof live !== 'object' || !Object.keys(live).length) return resolve(base);

  const merged = { ...base, ...live };
  // memory 子对象单独合并：只改 memory 里某个字段时，不能把整块盖掉
  if (base.memory && live.memory && typeof base.memory === 'object' && typeof live.memory === 'object') {
    merged.memory = { ...base.memory, ...live.memory };
  }
  return resolve(merged);
}

export default { extractBlockConfig, patchFilePath, readLiveConfig };
