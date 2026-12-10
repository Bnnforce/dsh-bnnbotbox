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
/**
 * 本插件依赖的宿主服务。
 *
 * ★★ 2026-12-08 加 `sessionController`：
 *
 *   目的：给扩展包（bnn-custom）提供「不占用群聊会话的后台任务」能力
 *   （对应 PR zaofan-make/dsh-qqbot#131 的 `caps.runDetached`）。
 *
 *   此前 `ctx.get('sessionController')` 恒 `undefined`，读 DSH 源码
 *   才明白原因（`dsh-cordis-host-runner/lib/index.js:627` 的 `denyRead`）：
 *
 *     沙箱 ctx 只暴露**声明过 inject** 的服务；
 *     未声明的会抛 "service X is not injected. Declare it: inject: [...]"。
 *
 *   所以只要在这里声明，就能拿到 —— 不是权限问题，是**契约问题**。
 *
 *   ⚠️ 风险：若宿主版本没有这个服务，cordis 会**暂停本动态包**
 *   （这正是 inject 的设计目的：provider 消失时停掉依赖方，
 *   而不是让插件带着 `undefined` 静默降级）。
 *   当前宿主（1.13.48 + dsh-api-session-controller）确认有该服务名，
 *   探针会验证实际可用性；拿不到时 runDetached 返回 `unsupported`，
 *   扩展回落到 `wakeTo`。
 */
export const inject = ['systemPrompt', 'llm', 'tools', 'sessionController'];

/** 合并两套 Config schema（persona 在前，memory 挂子键）。 */
// 先 import 再导出：default 里要用到同一个绑定（re-export 在模块内不可见）
import { Config as ConfigSchema, resolveConfig as resolveConfigFn } from './config.js';
import { installSettingsRoute } from './settings-route.js';
import { createPathTable } from './path-table.js';
import { readLiveConfig } from './live-config.js';
// ★ 2026-12-08：探针落盘用（logger 输出没进任何可读文件，只能自己写）
//   ⚠️ **默认关闭**：只有设了 DSH_BNNBOTBOX_DEBUG=1 才真的写文件。
//   这些探针是排查「hooks 拿不到服务 / runtime-context 滤不掉」时加的取证手段，
//   留在代码里方便以后排查，但不该在正常运行中产生日志噪音。
import { appendFileSync as __fsAppend } from 'node:fs';
import { homedir as __probeHomedir } from 'node:os';
const __probeOn = process.env.DSH_BNNBOTBOX_DEBUG === '1';
const __probeAppend = (path, text) => {
  if (!__probeOn) return;
  try { __fsAppend(path, text); } catch { /* 探针失败绝不影响主流程 */ }
};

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
      // 2026-12-09: 记忆管理器的写前备份目录
      memoryBackupDir: (() => {
        try {
          const home = String(process.env.DSH_HOME ?? '').trim() || join(__probeHomedir(), '.dsh');
          return join(home, 'data', 'dsh-bnnbotbox', 'state', 'memory-backup');
        } catch { return ''; }
      })(),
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

  // ★ 2026-12-08 探针：apply 进入点（确认插件真的被加载、走到这里）
  try {
    __probeAppend(__probeHomedir() + '/.dsh/bnnbotbox-probe.log',
      JSON.stringify({ at: new Date().toISOString(), applyEnter: true }) + '\n');
  } catch { /* ignore */ }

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

  // ══════════════════════════════════════════════════════════════════════════
  // ★★ 2026-12-09：自治链路（从 dsh-bnnrealme 迁入）
  //
  //   原 dsh-bnnrealme 整个插件下线，但里面有**真正在产出**的部分：
  //     · 日报（实测 12-03 → 12-09 每天都有）
  //     · 自检（qqbot-preflight / check-release）
  //     · 上游升级检查（1.13.48 → 1.13.50）
  //     · 安全重启（preflight + 备份 + 重启）
  //
  //   空转的部分（自主编排 / 方向卡 / 造物 / 演化 / 维护）已整体删除，
  //   实测那些 82~184 次执行、零产出。
  //
  //   挂载失败绝不影响插件主功能 —— 自治链路是附加能力。
  // ══════════════════════════════════════════════════════════════════════════
  // ⚠️ apply() 不是 async，这里用 .then() 而不是 await
  // ★ 2026-12-09：加落盘探针（logger 不落文件，之前完全看不到成败）
  (() => {
    const dbg = (m) => {
      if (process.env.DSH_BNNBOTBOX_DEBUG !== '1') return;
      try { __probeAppend(__probeHomedir() + '/.dsh/bnnbotbox-probe.log', JSON.stringify({ at: new Date().toISOString(), autopilot: m }) + '\n'); } catch { /* ignore */ }
    };
    dbg('开始 import');
    import('./autopilot/main.mjs')
      .then((mod) => {
        dbg('import 成功, 导出: ' + Object.keys(mod).join(','));
        try {
          const r = mod.registerAutopilot({ ctx, logger, config: config.autopilot ?? {} });
          dbg('registerAutopilot 返回: ' + JSON.stringify(r));
        } catch (e) {
          dbg('registerAutopilot 抛错: ' + (e instanceof Error ? e.message : String(e)));
        }
      })
      .catch((e) => {
        dbg('import 失败: ' + (e instanceof Error ? e.message : String(e)));
        logger.warn?.('[bnnbotbox] 自治链路挂载失败（不影响主功能）: ' + (e instanceof Error ? e.message : String(e)));
      });
  })();

  // ══════════════════════════════════════════════════════════════════════════
  // ★★ 2026-12-08（主人要求）：「上下文注入除了人格之外全部干掉」
  //
  // ── 被干掉的是什么 ────────────────────────────────────────────────────────
  //
  //   DSH 每次请求都会注入一组 `runtime-context` 快照（截图里那几行）：
  //
  //     · AGENTS.md        —— 工作区开发规范（**给写代码的 agent 用的**）
  //     · runtime-context  —— 宿主自身运行时信息
  //     · skill-catalog    —— 技能目录
  //     · time-context     —— 当前时间
  //
  //   这些对「在 QQ 群里聊天的人格」是纯噪音：
  //     · AGENTS.md 讲的是「改文件要备份、提交前跑测试」—— 她聊天用不上，
  //       反而容易让她用开发者的口吻说话；
  //     · skill-catalog 列的技能她根本不会调；
  //     · time-context 与 qqbot 插件自己注入的时间**重复**。
  //
  //   ⚠️ 主人明确：**时间由 qqbot 插件提供**，所以 time-context 也可以去掉。
  //
  // ── 保留什么 ──────────────────────────────────────────────────────────────
  //
  //   只保留 **system prompt（人设）** 与 qqbot 插件自己注入的块
  //   （qqbot:group-rules / qqbot:self-memo 等，那些带 `source.kind` 前缀）。
  //
  // ── 怎么识别"该扔掉的那条" ────────────────────────────────────────────────
  //
  //   DSH 把 runtime-context 包成一条 **user message**，source.kind = 'runtime-context'，
  //   内容形如 `<system-reminder>...The following information describes your current session...</system-reminder>`。
  //   （见 dsh-agent-loop/lib/index.js:212 的 SOURCE 常量与 :342 的正文模板）
  //
  //   所以按 `source.kind === 'runtime-context'` 精确剔除即可 —— 
  //   **不会误伤** qqbot 的那些块（它们的 kind 各有前缀）。
  // ══════════════════════════════════════════════════════════════════════════
  try {
    // ★ 2026-12-08 探针：先确认钩子到底被调没被调（前面静默失败过）
    let __preStepCalls = 0;
    const __probe = (msg) => {
      try {
        const home6 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
        __probeAppend(home6 + '/bnnbotbox-probe.log',
          JSON.stringify({ at: new Date().toISOString(), preStep: msg }) + '\n');
      } catch { /* ignore */ }
    };
    __probe('挂载尝试: ctx.on 类型=' + typeof ctx.on);

    // ══════════════════════════════════════════════════════════════════════
    // ★★ 2026-12-08 正解：用框架自己的开关，而不是拦消息
    //
    // ── 为什么换方案 ──────────────────────────────────────────────────────
    //
    //   原方案是在 `agent/pre-step` 里过滤 `source.kind`。实测**部分失败**：
    //     ✅ runtime-context（AGENTS.md / skill-catalog）—— 剔掉了
    //     ❌ time-context —— 还在
    //
    //   追源码发现 `time-context` 不是一条独立消息，而是 systemPrompt 的
    //   **runtime context section**（dsh-system-prompt/lib/index.js 里
    //   `runtimeContextSuppressors` 管的就是它）。它在 pre-step 之前就
    //   进了 assemble 结果，拦消息只能拦一半。
    //
    // ── 正解 ──────────────────────────────────────────────────────────────
    //
    //   `SystemPrompt` 服务提供公开方法：
    //
    //     suppressRuntimeContext()  // 见 dsh-system-prompt/lib/index.js:291
    //
    //   调一次 = 本 fiber 作用域内**不再生成**任何 runtime context
    //   （含 time-context / 环境信息 / skill-catalog），
    //   而且它用 `layers.effect` 注册 —— 插件卸载时自动还原，不用手工清理。
    //
    //   这比过滤消息干净：
    //     · 内容根本不生成 ⇒ 不占 token（过滤是生成了再删，token 照算）
    //     · 不依赖 pre-step 的注册顺序（那个顺序踩了半天）
    // ══════════════════════════════════════════════════════════════════════
    try {
      const sp = ctx.get?.('systemPrompt') ?? ctx.systemPrompt;
      const spInfo = {
        spType: typeof sp,
        hasSuppress: typeof sp?.suppressRuntimeContext,
        keys: sp && typeof sp === 'object' ? Object.keys(sp).slice(0, 8) : null,
      };
      try {
        const homeSp = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
        __probeAppend(homeSp + '/bnnbotbox-probe.log',
          JSON.stringify({ at: new Date().toISOString(), suppressProbe: spInfo }) + '\n');
      } catch { /* ignore */ }
      if (sp && typeof sp.suppressRuntimeContext === 'function') {
        try {
          sp.suppressRuntimeContext();
          try {
            const homeSp2 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
            __probeAppend(homeSp2 + '/bnnbotbox-probe.log',
              JSON.stringify({ at: new Date().toISOString(), suppressProbe: 'called-ok' }) + '\n');
          } catch { /* ignore */ }
          logger.info?.('[bnnbotbox] 已关闭 runtime context');
        } catch (e2) {
          try {
            const h3 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
            __probeAppend(h3 + '/bnnbotbox-probe.log',
              JSON.stringify({ at: new Date().toISOString(), suppressProbe: 'call-threw: ' + String(e2?.message ?? e2) }) + '\n');
          } catch { /* ignore */ }
        }
      } else {
        logger.warn?.('[bnnbotbox] systemPrompt.suppressRuntimeContext 不可用');
      }
    } catch (e) {
      logger.warn?.('[bnnbotbox] 关闭 runtime context 失败: ' + (e instanceof Error ? e.message : String(e)));
    }

    // ── 兜底：仍然保留 kind 过滤（拦 qqbot 的自有块与漏网之鱼）──────────────
    ctx.on?.('agent/pre-step', async (payload, next) => {
      __preStepCalls += 1;
      if (__preStepCalls <= 3) __probe('第' + __preStepCalls + '次被调用');
      const decision = await next();
      // ★ 关键探针：next() 之后 msgs 里到底有哪些 source.kind
      try {
        if (__preStepCalls <= 3) {
          const ms = Array.isArray(decision?.messages) ? decision.messages : [];
          const ks = ms.map((m) => String(m?.source?.kind ?? '?'));
          __probe('next后 kind 列表(' + ms.length + '条): ' + ks.join(','));
        }
      } catch { /* ignore */ }
      try {
        if (decision?.kind === 'reject') return decision;
        const msgs = Array.isArray(decision?.messages) ? decision.messages : [];
        if (!msgs.length) return decision;

        // ★ 2026-12-08 补充：`time-context` 是**独立注入源**（source.kind 不同），
        //   不在 runtime-context 那个包里 —— 实测会话里仍有它。
        //   主人明确「时间由 qqbot 插件提供」，所以这个也一并剔除。
        //
        // ★★ 2026-12-08 追加：`qqbot:self-memo`（AI 自己的备忘）也去掉。
        //
        //   主人的判断：「这个备忘录有啥用啊，没有必要，直接踹了」。
        //   实测数据佐证：猫群 17 条备忘，最老一条是 **43 天前**的
        //   「聊过黑潮爆破方案码…现问AI电车难题」—— 那个「现」字在 43 天后是误导。
        //   上游 `memoForInject()` 只按条数截断（默认 20 条），**完全不看时间**，
        //   所以陈旧内容会一直跟着走，且占 token。
        //
        //   上游没有开关能关它（session-manager 里是无条件注入），所以在这里过滤。
        //
        //   ⚠️ 只过滤 `qqbot:self-memo`，**不动** `qqbot:group-rules`（人格守则）。
        //
        // ★★ 2026-12-09 追加：`qqbot:people-memo`（群友小传）也加进来。
        //
        //   背景：小传 2026-12-08 曾整个禁用（原因和 self-memo 一模一样 ——
        //   上游 `recallLines()` 只按条数截断、**完全不看条目日期**，
        //   实测 43 天前的「近期在改 XX」被当成现状每轮注入）。
        //
        //   当天（2026-12-09）主人要求拉回来。恢复方案是**带时效分层**的：
        //   超 `maxAgeDays` 丢弃、近期加「N 天前」前缀 —— 由 bnn-custom 的
        //   `hooks/people-memo-inject.mjs` 负责，它自己注入 `qqbot:people-memo-ext`。
        //
        //   所以这里要**扔掉上游那一份不看时间的**（kind 仍是 `qqbot:people-memo`），
        //   留下扩展自己那份。两道保险都留着：
        //     · 本文件这层：上游若哪天改了注入时机/条件，这里照样兜住
        //     · people-memo-inject 那层：在 pre-step 里主动摘（不依赖本扩展是否装载）
        //   ⚠️ 不要顺手把 `people-memo-ext` 也加进来 —— 那个是**新写的、看时间的**。
        const DROP_KINDS = new Set(['runtime-context', 'time-context', 'qqbot:self-memo', 'qqbot:people-memo']);
        const kept = msgs.filter((m) => {
          const kind = String(m?.source?.kind ?? '');
          // 只扔 DSH 自己那套运行时快照；其它（含 qqbot:*、人格）原样保留
          return !DROP_KINDS.has(kind);
        });
        if (kept.length === msgs.length) return decision;   // 没扔东西就别改，省一次数组拷贝
        logger.info?.(`[bnnbotbox] 已剔除 runtime-context 注入（${msgs.length} → ${kept.length} 条）`);
        return { ...decision, messages: kept };
      } catch (e) {
        logger.warn?.('[bnnbotbox] 剔除 runtime-context 失败（已忽略，不影响对话）: '
          + (e instanceof Error ? e.message : String(e)));
        return decision;
      }
    }, { prepend: true });
    logger.info?.('[bnnbotbox] 已挂载 runtime-context 过滤器（prepend，链首）');
  } catch (e) {
    logger.warn?.('[bnnbotbox] runtime-context 过滤器挂载失败: ' + (e instanceof Error ? e.message : String(e)));
  }

  // ── ★ 2026-12-07：把 llm 服务写进全局桥，供扩展包（bnn-custom）复用 ──────
  //   背景：扩展 hook 的 ctx 是 qqbot 插件的子 ctx，其 fiber 树里没有 llm
  //   （llm 由 dsh-llm 在另一条分支提供）⇒ ctx.get('llm') 抛
  //   "cannot get property llm without inject" ⇒ 日记/编年史永远拿不到 LLM。
  //   本插件 inject 里声明了 'llm'，能拿到真服务，把它挂到 globalThis 桥。
  try {
    const KEY = Symbol.for('bnnbotbox.llm.v1');
    // ★★ 2026-12-08：拆开探针 —— 原来 `ctx.llm ?? ctx.get?.('llm')` 一个表达式看不出来哪边空
    let _p1 = 'n/a', _p2 = 'n/a';
    try { _p1 = ctx.llm ? typeof ctx.llm : 'undefined'; } catch (e) { _p1 = 'throw:' + String(e?.message ?? e).slice(0, 60); }
    try { const g = ctx.get?.('llm'); _p2 = g ? typeof g : 'undefined'; } catch (e) { _p2 = 'throw:' + String(e?.message ?? e).slice(0, 60); }
    try {
      const home4 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
      __probeAppend(home4 + '/bnnbotbox-probe.log',
        JSON.stringify({ at: new Date().toISOString(), llmProbe: { ctxLlm: _p1, ctxGetLlm: _p2 } }) + '\n');
    } catch { /* ignore */ }

    // ══════════════════════════════════════════════════════════════════
    // ★★ 2026-12-10 修（日记连续一个月 no-llm 的真根因）：改成**惰性 getter**
    //
    //   原实现是「apply 时取一次 ctx.llm，取到就挂、取不到就不挂」。
    //   问题：**apply 时机早于 dsh-llm 提供 service**（两条 fiber 分支的装载顺序不保证）。
    //   实测证据链：
    //     · 12-08 探针 llmProbe={ctxLlm:"object"} → 那天挂上了，编年史 narrative 三次成功
    //     · 12-09 起日记 diag 全部 `bridge=absent`，编年史 narrative 也再没成功过
    //     · 同一进程里 bnnbotbox 的其它任务（memory-callback/life-stream）都正常
    //     ⇒ 插件在跑，只是它 apply 那一刻 llm 还没就绪，于是**永久性**没挂桥。
    //
    //   修法：挂一个**带 getter 的对象**，每次读取时现取。装载顺序不再重要，
    //   热重载换了 llm 实例也自动跟随（getter 每次读 ctx 的最新值）。
    //   外部契约不变：仍然是 globalThis[Symbol.for('bnnbotbox.llm.v1')].llm。
    // ══════════════════════════════════════════════════════════════════
    const resolveLlm = () => {
      try {
        const s = ctx.llm ?? ctx.get?.('llm') ?? null;
        return (s && typeof s.stream === 'function') ? s : null;
      } catch { return null; }
    };
    const eager = resolveLlm();
    const bridgeObj = {
      get llm() { return resolveLlm(); },
      at: Date.now(),
    };
    globalThis[KEY] = bridgeObj;
    if (eager) {
      logger.info?.('[bnnbotbox] llm 服务已挂到全局桥（扩展包可用）');
    } else {
      // 不再报"未挂桥"—— 桥挂着，只是当下还没服务；等 llm 就绪后 getter 自动生效。
      logger.info?.('[bnnbotbox] llm 桥已挂（惰性），apply 时 llm 尚未就绪，等调用时现取');
    }
  } catch (e) {
    logger.warn?.(`[bnnbotbox] llm 桥写入失败（扩展包将拿不到 llm）: ${e instanceof Error ? e.message : String(e)}`);
  }

  // ★★ 2026-12-08 三探：llm 桥到底挂上没有？
  //   症状：日记 diag 一直报「no-llm ctx 存在但拿不到 llm 服务」。
  //   svcOf 的桥读法用 Symbol.for('bnnbotbox.llm.v1')，与上面挂的是同一个 key。
  //   所以要么没挂上，要么挂的不是真服务。落盘取证，别靠 logger。
  try {
    const KEY2 = Symbol.for('bnnbotbox.llm.v1');
    const b = globalThis[KEY2];
    const rec = {
      bridged: Boolean(b),
      hasLlm: Boolean(b?.llm),
      hasStream: typeof b?.llm?.stream,
      at: b?.at ? new Date(b.at).toISOString() : null,
      // 进一步：svcOf 在 hooks 里的 ctx 到底能不能取到
      ctxHasGet: typeof ctx?.get,
    };
    const home3 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
    __probeAppend(home3 + '/bnnbotbox-probe.log',
      JSON.stringify({ at: new Date().toISOString(), llmBridge: rec }) + '\n');
  } catch { /* ignore */ }

  // ═══════════════════════════════════════════════════════════════════════
  // ★★ 2026-12-08：把 sessionController 也挂到全局桥
  //
  //   用途：扩展包（bnn-custom）要「不占用群聊会话地跑后台任务」——
  //   写日记/写群史/自主维护这类产出型的活，不该跟群友聊天抢同一条会话。
  //
  //   为什么能拿到：本插件 inject 里已声明 'sessionController'。
  //   为什么扩展拿不到：扩展是 hook，**没有 inject 概念**，
  //   只能通过 caps 或全局桥。caps 层要靠上游加能力（PR #131），
  //   所以插件先挂桥，扩展直接读。
  //
  //   与 llm 桥同款做法（每次启动覆盖，不冻结）。
  //   拿不到就跳过 —— 扩展会自动回落 wakeTo，不影响现有功能。
  try {
    const SC_KEY = Symbol.for('bnnbotbox.sessionController.v1');
    const sc = ctx.get?.('sessionController') ?? null;
    if (sc && typeof sc.createSession === 'function') {
      globalThis[SC_KEY] = { sc, at: Date.now() };
      logger.info?.('[bnnbotbox] sessionController 已挂到全局桥（后台任务可用）');
    } else {
      logger.warn?.('[bnnbotbox] sessionController 不可用，未挂桥（后台任务回落到 wakeTo）');
    }
  } catch (e) {
    logger.warn?.(`[bnnbotbox] sessionController 桥写入失败: ${e instanceof Error ? e.message : String(e)}`);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ★★ 2026-12-08 探针：扩展 hook 能不能拿到 sessionController
  //
  //   为什么要探：主人要求「造物/维护开子会话跑，别占用群聊会话」。
  //   而建子会话只能靠宿主 sessionController.create()（tools/session_create.mjs 里验证过）。
  //
  //   难点：hooks 拿到的 env.ctx 是 qqbot 子 fiber，跨 fiber 取服务会抛
  //   "cannot get property X without inject"。本插件 inject 里目前**没有**
  //   sessionController ⇒ 大概率拿不到。
  //
  //   本段**只探测、不改 inject、不挂桥** —— 先拿到事实再决定要不要动 inject。
  //   （因为 inject 加错会让插件直接起不来，风险比 llm 桥大。）
  // ═══════════════════════════════════════════════════════════════════════
  try {
    const probeSvc = (k) => {
      try { return ctx.get?.(k); } catch (e) { return { __err: String(e?.message ?? e) }; }
    };
    const report = {};
    for (const k of ['sessionController', 'workspaceRegistry', 'sessions', 'agents']) {
      const v = probeSvc(k);
      report[k] = v?.__err ? ('ERR: ' + v.__err) : (v ? 'OK(' + typeof v + ')'
        + (typeof v.create === 'function' ? '+create' : '')
        + (typeof v.list === 'function' ? '+list' : '') : 'undefined');
    }

    // ★★ 2026-12-08 二探：sessions 是唯一能拿到的，要弄清它到底能干什么。
    //
    //   ⚠️ **只读、不调 create** —— create 有副作用（会真的建会话），
    //   所以先只枚举它暴露的方法名和形态，确认 API 再决定怎么用。
    try {
      const s = probeSvc('sessions');
      if (s && typeof s === 'object') {
        const methods = [];
        let proto = s;
        for (let i = 0; i < 4 && proto; i += 1) {
          for (const n of Object.getOwnPropertyNames(proto)) {
            if (n === 'constructor') continue;
            let t = '?';
            try { t = typeof s[n]; } catch { t = 'throw'; }
            methods.push(n + ':' + t);
          }
          proto = Object.getPrototypeOf(proto);
        }
        // ★ 2026-12-08 结论（读 DSH 源码 dsh-session/lib/index.js:1853 确认）：
        //   sessions.create(id, options) 只建 **Session 对象 + header**，并 enter/announce，
        //   **不建 Agent**。能思考、能执行的是 Agent，那要 sessionController.composeAgent +
        //   createMinted 才造得出来（dsh-api-session-controller/lib/index.js:229）。
        //   ⇒ hooks 里拿不到 sessionController 时，这条路走不通。
        report.__verdict = 'sessions.create 只能建空 Session（无 Agent），不能替代 sessionController';
        report.__sessions = [...new Set(methods)].slice(0, 40);
        // ⚠️ apply() 不是 async，这里**不能 await**。
        //   用 then 异步补写（探针文件是 append，晚一点写没关系）。
        try {
          if (typeof s.list === 'function') {
            Promise.resolve()
              .then(() => s.list())
              .then((l) => {
                const line = JSON.stringify({
                  at: new Date().toISOString(),
                  sessionsList: Array.isArray(l)
                    ? { isArray: true, len: l.length, sample: l[0] ? Object.keys(l[0]).slice(0, 10) : null }
                    : { isArray: false, type: typeof l, keys: l && typeof l === 'object' ? Object.keys(l).slice(0, 10) : null },
                }) + '\n';
                const home2 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
                __probeAppend(home2 + '/bnnbotbox-probe.log', line);
              })
              .catch((e) => {
                const home2 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
                __probeAppend(home2 + '/bnnbotbox-probe.log',
                  JSON.stringify({ at: new Date().toISOString(), sessionsListError: String(e?.message ?? e).slice(0, 120) }) + '\n');
              });
          }
        } catch { /* ignore */ }
      }
    } catch (e) {
      report.__sessions = 'probe-fail: ' + String(e?.message ?? e).slice(0, 80);
    }
    // ★★ 2026-12-08 四探：sessionController 到底能不能拿到？
    //   已知：ctx.get('sessionController') 在插件 apply() 里返回 undefined。
    //   但 tools 环境能用 ctx.root.get()，所以试试 root / 深层路径。
    //   这一步是为 PR #131 的第二步（real 实现）铺路。
    try {
      const tries = [
        ['ctx.get', () => ctx.get?.('sessionController')],
        ['ctx.root.get', () => ctx.root?.get?.('sessionController')],
        ['ctx.kernel.get', () => ctx.kernel?.get?.('sessionController')],
        ['ctx.caps.kernel.get', () => ctx.caps?.kernel?.get?.('sessionController')],
        ['ctx.fiber.root.get', () => ctx.fiber?.root?.get?.('sessionController')],
      ];
      const scProbe = {};
      for (const [name, fn] of tries) {
        try {
          const v = fn();
          scProbe[name] = v
            ? ('OK:' + (typeof v.createSession === 'function' ? 'createSession' : typeof v))
            : 'undefined';
          // ★ 拿到对象的那个，把它的方法名全列出来 —— 决定 runDetached 怎么实现
          if (v && typeof v === 'object' && !scProbe.__scMethods) {
            const ms = [];
            let p2 = v;
            for (let i = 0; i < 3 && p2; i += 1) {
              for (const n of Object.getOwnPropertyNames(p2)) {
                if (n === 'constructor') continue;
                try { ms.push(n + ':' + typeof v[n]); } catch { ms.push(n + ':throw'); }
              }
              p2 = Object.getPrototypeOf(p2);
            }
            scProbe.__scMethods = [...new Set(ms)].slice(0, 40);
          }
        } catch (e) {
          scProbe[name] = 'ERR:' + String(e?.message ?? e).slice(0, 50);
        }
      }
      // 顺带列出 ctx.root 上能看到哪些服务名
      try {
        const keys = Object.keys(ctx.root ?? {}).filter((k) => !k.startsWith('_') && !k.startsWith('$')).slice(0, 30);
        scProbe.__rootKeys = keys;
      } catch { scProbe.__rootKeys = 'n/a'; }

      // ★★ 2026-12-08 五探：上一轮发现 ctx.root 上有 `registry`，那可能就是服务注册表。
      //   逐个探它的形态，以及能不能按名字取到 sessionController。
      try {
        const reg = ctx.root?.registry;
        if (reg) {
          const regInfo = { type: typeof reg };
          // ① registry 上有哪些方法
          try {
            const ms = [];
            let p = reg;
            for (let i = 0; i < 3 && p; i += 1) {
              for (const n of Object.getOwnPropertyNames(p)) {
                if (n === 'constructor') continue;
                try { ms.push(n + ':' + typeof reg[n]); } catch { ms.push(n + ':throw'); }
              }
              p = Object.getPrototypeOf(p);
            }
            regInfo.methods = [...new Set(ms)].slice(0, 25);
          } catch { regInfo.methods = 'n/a'; }
          // ② 试着按名字取（几种常见 API）
          try { const v = reg.get?.('sessionController'); regInfo.get = v ? ('OK:' + typeof v) : 'undefined'; } catch (e) { regInfo.get = 'ERR:' + String(e?.message ?? e).slice(0, 40); }
          try { const v = reg.resolve?.('sessionController'); regInfo.resolve = v ? ('OK:' + typeof v) : 'undefined'; } catch (e) { regInfo.resolve = 'ERR:' + String(e?.message ?? e).slice(0, 40); }
          try { regInfo.hasHas = typeof reg.has; if (typeof reg.has === 'function') regInfo.has = String(reg.has('sessionController')); } catch { /* ignore */ }
          scProbe.__registry = regInfo;
        } else scProbe.__registry = 'absent';
      } catch (e) { scProbe.__registry = 'ERR:' + String(e?.message ?? e).slice(0, 50); }

      const home5 = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
      __probeAppend(home5 + '/bnnbotbox-probe.log',
        JSON.stringify({ at: new Date().toISOString(), sessionControllerProbe: scProbe }) + '\n');
    } catch { /* ignore */ }

    logger.info?.('[bnnbotbox] 会话服务探针: ' + JSON.stringify(report));
    // ★ 同时写文件 —— logger 输出没有落到任何可读文件里（实测找了 8 个 log 都没有），
    //   所以额外落盘一份，便于事后取证。
    try {
      const home = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
      __probeAppend(home + '/bnnbotbox-probe.log',
        JSON.stringify({ at: new Date().toISOString(), report }) + '\n');
    } catch { /* 写不了就算了，logger 那条还在 */ }
  } catch (e) {
    logger.warn?.('[bnnbotbox] 会话服务探针失败: ' + (e instanceof Error ? e.message : String(e)));
    try {
      const home = process.env.DSH_HOME || __probeHomedir() + '/.dsh';
      __probeAppend(home + '/bnnbotbox-probe.log',
        JSON.stringify({ at: new Date().toISOString(), error: String(e?.message ?? e) }) + '\n');
    } catch { /* ignore */ }
  }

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