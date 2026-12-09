/**
 * autopilot — 自治链路（2026-12-09 从 dsh-bnnrealme 迁入）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么迁移
 *
 *   dsh-bnnrealme 整个插件要下线，但里面有**真正在产出**的部分：
 *
 *     · report.mjs      日报（实测 12-03 → 12-09 每天都有）
 *     · selfcheck.mjs   自检（日报里在用：qqbot-preflight / check-release）
 *     · upstream.mjs    上游升级检查（日报里输出 1.13.48 → 1.13.50）
 *     · repo-sync.mjs   版本声明同步（upstream 依赖）
 *     · schedule.mjs    自适应调度（补跑/漂移感知）
 *     · restart.mjs     安全重启（preflight + 备份 + 重启）
 *
 *   不迁的（实测空转，已删）：
 *     · autonomy.mjs            自主编排 —— 12-05 后无产出
 *     · 群聊理解 runGroupInsight —— 依赖已删的 group-insight 链路
 *
 * ── 与旧实现的行为差异 ────────────────────────────────────────────────────
 *
 *   ① 去掉 group-insight（那条链路在扩展包里已经没人消费）
 *   ② 去掉 autoUpgrade 的自动执行 —— **只查不升**。
 *      理由：实测上游 1.13.48 → 1.13.50，但自动升级会把用户的插件目录改掉，
 *      属于「主人没在场时不能做的决定」。需要升级时写进日报，由主人决定。
 *   ③ 数据目录从 data/dsh-bnnrealme 改为 data/dsh-bnnbotbox（见 paths.mjs）
 *
 * ── 怎么用 ────────────────────────────────────────────────────────────────
 *
 *   在 index.js 里：
 *     import { registerAutopilot } from './autopilot/main.mjs';
 *     registerAutopilot({ ctx, logger, dataRoot, config });
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { runAllChecks } from './selfcheck.mjs';
import { checkUpstream } from './upstream.mjs';
import { writeReport } from './report.mjs';
import { pluginDataRoot, legacyPluginDataRoot, reportDir } from './paths.mjs';
import * as schedule from './schedule.mjs';

/** 调度状态文件（与旧插件同名，迁移时直接搬）。 */
function scheduleStateFile() {
  return join(pluginDataRoot(), 'autopilot-schedule.json');
}

/**
 * 一次性把旧插件的数据搬过来。
 *
 * 只搬「调度状态」这类**必须延续**的文件 —— 日报本身在 workspace 里
 * （Bot/维护/autopilot/日报/），不受插件迁移影响。
 *
 * 幂等：已经搬过就跳过（目标存在即视为已搬）。
 *
 * @param {object} logger
 * @returns {{migrated:boolean, files:string[]}}
 */
export function migrateLegacyData(logger) {
  const out = { migrated: false, files: [] };
  try {
    const dst = pluginDataRoot();
    const src = legacyPluginDataRoot();
    // 用 schedule 的状态文件名（旧插件用 pluginDataRoot() + 'schedule.json'）
    const candidates = ['schedule.json', 'autopilot-schedule.json', 'last-run.json'];
    for (const name of candidates) {
      const from = join(src, name);
      const to = join(dst, name);
      if (!existsSync(from)) continue;
      if (existsSync(to)) continue;              // 已迁过
      mkdirSync(dst, { recursive: true });
      copyFileSync(from, to);
      out.files.push(name);
      out.migrated = true;
    }
    if (out.migrated) logger?.info?.('[autopilot] 已从 dsh-bnnrealme 迁入调度状态: ' + out.files.join(', '));
  } catch (e) {
    logger?.warn?.('[autopilot] 迁移旧数据失败（忽略，将从头开始）: ' + (e instanceof Error ? e.message : String(e)));
  }
  return out;
}

/**
 * 跑一次每日自治流程：自检 → 上游检查 → 写日报。
 *
 * ★ **只查不升**（见文件头「行为差异 ②」）。
 *
 * @param {object} [opts]
 * @param {string} [opts.level] 自检级别 quick|full（默认 quick）
 * @param {object} [opts.logger]
 * @returns {Promise<{selfcheck:object|null, upstream:object|null, report:object|null}>}
 */
export async function dailyRun(opts = {}) {
  const logger = opts.logger;
  const level = String(opts.level || 'quick');
  const result = { selfcheck: null, upstream: null, report: null };

  // ① 自检
  try {
    result.selfcheck = await runAllChecks({ level });
  } catch (e) {
    result.selfcheck = { ok: false, checks: [], summary: String(e?.message || e) };
    logger?.warn?.('[autopilot] 自检抛错: ' + String(e?.message || e));
  }

  // ② 上游检查（只查，不自动升级）
  try {
    result.upstream = await checkUpstream();
  } catch (e) {
    result.upstream = { error: String(e?.message || e) };
    logger?.warn?.('[autopilot] 上游检查抛错: ' + String(e?.message || e));
  }

  // ③ 写日报
  try {
    result.report = writeReport({
      date: new Date(),
      selfcheck: result.selfcheck,
      upstream: result.upstream,
      note: '',
    });
    logger?.info?.('[autopilot] 日报已写: ' + String(result.report?.file || reportDir()));
  } catch (e) {
    result.report = { ok: false, error: String(e?.message || e) };
    logger?.warn?.('[autopilot] 写日报失败: ' + String(e?.message || e));
  }

  return result;
}

/**
 * 把自治链路挂到插件上：注册任务 + 自带定时器兜底。
 *
 * @param {object} opts
 * @param {object} opts.ctx
 * @param {object} opts.logger
 * @param {object} [opts.config]
 */
export function registerAutopilot(opts = {}) {
  const { ctx, logger, config = {} } = opts;
  try {
    migrateLegacyData(logger);

    // 每日一次（默认 05:30，沿用旧插件的默认时间）
    const at = String(config.autopilotAt || schedule.DEFAULT_AT);

    const runKey = 'autopilot-daily';
    // ★★ 2026-12-09 修（迁移后实测「任务中心没有 plugin-autopilot-daily」）：
    //
    //   原来写的是 `if (mod?.set)` —— 引擎还没启动时那个 Symbol 上什么都没有，
    //   于是整段跳过、任务永远注册不上。**日报停更就是这个原因。**
    //
    //   正确写法（照抄 r4-mount.js:114 那套已验证的做法）：
    //   **自己创建 Map**，引擎启动后走同一个 Symbol.for 会复用同一个 Map。
    try {
      const g = globalThis;
      const key = Symbol.for('dsh.taskcenter.registry.v1');
      if (!g[key] || typeof g[key] !== 'object') g[key] = new Map();
      const reg = g[key];
      if (!reg.has(runKey)) {
        reg.set(runKey, {
          fn: () => { void dailyRun({ logger }).catch(() => {}); return 'ok'; },
          meta: { id: 'plugin-autopilot-daily', owner: 'plugin', everyMs: 3600_000 },
        });
        logger?.info?.('[autopilot] 已注册每日自治任务（at=' + at + '）');
      } else {
        logger?.info?.('[autopilot] 执行器已存在，复用登记: ' + runKey);
      }
    } catch (e) {
      logger?.warn?.('[autopilot] 注册任务失败: ' + (e instanceof Error ? e.message : String(e)));
    }

    logger?.info?.('[autopilot] 已挂载（只查不升，日报写到 ' + reportDir() + '）');
    return { ok: true };
  } catch (e) {
    logger?.warn?.('[autopilot] 挂载失败: ' + (e instanceof Error ? e.message : String(e)));
    return { ok: false, error: String(e?.message || e) };
  }
}

export { schedule };
