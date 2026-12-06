/**
 * dsh-bnnbotbox — 主入口
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 这个包合并了原来的两个插件：
 *
 *   · dsh-anti-ai-persona v2.6.0  →  lib/persona/   人格本体
 *   · dsh-qq-memory        v0.1.4  →  lib/memory/    群记忆
 *
 * ── 为什么要合并 ───────────────────────────────────────────────────────────
 *
 *   1. **消除脆弱依赖**
 *      原来 qq-memory 用 `inject: ['persona']` 依赖 persona 服务。
 *      persona 未就绪时 qq-memory 的 fiber 一直是 PENDING（实测状态）。
 *      合并后是同一进程内的直接调用，不存在就绪时序问题。
 *
 *   2. **统一人物视图**
 *      persona 存「用户画像」（elysia/profiles/*.md），
 *      memory 存「人物卡」（group-memory/.../entities/people/*.md），
 *      两份内容都描述"这个人是谁"，分开维护有同步风险。
 *
 *   3. **部署简化**
 *      从装 2 个包变 1 个，配置从 2 处变 1 处。
 *
 * ── 加载顺序（重要）────────────────────────────────────────────────────────
 *
 *   persona 必须先 apply：
 *     · 它提供 PersonaService（session-map 持有者）
 *     · memory 要用它解析 scope（哪个群 → 哪个人格 → 哪份记忆）
 *
 *   但两者都是独立 apply，互不阻塞：
 *     · persona 失败 → memory 仍尝试运行（降级：scope 解析返回空）
 *     · 任一失败都不影响另一个（隔离 try-catch）
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { resolveQqbotDataRoot, resolveDataRoot, workspaceRootOf } from './shared/paths.js';
import { ensureDefaultPersona } from './shared/bootstrap-persona.js';

// 两个子模块
import * as personaModule from './persona/index.js';
import * as memoryModule from './memory/index.js';

export const name = 'bnnbotbox';

/**
 * 依赖声明。
 *
 * 注意：**不再需要 `persona`**——它现在是本包内部的模块，不是外部服务。
 * 只保留宿主提供的能力。
 */
export const inject = ['systemPrompt', 'llm', 'tools'];

/** 合并两套 Config schema（persona 在前，memory 挂子键）。 */
// 先 import 再导出：default 里要用到同一个绑定（re-export 在模块内不可见）
import { Config as ConfigSchema, resolveConfig as resolveConfigFn } from './config.js';
import { installSettingsRoute } from './settings-route.js';
import { createPathTable } from './path-table.js';
import { readLiveConfig } from './live-config.js';

/**
 * 解包 schemastery `.volatile()` 字段。
 *
 * 🔴 2026-11-26 修（P0，真机事故根因）：
 *   `qqbotDataRoot` / `dataRoot` 都是 `.volatile()` 字段，cordis 传进来的是
 *   **带 .get() 的包装对象**，不是字符串。直接传给 resolveQqbotDataRoot 时
 *   `String(包装对象)` → `"[object Object]"` ⇒ 数据根变成
 *   `.../plugins/dsh-bnnbotbox/[object Object]` ⇒
 *     ① 插件数据写进名为 `[object Object]` 的目录（实测 .dsh/workspaces/ 下真有这个目录）
 *     ② 扩展包从路径桥读到错路径 ⇒ 排行榜拿不到群成员 ⇒ 只显示自己
 *     ③ 日记/关系/观察报告等全部写到错误位置
 *
 *   这与 persona/config.js 里 unwrap 注释记载的 2026-11-06 P0 是同一类坑
 *   （那次是 resolveConfig 直接读属性拿到 {}，导致 reviewHour 变 NaN）。
 */
function unwrapVolatile(v) {
  if (v && typeof v === 'object' && typeof v.get === 'function') {
    try { return v.get(); } catch { return undefined; }
  }
  return v;
}

/** 配置 schema（宿主据此推导设置面板表单；必须同时在 default 导出里）。 */
export const Config = ConfigSchema;
/** 配置解析（合并 persona + memory）。 */
export const resolveConfig = resolveConfigFn;

/**
 * 插件入口。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} rawConfig
 */
/**
 * 本插件在任务中心注册的 run 键（用于 enabled=false 时主动摘除）。
 *
 * 为什么不「只不注册」就够了：
 *   任务配置在 `tasks.json`（人读人改），执行器在内存 registry 里（插件注册）。
 *   只不注册执行器 ⇒ 配置还在 ⇒ 任务中心每 tick 判定到期 ⇒ 每次都写一条
 *   `unknown-run` 跳过日志 ⇒ 纯烧 FUSE 写盘（实测一天几十条）。
 *   所以关掉时必须**主动把执行器从 registry 删掉**，让任务变成「明确不可用」。
 *
 * ⚠️ 与 lib/persona/maintenance-tasks.js 里的 tcRegister 键保持同步。
 */
/**
 * 设置面板是否已挂载（模块级，防重复注册）。
 *
 * 为什么需要：`installSettingsRoute` 内部的 `installed` 是**每次调用新建的局部变量**，
 * 两次调用会各自注册一遍路由 ⇒ webServer 抛 "duplicate exact route"。
 * 而 apply() 里现在有两条路径会调它（L1 关闭分支 + 正常分支），
 * 加上插件热重载会再跑一次 apply，所以必须在这里挡。
 */
let settingsRouteInstalled = false;

/** 幂等挂载设置面板。 */
function ensureSettingsRoute(ctx, rawConfig, logger) {
  if (settingsRouteInstalled) return;
  settingsRouteInstalled = true;
  try {
    // ★ 2026-12-06：路径表（Web UI 可编辑，落盘到 state/paths.json）
    const pathTable = createPathTable({
      logger,
      stateDir: (() => {
        try {
          const home = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh');
          return join(home, 'data', 'dsh-bnnbotbox', 'state');
        } catch { return ''; }
      })(),
    });

    installSettingsRoute(ctx, () => readLiveConfig(ctx, rawConfig, 'bnnbotbox', resolveConfigFn), logger, {
      // ★ 2026-12-06：路径管理器的数据源（Web UI 用）
      getPaths: () => pathTable.getTable(),
      setPaths: (patch) => pathTable.update(patch),
      ensurePaths: (keys) => pathTable.ensure(keys),
    });
  } catch (err) {
    settingsRouteInstalled = false;
    logger?.warn?.(`[bnnbotbox] 设置端点未安装（不影响功能）: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const PLUGIN_RUN_KEYS = Object.freeze([
  'guideline-refresh',
  'daily-review',
  'life-stream',
  'memory-callback',
  'r4-extract',
  'r4-heartbeat',
  'r4-own-time',
  'qq-memory-maintenance',
]);

/**
 * 把本插件的执行器从任务中心 registry 里摘掉（幂等，失败静默）。
 *
 * @param {object} logger
 * @returns {{removed:string[]}}
 */
function unregisterPluginTasks(logger) {
  const removed = [];
  try {
    const key = Symbol.for('dsh.taskcenter.registry.v1');
    const reg = globalThis[key];
    if (reg && typeof reg.delete === 'function') {
      for (const k of PLUGIN_RUN_KEYS) {
        try { if (reg.delete(k)) removed.push(k); } catch { /* 单个失败继续 */ }
      }
    }
  } catch { /* 拿不到 registry 就算了 */ }
  if (removed.length) {
    logger?.info?.(`[bnnbotbox] 已从任务中心摘除 ${removed.length} 个执行器：${removed.join(', ')}`);
  }
  return { removed };
}

export function apply(ctx, rawConfig) {
  const config = rawConfig ?? {};
  const logger = ctx.logger ?? {};

  // ══════════════════════════════════════════════════════════════════════════
  // ★★ 2026-12-03 · L1 功能总开关（按《插件开关规范》实现）
  //
  //   语义：`enabled: false` = **停掉一切业务**，只保留设置面板。
  //   面板必须留，否则关了就打不开（bnnrealme 踩过这个死锁）。
  //
  //   与 L0（DSH 客户端 `disabled`）的区别：
  //     · L0 = 整个插件卸载（面板也没了）—— 适合「插件有 bug 彻底停」
  //     · L1 = 业务全停、面板保留 —— 适合「暂时不想让它工作，但还要调配置」
  //
  //   详细规范：Bot/文档/开发手册/插件开关规范.md
  // ══════════════════════════════════════════════════════════════════════════
  const masterEnabled = unwrapVolatile(config.enabled) !== false;

  // ============================================================
  // 2026-12-05 - 设置面板**无条件挂载**（放在 enabled 判断之前）
  //
  //   官方规范（dsh-doc/references/ui-plugin.md）：
  //     一个包有两个组件 - index.js（宿主）+ client.js（UI）。
  //     index.js 的职责之一就是把 UI 要用的端点挂上。
  //
  //   必须放在这里，不能放进任何 if 分支里：
  //     DSH 的客户端模块加载器会跳过 entry.fiber === undefined 的条目。
  //     如果 apply() 提前 return，fiber 未建立 => 浏览器拿不到 UI =>
  //     面板消失，而**宿主端点却是 200**（只测端点会以为没问题）。
  // ============================================================
  ensureSettingsRoute(ctx, rawConfig, logger);

  if (!masterEnabled) {
    // ① 主动摘除任务中心执行器（否则任务空转刷 unknown-run）
    unregisterPluginTasks(logger);

    // ② 路径桥照写 —— 扩展包要靠它定位数据根，否则会自己瞎猜。
    //    这个必须在这里做：扩展包不依赖本插件的业务逻辑，但依赖数据根结论。
    try {
      const qqbotDataRootOff = resolveQqbotDataRoot({
        explicit: unwrapVolatile(config.qqbotDataRoot),
      });
      const dataRootOff = resolveDataRoot({
        explicit: unwrapVolatile(config.dataRoot),
      });
      const KEY = Symbol.for('bnnbotbox.paths.v1');
      if (!globalThis[KEY] || typeof globalThis[KEY] !== 'object') {
        globalThis[KEY] = Object.freeze({
          qqbotDataRoot: String(qqbotDataRootOff || ''),
          pluginDataRoot: String(dataRootOff || ''),
          at: Date.now(),
        });
      }
    } catch { /* ignore */ }

    // ⚠️ 设置面板**不在这里挂**。
    //
    //   ★ 2026-12-05 架构拆分（方案 B）：面板已移到独立包 `dsh-bnnbotbox-ui`。
    //
    //   原因：DSH 的客户端模块加载器会跳过 fiber 未建立的 entry ——
    //     // @deepseek-ai/dsh-client-modules/lib/index.js
    //     for (const entry of entries) {
    //       if (entry.fiber === void 0 || entry.disabled) continue;
    //     }
    //   enabled=false 时本插件提前 return ⇒ fiber 未建立 ⇒ 浏览器拿不到 UI。
    //   也就是说「关掉业务还能调配置」在原架构下**根本做不到**。
    //
    //   现在：业务开关只影响业务，面板由 dsh-bnnbotbox-ui 独立提供，永远在线。
    //   详细规范：Bot/文档/开发手册/插件开关规范.md
    logger.info?.('[bnnbotbox] L1 总开关关闭（enabled=false）：业务全部停止；设置面板由 dsh-bnnbotbox-ui 独立提供');
    // ⚠️ 什么都不返回（隐式 undefined）—— cordis 会把对象返回值当 effect 抛 TypeError
    return;
  }

  // ── 解析数据根（统一走 shared/paths，零硬编码）────────────────────────────
  const qqbotDataRoot = resolveQqbotDataRoot({
    explicit: unwrapVolatile(config.qqbotDataRoot),
  });
  const dataRoot = resolveDataRoot({
    explicit: unwrapVolatile(config.dataRoot),
  });

  logger.info?.(`[bnnbotbox] qqbot 数据根: ${qqbotDataRoot}`);
  logger.info?.(`[bnnbotbox] 插件数据根: ${dataRoot}`);

  // ── ★ 2026-11-25：把权威路径写进 globalThis 桥，供扩展包复用 ──────────────
  //   背景：扩展包（bnn-custom）有一套自己的 pack-paths.mjs 推导，插件这套
  //   shared/paths.js 的发现链更完整（读 settings / 向上查找 / 多候选）。
  //   两套并存会导致同一部署算出不同的根 ⇒ 数据分裂。
  //   现在插件把「权威结论」挂到全局，扩展包优先读它，读不到才回退自己推导。
  //   桥只写一次（幂等），不持有可变状态，纯数据。
  try {
    const KEY = Symbol.for('bnnbotbox.paths.v1');
    const prev = globalThis[KEY];
    if (!prev || typeof prev !== 'object') {
      globalThis[KEY] = Object.freeze({
        qqbotDataRoot: String(qqbotDataRoot || ''),
        pluginDataRoot: String(dataRoot || ''),
        at: Date.now(),
      });
    }
  } catch { /* 桥写入失败不影响启动 */ }

  // ── ⓪ 全新安装时铺一份最小人格（只在缺失时复制，绝不覆盖）──────────────────
  //   为什么在 persona 之前：catalogFor 要能立刻读到这张卡，否则她会"没有名字"。
  //   为什么不能省：空环境下 prompt 注入找不到角色卡，复盘记录也会挂到不存在的人格上。
  try {
    ensureDefaultPersona({ qqbotDataRoot, logger });
  } catch (err) {
    // 铺不上也只是"没有默认人格"，不影响启动
    logger.warn?.(`[bnnbotbox] 默认人格引导跳过: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── 生活素材目录推导（开源规范：不写死路径）──────────────────────────────
  //   结构：{WORKSPACE}/Bot/事件库/{morning,afternoon,evening,late_night}.md
  //   优先用配置/环境变量；都没给就从 qqbot 数据根反推。
  let eventsDir = String(config.eventsDir ?? '').trim();
  if (!eventsDir) {
    try {
      const ws = workspaceRootOf(qqbotDataRoot);
      eventsDir = `${ws}/Bot/事件库`;
    } catch {
      eventsDir = '';
    }
  }
  logger.info?.(`[bnnbotbox] 事件库目录: ${eventsDir || '(未配置，生活素材降级)'}`);

  // ── ① 先启动 persona（提供 PersonaService）────────────────────────────────
  let personaService = null;
  let personaApplyOk = false;
  try {
    const personaConfig = {
      ...config,
      qqbotDataRoot,
      dataRoot,
      // ★ 把推导好的事件库目录塞进 life_events，避免 r4 自己再去猜
      life_events: {
        ...(config.life_events ?? {}),
        events_dir: eventsDir,
      },
    };
    personaModule.apply(ctx, personaConfig);
    personaApplyOk = true;
    logger.info?.('[bnnbotbox] persona 模块已启动');
  } catch (err) {
    logger.warn?.(
      `[bnnbotbox] persona 模块启动失败（memory 将降级）: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 从 ctx 拿 PersonaService（persona 模块构造时会注册到 ctx）
  try {
    personaService = ctx.get?.('persona') ?? null;
  } catch {
    personaService = null;
  }
  if (!personaService) {
    logger.warn?.('[bnnbotbox] persona 服务不可用 → memory 的 scope 解析会返回空');
  }

  // ── ② 再启动 memory（依赖 persona 服务，但失败不阻塞）──────────────────────
  try {
    const memoryConfig = {
      ...(config.memory ?? config),
      qqbotDataRoot,
      // ★ 直接把 persona 服务实例传进去（不再依赖 inject 时序）
      personaService,
    };
    memoryModule.apply(ctx, memoryConfig);
    logger.info?.('[bnnbotbox] memory 模块已启动');
  } catch (err) {
    logger.warn?.(
      `[bnnbotbox] memory 模块启动失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ── ⑤ 设置面板端点（GET/POST /api/bnnbotbox/config）────────────────────
  //   设置面板是浏览器里跑的客户端页，改不了宿主配置，必须有一对端点。
  //   写路径走 configEditor.edit()，绝不自己读写 cordis.patch.yml。
  //   没有 webServer（纯 CLI/非 web profile）时静默跳过。
  //    内部用 ctx.inject(['webServer'], ...) 延迟挂载 —— 不能写成 ctx.get('webServer')，
  //    那个在未声明 inject 时会直接抛 cannot get property without inject（实测端点 404 的原因）。
  // ══════════════════════════════════════════════════════════════════════════
  // ★ 2026-12-03 修（真 bug，「保存成功但读回还是旧值」）：
  //
  //   旧实现：installSettingsRoute(ctx, () => resolveConfigFn(rawConfig ?? {}), logger)
  //   —— rawConfig 是 **apply() 那一刻的入参快照**。
  //   configEditor.edit() 把新值写进 cordis.patch.yml 后，rawConfig 不会更新
  //   ⇒ 面板 POST 成功（patch yml 里确实写进去了）但随后 GET 读回来的还是旧值
  //   ⇒ 表现就是「保存了没反应」「改了又变回去」。
  //
  //   实测证据：写 maintenanceEveryMs=10800000 → patch yml 第 450 行确实变成 10800000
  //   但 GET 读回 21600000（旧值）。
  //
  //   修法：优先从 configEditor 的当前条目读（它反映 patch yml 的最新状态），
  //   拿不到再回退 rawConfig（纯 CLI / 无 configEditor 时）。
  // ══════════════════════════════════════════════════════════════════════════
  // ★ 2026-12-05 架构拆分：设置面板不在这里挂。
  //   已移到独立包 dsh-bnnbotbox-ui —— 它不依赖本插件的生命周期，
  //   所以本插件开着关着都不影响面板可用性。
  //   详见 lib/index.js 的 L1 分支注释，或 Bot/文档/开发手册/插件开关规范.md。

  logger.info?.(`[bnnbotbox] 启动完成（persona=${personaApplyOk ? 'ok' : 'fail'}）`);
}

/*
 * ⚠️ default 导出里必须带 Config（2026-11-24 修）。
 *
 * DSH 的 Loader.unwrapExports() 是这么取的：
 *     exports = exports.default ?? exports;
 * 也就是说**只要模块有 default 导出，就只用 default**，named 导出一律不看。
 * 我们原来 default 只有 { name, inject, apply }，于是宿主：
 *     configOf(plugin) → Reflect.get(plugin, 'Config') → undefined
 *   ⇒ 设置面板拿不到 schema，该条目状态变成 absent（无法在界面上配置）。
 * 把 Config / resolveConfig 一起放进 default 后，状态才会是 schema。
 */
export default { name, inject, Config: ConfigSchema, resolveConfig: resolveConfigFn, apply };