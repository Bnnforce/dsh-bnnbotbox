/**
 * path-map — 「功能 → 路径」映射表（2026-12-06）

 * ══════════════════════════════════════════════════════════════════════════
 * 设计意图

 *   用户真正需要的不是「一堆路径」，而是：

 *     「人格卡存在哪？」「任务中心在哪？」「黑话本在哪？」

 *   所以这张表以**功能**为主键，而不是路径为主键：

 *     人格卡 → {WORKSPACE}/Bot/人格/角色卡
 *     任务中心 → {WORKSPACE}/Bot/任务中心
 *     黑话本 → {WORKSPACE}/Bot/人格/黑话本

 * ── 三种「路径形态」──────────────────────────────────────────────────────

 *   ① 目录（directory）—— 一个文件夹，用目录图标
 *   ② 文件（file）     —— 指向单个文件，用文件图标
 *   ③ 模板（template） —— 含占位符，如 {gid}，运行时替换

 * ── 每个功能项的字段 ─────────────────────────────────────────────────────

 *   key        唯一键（英文，稳定）
 *   label      中文名（UI 显示）
 *   group      分组（人格 / 数据 / 素材 / 系统）
 *   kind       directory | file | template
 *   value      当前路径（可含 {WORKSPACE} 等占位符）
 *   readonly   是否只读（系统路径不允许改）
 *   note       说明（这个路径是干嘛的）
 * ══════════════════════════════════════════════════════════════════════════
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 功能分组（UI 的折叠标题）。 */
export const GROUPS = Object.freeze([
  { id: 'persona', label: '人格', desc: '她是谁、怎么说话' },
  { id: 'data', label: '数据', desc: '群聊积累的用户数据' },
  { id: 'material', label: '素材', desc: '事件库、场景、美图' },
  { id: 'system', label: '系统', desc: '运行必需，不建议改' },
]);

/**
 * 功能 → 路径 映射定义（默认值）。
 *
 * `{WS}` 会在运行时替换成工作区根。
 */
export const DEFAULT_MAP = Object.freeze([
  // ── 人格 ──
  { key: 'card',      label: '人格卡',    group: 'persona', kind: 'directory', value: '{RUNTIME}/Bot/人格/角色卡',  note: '每张卡一个 md，文件名就是人格名' },
  { key: 'rules',     label: '规则',      group: 'persona', kind: 'directory', value: '{RUNTIME}/Bot/人格/规则',    note: '安全规则、群聊规则、人格适配' },
  { key: 'personaCfg',label: '人格配置',   group: 'persona', kind: 'file',      value: '{RUNTIME}/Bot/人格/persona-config.json', note: '默认人格与别名' },
  { key: 'facts',     label: '事实库',    group: 'persona', kind: 'directory', value: '{RUNTIME}/Bot/人格/事实库',  note: '作品事实（音乐/番剧/游戏）' },
  { key: 'life',      label: '人生清单',   group: 'persona', kind: 'directory', value: '{RUNTIME}/Bot/人格/人生清单', note: '喜好清单，小店菜单会读' },
  { key: 'slang',     label: '黑话本',    group: 'persona', kind: 'template',  value: '{RUNTIME}/Bot/人格/黑话本/{gid}', note: '每个群一个目录，{gid} 是群号' },
  { key: 'templates', label: '人格模板',   group: 'persona', kind: 'directory', value: '{RUNTIME}/Bot/人格/_模板',   note: '新建人格时拷贝这里' },

  // ── 数据 ──
  { key: 'diary',     label: '日记',      group: 'data', kind: 'template',  value: '{RUNTIME}/Bot/人格/日记/{persona}', note: '按人格分，再按群分' },
  { key: 'points',    label: '积分',      group: 'data', kind: 'directory', value: '{RUNTIME}/Bot/人格/积分',   note: '每个群友一个 json' },
  { key: 'shop',      label: '小店',      group: 'data', kind: 'directory', value: '{RUNTIME}/Bot/人格/小店',   note: '订单与顾客记录' },
  { key: 'relations', label: '关系',      group: 'data', kind: 'directory', value: '{RUNTIME}/Bot/dshqqbot/.qqbot-extensions/data/pair-relations', note: '群友之间的亲密度' },
  { key: 'memory',    label: '群记忆',    group: 'data', kind: 'directory', value: '{RUNTIME}/Bot/dshqqbot/.qqbot-extensions/data/group-memory', note: '记忆卡片' },
  { key: 'tasks',     label: '任务中心',   group: 'data', kind: 'directory', value: '{RUNTIME}/Bot/任务中心', note: 'tasks.json + 运行状态' },

  // ── 素材 ──
  { key: 'events',    label: '事件库',    group: 'material', kind: 'directory', value: '{RUNTIME}/Bot/事件库', note: '早中晚深夜四个时段的事件' },
  { key: 'scenes',    label: '场景',      group: 'material', kind: 'directory', value: '{RUNTIME}/Bot/场景',   note: '她生活的世界设定' },
  { key: 'images',    label: '美图库',    group: 'material', kind: 'directory', value: '{RUNTIME}/Bot/美图库', note: '表情包与插图' },
  { key: 'output',    label: '输出',      group: 'material', kind: 'directory', value: '{WS}/05-输出',   note: '周报、导出' },
  { key: 'archive',   label: '归档',      group: 'material', kind: 'directory', value: '{WS}/04-归档',   note: '旧版本与备份' },

  // ── 系统 ──
  { key: 'workspace', label: '工作区根',   group: 'system', kind: 'directory', value: '{WS}',              readonly: true, note: '所有路径的锚点' },
  { key: 'runtime',   label: '运行时',    group: 'system', kind: 'directory', value: '{RUNTIME}',     readonly: true, note: 'Bot 的父级 — 含中文' },
  { key: 'bot',       label: 'Bot 目录',   group: 'system', kind: 'directory', value: '{RUNTIME}/Bot', readonly: true, note: '人格/事件库都在这里' },
  { key: 'dataRoot',  label: 'qqbot 数据根', group: 'system', kind: 'directory', value: '{RUNTIME}/Bot/dshqqbot', readonly: true, note: '扩展包与运行时数据' },
  { key: 'extData',   label: '扩展数据',   group: 'system', kind: 'directory', value: '{RUNTIME}/Bot/dshqqbot/.qqbot-extensions/data', readonly: true, note: '所有扩展共享的数据' },
  { key: 'packs',     label: '扩展包',    group: 'system', kind: 'directory', value: '{RUNTIME}/Bot/dshqqbot/extension-packs', readonly: true, note: 'bnn-custom 等' },
]);

/**
 * 把 `{WS}` 占位符替换成真实工作区。
 *
 * @param {string} value
 * @param {string} workspace
 * @returns {string} 绝对路径
 */
export function resolveValue(value, workspace, runtime) {
  const ws = String(workspace || '');
  const rt = String(runtime || (ws ? ws + '/01-运行时' : ''));
  return String(value || '')
    .replace(/\{WS\}/g, ws)
    .replace(/\{RUNTIME\}/g, rt);
}

/**
 * 构建「功能 → 路径」清单（已解析占位符 + 存在性）。
 *
 * @param {string} workspace 工作区根
 * @param {object} [override] 用户覆盖 {key: value}
 * @returns {Array} [{key,label,group,kind,value,raw,exists,readonly,note,source}]
 */
export function buildMap(workspace, override = {}, runtime) {
  const ws = String(workspace || '');
  // 运行时根：分区布局是 {ws}/01-运行时；老布局是 {ws}
  const rt = String(runtime || '').trim() || (existsSync(ws + '/01-运行时/Bot') ? ws + '/01-运行时' : ws);
  return DEFAULT_MAP.map((def) => {
    const ov = String(override[def.key] ?? '').trim();
    const raw = ov || def.value;
    const resolved = resolveValue(raw, ws, rt);
    // 含未替换占位符（{gid}/{persona}）的不检查存在性
    const hasUnresolved = /\{[a-z]+\}/i.test(resolved);
    const exists = !hasUnresolved && resolved ? existsSync(resolved) : null;
    return {
      key: def.key,
      label: def.label,
      group: def.group,
      kind: def.kind,
      value: resolved,
      raw,
      exists,
      readonly: def.readonly === true,
      note: def.note || '',
      source: ov ? 'config' : 'default',
    };
  });
}

export default { GROUPS, DEFAULT_MAP, buildMap, resolveValue };
