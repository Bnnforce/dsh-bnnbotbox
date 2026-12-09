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
        // ★ 2026-12-09：旧分区布局（0X-xxx 目录）⇒ 工作区在再上一层；
        //   新布局（Bot 直接挂在 ws 下）⇒ runtimeRoot 就是工作区。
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

  // ★★ 2026-12-09 工作区重构：改为「大分类」布局
  //
  //   旧布局（已废弃）：{ws}/01-运行时/Bot + {ws}/03-文档 + {ws}/04-归档 …
  //   新布局（当前）   ：{ws}/Bot/          + {ws}/Bot/03-文档 + {ws}/Bot/04-归档 …
  //
  //   两种布局的差别不只是少一层：**原来 03/04/05/06 是平级散在 ws 下，
  //   现在全部收进 Bot/**。所以 docs/archive/output/tools 的推导必须跟着变。
  //
  //   这里做兼容：优先按新布局推，找不到再回退旧布局。
  //   （保留旧布局是因为可能还有别的机器没迁完，不能一改就崩。）
  const newBot = join(ws, 'Bot');
  const legacyBot = join(ws, '01-运行时', 'Bot');
  const bot = existsSync(newBot) ? newBot : (existsSync(legacyBot) ? legacyBot : newBot);
  const runtime = dirname(bot);   // Bot 的父目录（新布局 = ws；旧 = ws/01-运行时）

  // 子目录：新布局在 bot 下，旧布局在 ws 下
  const sub = (name) => {
    const inBot = join(bot, name);
    if (existsSync(inBot)) return inBot;
    const inWs = join(ws, name);
    if (existsSync(inWs)) return inWs;
    return inBot;   // 都不存在时给新布局路径（ensure 会建）
  };

  // ★ 2026-12-09 二次重构：顶层改为「大分类」
  //   Bot/ 运行必需 · bot开发/ 文档维护 · 资料/ · 临时工具/ · 导出文件/
  const sub2 = (...names) => {
    for (const n of names) {
      for (const base of [join(ws, 'bot开发'), ws, bot]) {
        const p = join(base, n);
        if (existsSync(p)) return p;
      }
    }
    return join(ws, 'bot开发', names[0]);
  };

  const dataRoot = join(bot, 'dshqqbot');
  const persona = join(bot, '人格');
  return {
    workspace: ws,
    runtime,
    bot,
    dataRoot,
    persona,
    extData: join(dataRoot, '.qqbot-extensions', 'data'),
    docs: sub2('文档', '03-文档'),
    archive: sub2('归档', '04-归档'),
    output: sub2('导出文件', '05-输出'),
    tools: sub2('临时工具', '06-工具'),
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
  /** 跨进程路径快照（供状态中心等独立进程读）。 */
  const snapshotFile = stateDir ? join(stateDir, 'paths.snapshot.json') : '';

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

    // ★★ 2026-12-09：发布「跨进程快照」 —— 统一的路径真相
    //
    //   问题：状态中心 / 修复器是**独立插件进程**，拿不到主插件的 globalThis 桥。
    //   结果同一台机器有 7 套各自推导的路径（实测 29 处旧路径引用）。
    //
    //   现在：主插件每次算完就落一份扁平快照，别的进程直接读它。
    //   改一处（paths.snapshot.json 或 UI）⇒ 全局生效。
    publishSnapshot(baseMap, ws);

    return baseMap;
  }

  /**
   * 把路径表落成扁平快照，供其它进程读取。
   *
   * 幂等 + 节流：同一份内容 5 秒内不重写（getTable 可能被高频调用）。
   * @param {Array} table
   * @param {string} ws
   */
  function publishSnapshot(table, ws) {
    if (!stateDir) return;
    try {
      const out = { generatedAt: Date.now(), workspace: ws };
      for (const row of table || []) {
        const v = String(row.value ?? '');
        // 含未替换占位符（{gid}/{persona}）的不写 —— 那不是确定路径
        if (!v || /\{[a-z]+\}/i.test(v)) continue;
        out[row.key] = v;
      }
      const body = JSON.stringify(out, null, 2) + '\n';
      // 节流：内容没变就不写
      try {
        const cur = readFileSync(snapshotFile, 'utf8');
        if (cur === body) return;
      } catch { /* 首次写 */ }
      mkdirSync(dirname(snapshotFile), { recursive: true });
      writeFileSync(snapshotFile, body, 'utf8');
    } catch { /* 快照失败不影响主流程 */ }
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
