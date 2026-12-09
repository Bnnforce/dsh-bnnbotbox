/**
 * paths — 自治链路路径解析（不硬编码绝对路径）
 *
 * ★ 2026-12-09：从 dsh-bnnrealme 迁入 dsh-bnnbotbox/lib/autopilot/。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 规则：
 *   · DSH_HOME 来自环境变量，缺省回落 process.env.HOME/.dsh
 *   · 工作区根来自 DSH 的 workspace（通过 env 或探测）
 *   · 所有路径从这里统一取，禁止散落硬编码
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readdirSync } from 'node:fs';

/** DSH 数据根。 */
export function dshHome() {
  return process.env.DSH_HOME || join(process.env.HOME || '/data/data/com.dsharnessmobile.shell/files/home', '.dsh');
}

/**
 * 工作区根（Bot 目录的上一级）。
 *
 * ★ 2026-12-01 开源化修复：原来没设环境变量时**硬编码 '/sdcard/DSH'**。
 *   别的部署（桌面、别的手机、容器）装上去会指向不存在的地方，
 *   而所有路径（日报目录、extDataRoot）都从它推导 ⇒ 整个插件静默失效。
 *
 * 探测顺序（先显式、后推导，全失败才回退历史值）：
 *   ① `BNN_WORKSPACE_ROOT` —— 显式指定，最高优先
 *   ② 从本插件位置向上找 `Bot/` 兄弟目录（插件常放在 <ws>/Bot/... 或 <ws>/... 下）
 *   ③ 常见位置探测（/sdcard/DSH、~/DSH）
 *   ④ 历史默认值（保证本机行为不变）
 *
 * 注意：**不读 DSH_WORKSPACE** —— 那是宿主内部变量（指向 .dsh/workspaces），
 *   不是本项目的工作区，读它会指错地方。
 *
 * @returns {string}
 */
export function workspaceRoot() {
  const ws = String(process.env.BNN_WORKSPACE_ROOT || '').trim();
  if (ws) return ws;

  try {
    // ② 从插件目录向上找 Bot 的父目录
    const pluginDir = fileURLToPath(new URL('..', import.meta.url));
    let dir = pluginDir;
    for (let i = 0; i < 6; i += 1) {
      const parent = dirname(dir);
      if (parent === dir) break;
      if (existsSync(join(parent, 'Bot', 'dshqqbot'))) return parent;
      dir = parent;
    }
  } catch { /* 落到 ③ */ }

  // ③ 常见位置（★ 2026-12-07 修：优先分区布局 01-运行时/Bot）
  //
  //   原逻辑只查 `{ws}/Bot`。但工作区重构后 Bot 在 `{ws}/01-运行时/Bot`，
  //   于是 ③ 恒失败 → 落到 ④ 回退 '/sdcard/DSH' → botRoot() 返回 /sdcard/DSH/Bot（旧路径）
  //   → 日报写到旧路径 → 旧路径被创建 → 下次探测 ③ 又「碰巧」成功 → **自我强化**。
  //   这就是为什么删了无数次旧路径它还会回来。
  for (const cand of ['/sdcard/DSH', join(process.env.HOME || '', 'DSH')]) {
    try {
      if (!cand) continue;
      // 先查分区布局，再查老布局
      if (existsSync(join(cand, '01-运行时', 'Bot', 'dshqqbot'))) return join(cand, '01-运行时');
      if (existsSync(join(cand, 'Bot', 'dshqqbot'))) return cand;
    } catch { /* ignore */ }
  }

  // ④ 历史默认值（本机行为不变）
  return '/sdcard/DSH';
}

/**
 * Bot 目录。
 *
 * ★ 2026-12-07 修：workspaceRoot() 现在可能返回「运行时根」
 *   （分区布局下是 `{ws}/01-运行时`），也可能返回「工作区根」（老布局）。
 *   这里做一次归一：如果 workspaceRoot()/Bot 不存在但 /01-运行时/Bot 存在，用后者。
 */
export function botRoot() {
  const ws = workspaceRoot();
  const direct = join(ws, 'Bot');
  if (existsSync(direct)) return direct;
  const nested = join(ws, '01-运行时', 'Bot');
  if (existsSync(nested)) return nested;
  return direct;
}

/** 自检脚本。 */
export function checkScripts() {
  return {
    runAll: join(botRoot(), '维护', '05-工具', 'run-all-checks.mjs'),
    preflight: join(botRoot(), 'scripts', 'qqbot-preflight.mjs'),
    release: join(botRoot(), 'scripts', 'check-release.mjs'),
  };
}

/** 日报目录。 */
export function reportDir() {
  return join(botRoot(), '维护', 'autopilot', '日报');
}

/**
 * 插件数据目录。
 *
 * ★ 2026-12-09 迁移：本模块原属 dsh-bnnrealme，现并入 dsh-bnnbotbox。
 *   数据目录跟着改 —— 否则新插件会把调度状态写到**已卸载插件**的目录下，
 *   看着能跑，实际和旧数据对不上。
 *
 *   历史数据（dsh-bnnrealme/data/*）需要一次性搬过来，见 main.mjs 的 migrateLegacyData()。
 */
export function pluginDataRoot() {
  return join(dshHome(), 'data', 'dsh-bnnbotbox');
}

/** 迁移前的老目录（只读，用于一次性搬数据）。 */
export function legacyPluginDataRoot() {
  return join(dshHome(), 'data', 'dsh-bnnrealme');
}

/**
 * 探测当前 profile 目录（2026-12-01 新增）。
 *
 * 背景：配置项 profileDir 的说明写着「留空 = 自动探测 DSH_HOME/profiles/<当前 profile>」，
 * 但全仓**从来没实现过探测**（审计发现）。后果：autoUpgrade=true 时因为
 * profileDir 是空串，升级分支永远进不去 —— 「自动升级」是空宣称。
 *
 * 探测顺序：
 *   ① 环境变量 DSH_PROFILE_DIR（显式指定，最高优先）
 *   ② DSH_PROFILE 指定的名字
 *   ③ 读 profiles 目录，挑**装有 @zaofan/dsh-qqbot 的那个**
 *   ④ 只有唯一 profile 就用它
 *   ⑤ 都没有 → 返回空串（调用方据此跳过，绝不错升）
 *
 * @returns {string} 绝对路径；探测不到返回空串
 */
export function detectProfileDir() {
  try {
    const explicit = String(process.env.DSH_PROFILE_DIR || '').trim();
    if (explicit && existsSync(explicit)) return explicit;

    const named = String(process.env.DSH_PROFILE || '').trim();
    const root = join(dshHome(), 'profiles');
    if (named) {
      const p = join(root, named);
      if (existsSync(p)) return p;
    }

    const entries = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);

    // ③ 装有 qqbot 插件的那个（最可靠：升级就是升它）
    for (const name of entries) {
      const p = join(root, name);
      if (existsSync(join(p, 'node_modules', '@zaofan', 'dsh-qqbot'))) return p;
    }

    // ④ 唯一 profile
    if (entries.length === 1) return join(root, entries[0]);

    return '';
  } catch {
    return '';
  }
}

/** qqbot 插件目录（@zaofan/dsh-qqbot，用于查版本）。 */
export function qqbotPluginDir() {
  // ★ qqbot 插件装在 profile 的 node_modules 里，不是全局 plugins 目录
  //   2026-12-01：改为跟随探测结果，不再写死 'web'（多 profile 部署会错）
  const prof = detectProfileDir();
  if (prof) return join(prof, 'node_modules', '@zaofan', 'dsh-qqbot');
  return join(dshHome(), 'profiles', 'web', 'node_modules', '@zaofan', 'dsh-qqbot');
}

/**
 * 人格数据根 —— **只等于 botbox 的人格根，不等于扩展包的**。
 *
 * ⚠️ 2026-12-01 更正（此前注释写错了）：
 *
 *   原注释声称「扩展包侧 PERSONA_ROOT 同源」，**这是错的**。实测：
 *
 *   | 组件 | 人格根 |
 *   |---|---|
 *   | botbox（本函数对照的） | `~/.dsh/data/dsh-anti-ai-persona` |
 *   | 扩展包 `lib/dirs.mjs` 的 PERSONA_ROOT | `{工作区}/Bot/人格` |
 *
 *   **两套完全不同的路径。** 所以自主性信箱**没有**放在人格根下，
 *   而是放在扩展包数据根（`extDataRoot()`）—— 那才是两边都能算出来的公共位置。
 *   见 `autonomy.mjs` 的 `inboxDir()`。
 *
 *   本函数保留用于「读 botbox 自己的数据」（如锚点、自我认知），
 *   **不要**再拿它做跨组件通信。
 *
 * @returns {string}
 */
export function personaDataRoot() {
  const env = String(process.env.BNN_PERSONA_ROOT || process.env.DSH_PERSONA_ROOT || '').trim();
  if (env) return env;
  return join(dshHome(), 'data', 'dsh-anti-ai-persona');
}

/** 群聊数据目录（扩展包写的）。 */
export function extDataRoot() {
  return join(botRoot(), 'dshqqbot', '.qqbot-extensions', 'data');
}

export default {
  dshHome, workspaceRoot, botRoot, checkScripts,
  reportDir, pluginDataRoot, qqbotPluginDir, extDataRoot, detectProfileDir, personaDataRoot,
};
