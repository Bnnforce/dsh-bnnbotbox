/**
 * path-table — 路径表的单一真相源（2026-12-06）

 * ══════════════════════════════════════════════════════════════════════════
 * 设计

 *   路径分三层：
 *
 *     ① 自动推导（default）—— 从插件位置向上找，永远可用
 *     ② 用户配置（override）—— 存在 {stateDir}/paths.json 里
 *     ③ 环境变量（env）     —— 最高优先级，测试/多实例用

 *   getTable() 返回合并后的结果，并标注每条路径的 source。
 *   update(patch) 只写 override 层，不碰推导逻辑。
 *
 * ── 为什么需要这一层 ──────────────────────────────────────────────────────

 *   工作区重构后到处是「/sdcard/DSH/01-运行时/Bot/...」。
 *   如果每个模块自己拼，改一次目录就要全仓替换（实测 173 个文件）。
 *   有了 path-table，改目录 = 改一个 JSON，所有模块下次读就生效。

 * ── 落盘 ─────────────────────────────────────────────────────────────────

 *   {DSH_HOME}/data/dsh-bnnbotbox/state/paths.json
 *   内容形如：{ "workspace": "/sdcard/DSH", "dataRoot": "..." }
 *   只存**用户改过的**键，其余靠推导。
 * ══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buildMap, DEFAULT_MAP } from './path-map.js';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

/** 可改的键（与 paths-route.js 的 EDITABLE_KEYS 保持一致）。 */
/**
 * 可改的键 = 所有非 readonly 的功能键（从 DEFAULT_MAP 动态算，不再写死）。
 */
const EDITABLE = new Set(
  DEFAULT_MAP.filter((x) => x.readonly !== true).map((x) => x.key),
);

/**
 * 从插件位置推导默认路径。
 *
 * 插件在 {DSH_HOME}/plugins/dsh-bnnbotbox/lib/ 下，
 * 但**工作区不在那儿** —— 工作区要从 qqbot 配置或已知位置找。
 */
function detectWorkspace() {
  // ① 环境变量
  const envWs = String(process.env.BNN_WS_ROOT || '').trim();
  if (envWs) return { value: resolve(envWs), source: 'env' };

  // ② 从 qqbot 配置找（dataRoot 里有 Bot/dshqqbot 就是工作区）
  try {
    const cfgDir = join(process.env.DSH_HOME || '', 'qqbot-settings', 'web');
    for (const f of fsMod.readdirSync(cfgDir)) {
      if (!f.endsWith('.json') || f.includes('writer')) continue;
      const j = JSON.parse(readFileSync(join(cfgDir, f), 'utf8'));
      const dr = String(j?.dataRoot || '');
      if (!dr) continue;
      // dr 形如 {WS}/01-运行时/Bot/dshqqbot 或 {WS}/Bot/dshqqbot
      // 工作区 = 含 Bot 的那一级的**父级的父级**（分区布局）或**父级**（老布局）
      const idx = dr.lastIndexOf('/Bot/');
      if (idx > 0) {
        const runtimeRoot = dr.slice(0, idx);          // {WS}/01-运行时 或 {WS}
        // 分区布局：运行时根叫 0X-xxx ⇒ 工作区是再上一层
        if (/\/0\d-/.test(runtimeRoot)) return { value: dirname(runtimeRoot), source: 'detected' };
        return { value: runtimeRoot, source: 'detected' };
      }
      if (dr.endsWith('/Bot')) {
        const runtimeRoot = dirname(dr);
        if (/\/0\d-/.test(runtimeRoot)) return { value: dirname(runtimeRoot), source: 'detected' };
        return { value: runtimeRoot, source: 'detected' };
      }
    }
  } catch { /* ignore */ }

  // ③ 常见位置兜底
  for (const cand of ['/sdcard/DSH', '/storage/emulated/0/DSH']) {
    if (existsSync(join(cand, '01-运行时', 'Bot')) || existsSync(join(cand, 'Bot'))) {
      return { value: cand, source: 'detected' };
    }
  }
  return { value: '/sdcard/DSH', source: 'fallback' };
}

import * as fsMod from 'node:fs';

/**
 * 从工作区推导全部路径。
 */
function deriveAll(workspace) {
  const ws = resolve(workspace);
  // 运行时根：分区布局是 {ws}/01-运行时；老布局是 {ws}
  const runtimeCand = join(ws, '01-运行时');
  const runtime = existsSync(join(runtimeCand, 'Bot')) ? runtimeCand : ws;
  const bot = join(runtime, 'Bot');
  const dataRoot = join(bot, 'dshqqbot');
  const persona = join(bot, '人格');
  return {
    workspace: ws,
    runtime,
    bot,
    dataRoot,
    persona,
    extData: join(dataRoot, '.qqbot-extensions', 'data'),
    docs: join(ws, '03-文档'),
    archive: join(ws, '04-归档'),
    output: join(ws, '05-输出'),
    tools: join(ws, '06-工具'),
    tasks: join(bot, '任务中心'),
    events: join(bot, '事件库'),
    cards: join(persona, '角色卡'),
    rules: join(persona, '规则'),
    facts: join(persona, '事实库'),
    slang: join(persona, '黑话本'),
  };
}

/**
 * 创建路径表管理器。
 *
 * @param {object} opts
 * @param {string} opts.stateDir 状态目录（paths.json 放这儿）
 * @param {object} [opts.logger]
 */
export function createPathTable(opts = {}) {
  const logger = opts.logger ?? console;
  const stateDir = String(opts.stateDir || '');
  const file = stateDir ? join(stateDir, 'paths.json') : '';

  /** 读用户配置。 */
  function readOverride() {
    if (!file) return {};
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      return j && typeof j === 'object' ? j : {};
    } catch { return {}; }
  }

  /**
   * ★ 2026-12-06 重写（按用户需求）：
   *
   *   旧版返回 {key: {value, source}} —— 以路径为主键。
   *   新版返回「功能 → 路径」的完整清单，带分组/类型/存在性/说明。
   *
   *   用户真正关心的是「人格卡在哪 → 任务中心在哪」，不是一串裸路径。
   */
  function getTable() {
    const override = readOverride();
    const detected = detectWorkspace();
    const ws = resolve(override.workspace || String(process.env.BNN_WS_ROOT || '').trim() || detected.value);

    // 先算出基础路径，再把 override 里的「功能键」合并进去
    const baseMap = buildMap(ws, override);

    // 附加：工作区本身的来源标注
    const workspaceEntry = baseMap.find((x) => x.key === 'workspace');
    if (workspaceEntry) workspaceEntry.source = detected.source;

    return baseMap;
  }

  /** 写用户在 UI 上改的键。 */
  function update(patch) {
    const cur = readOverride();
    let changed = 0;
    for (const [k, v] of Object.entries(patch || {})) {
      if (!EDITABLE.has(k)) continue;
      const s = String(v ?? '').trim();
      if (!s || !s.startsWith('/')) continue;
      cur[k] = s;
      changed++;
    }
    if (changed && file) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(cur, null, 2) + '\n', 'utf8');
      } catch (err) {
        logger?.warn?.('[path-table] 写配置失败: ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    return getTable();
  }

  /** 按当前配置建目录。 */
  function ensure(keys) {
    const table = getTable();
    const byKey = new Map(table.map((x) => [x.key, x]));
    const created = [];
    const existed = [];
    const skipped = [];
    for (const k of keys || []) {
      const item = byKey.get(String(k));
      if (!item) { skipped.push({ key: k, reason: 'unknown-key' }); continue; }
      const p = item.value;
      if (!p) { skipped.push({ key: k, reason: 'empty' }); continue; }
      // 含未替换占位符的（如 {gid}）不能建
      if (/\{[a-z]+\}/i.test(p)) { skipped.push({ key: k, reason: 'unresolved-placeholder' }); continue; }
      // 文件类型的只建父目录
      const target = item.kind === 'file' ? dirname(p) : p;
      if (existsSync(target)) { existed.push(target); continue; }
      try { mkdirSync(target, { recursive: true }); created.push(target); }
      catch { skipped.push({ key: k, reason: 'mkdir-failed' }); }
    }
    return { created, existed, skipped };
  }

  return { getTable, update, ensure, readOverride };
}

export default { createPathTable };
