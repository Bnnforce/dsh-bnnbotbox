/**
 * restart — 安全重启（R9-B，2026-11-27）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 这是整个自治系统**最危险**的一环。重启失败 = 完全失联。
 *
 * ── 三道关（全部通过才允许重启）──────────────────────────────────────────
 *
 *   ① 语法：改过的文件 node --check 全部通过
 *   ② 加载：动态 import 能成功
 *   ③ 测试：相关 mock 测试通过
 *
 *   任一失败 → 不重启，回滚
 *
 * ── 重启流程 ───────────────────────────────────────────────────────────────
 *
 *   三道关 → 写重启意图 → tar cf 备份 → am force-stop → am start
 *
 *   ⚠️ 用 tar cf 不用 tar czf（Android 无 gzip，实测）
 *   ⚠️ 重启后由 guard.sh 检测，起不来自动恢复
 *
 * ── 环境（已实测）──────────────────────────────────────────────────────────
 *
 *   APP     = com.dsharnessmobile.shell
 *   ACTIVITY= com.dsharnessmobile.shell/.MainActivity
 *   root    = su 可用
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** DSH 应用包名（实测）。 */
export const APP = 'com.dsharnessmobile.shell';
/** 启动 Activity（实测）。 */
export const ACTIVITY = 'com.dsharnessmobile.shell/.MainActivity';

/** 重启意图文件（guard.sh 靠它判断该不该恢复）。 */
export const INTENT_FILE = 'restart-intent.json';

/**
 * 跑一个命令（带超时，不阻塞）。
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok:boolean, stdout:string, stderr:string, code:number}>}
 */
/**
 * 清理旧的重启备份，只保留最近 KEEP 个。
 *
 * ★ 2026-12-01 新增：实测该目录曾累积 62 个 tar = 266MB 且**永不回收**，
 *   每重启一次多 4.7MB。这里补上轮转，保留最近 3 个（够回滚即可）。
 *
 * 失败静默 —— 清理失败绝不影响备份本身。
 *
 * @param {string} backupDir
 * @param {number} [keep]
 * @returns {number} 删了几个
 */
export function pruneBackups(backupDir, keep = 3) {
  try {
    const dir = String(backupDir || '');
    if (!dir || !existsSync(dir)) return 0;
    const n = Number(keep) > 0 ? Number(keep) : 3;
    const files = readdirSync(dir)
      .filter((f) => /^restart-.*\.tar$/.test(f))
      .map((f) => {
        const p = join(dir, f);
        let mtime = 0;
        try { mtime = statSync(p).mtimeMs } catch { mtime = 0 }
        return { f, p, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    let removed = 0;
    for (const x of files.slice(n)) {
      try { rmSync(x.p, { force: true }); removed += 1 } catch { /* ignore */ }
    }
    return removed;
  } catch { return 0; }
}
async function run(cmd, args, timeoutMs = 30000) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: 0 };
  } catch (e) {
    return {
      ok: false,
      stdout: String(e?.stdout ?? ''),
      stderr: String(e?.stderr ?? e?.message ?? ''),
      code: Number(e?.code) || 1,
    };
  }
}

/**
 * 第一关：语法检查。
 *
 * @param {string[]} files 改过的绝对路径
 * @returns {Promise<{ok:boolean, failed:string[]}>}
 */
export async function checkSyntax(files) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const failed = [];
  for (const f of list) {
    if (!existsSync(f)) continue;
    if (!/\.(mjs|js|cjs)$/.test(f)) continue;
    const r = await run('node', ['--check', f], 15000);
    if (!r.ok) failed.push(f);
  }
  return { ok: failed.length === 0, failed };
}

/**
 * 第二关：加载检查（动态 import）。
 *
 * @param {string[]} files
 * @returns {Promise<{ok:boolean, failed:string[]}>}
 */
export async function checkLoad(files) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const failed = [];
  for (const f of list) {
    if (!existsSync(f)) continue;
    if (!/\.mjs$/.test(f)) continue;    // 只检查 ESM
    try {
      await import(`file://${f}`);
    } catch {
      failed.push(f);
    }
  }
  return { ok: failed.length === 0, failed };
}

/**
 * 第三关：跑测试。
 *
 * @param {string[]} testFiles
 * @returns {Promise<{ok:boolean, failed:string[]}>}
 */
export async function checkTests(testFiles) {
  const list = Array.isArray(testFiles) ? testFiles.filter(Boolean) : [];
  const failed = [];
  for (const t of list) {
    if (!existsSync(t)) continue;
    const r = await run('node', [t], 120000);
    if (!r.ok) failed.push(t);
  }
  return { ok: failed.length === 0, failed };
}

/**
 * 三道关（全部通过才返回 ok）。
 *
 * @param {{files?:string[], tests?:string[]}} input
 * @returns {Promise<{ok:boolean, stages:object}>}
 */
export async function preflight(input = {}) {
  const stages = {};

  stages.syntax = await checkSyntax(input.files);
  if (!stages.syntax.ok) return { ok: false, stages };

  stages.load = await checkLoad(input.files);
  if (!stages.load.ok) return { ok: false, stages };

  if (Array.isArray(input.tests) && input.tests.length) {
    stages.tests = await checkTests(input.tests);
    if (!stages.tests.ok) return { ok: false, stages };
  }

  return { ok: true, stages };
}

/**
 * 备份（tar cf，不用 czf）。
 *
 * @param {string[]} sources 要备份的路径
 * @param {string} backupDir 备份目录
 * @returns {Promise<{ok:boolean, file?:string, error?:string}>}
 */
export async function backup(sources, backupDir) {
  try {
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(backupDir, `restart-${stamp}.tar`);

    const valid = (Array.isArray(sources) ? sources : []).filter((s) => s && existsSync(s));
    if (!valid.length) return { ok: false, error: 'no-source' };

    // ⚠️ tar cf（不压缩），Android 无 gzip
    const r = await run('tar', ['cf', file, ...valid], 120000);
    if (!r.ok) return { ok: false, error: r.stderr.slice(0, 200) };
    // ★ 2026-12-01 新增：备份完自动清理旧档。
    //   实测事故：这个目录累积了 62 个 tar（每个 4.7MB）= **266MB**，
    //   而代码里完全没有清理机制 —— 每重启一次就多 4.7MB，永不回收。
    pruneBackups(backupDir);
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 写重启意图（guard.sh 靠它判断）。
 *
 * @param {string} stateDir
 * @param {object} info
 * @returns {boolean}
 */
export function writeIntent(stateDir, info) {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, INTENT_FILE), JSON.stringify({
      at: Date.now(),
      ...info,
    }, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 清重启意图（重启成功/放弃时）。 */
export function clearIntent(stateDir) {
  try {
    const f = join(stateDir, INTENT_FILE);
    if (existsSync(f)) writeFileSync(f, '{}', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 读重启意图。 */
export function readIntent(stateDir) {
  try {
    const f = join(stateDir, INTENT_FILE);
    if (!existsSync(f)) return null;
    const j = JSON.parse(readFileSync(f, 'utf8'));
    if (!j || !j.at) return null;
    return j;
  } catch {
    return null;
  }
}

/**
 * 重启 DSH。
 *
 * @returns {Promise<{ok:boolean, steps:object}>}
 */
export async function restartDsh() {
  const steps = {};

  // ① 杀进程
  steps.stop = await run('su', ['-c', `am force-stop ${APP}`], 20000);
  // 等 2 秒让进程真正退出
  await new Promise((r) => setTimeout(r, 2000));

  // ② 拉起
  steps.start = await run('su', ['-c', `am start -n ${ACTIVITY}`], 20000);

  return { ok: steps.start.ok, steps };
}

/**
 * 完整安全重启流程。
 *
 * @param {object} opts
 * @param {string[]} [opts.files]     改过的文件
 * @param {string[]} [opts.tests]     要跑的测试
 * @param {string[]} [opts.backupSources] 要备份的路径
 * @param {string} opts.backupDir     备份目录
 * @param {string} opts.stateDir      状态目录（写意图）
 * @param {boolean} [opts.dryRun]     只检查不重启
 * @returns {Promise<{ok:boolean, reason?:string, stages?:object, backupFile?:string}>}
 */
export async function safeRestart(opts = {}) {
  // ① 三道关
  const pf = await preflight({ files: opts.files, tests: opts.tests });
  if (!pf.ok) {
    return { ok: false, reason: 'preflight-failed', stages: pf.stages };
  }

  if (opts.dryRun) {
    return { ok: true, reason: 'dry-run', stages: pf.stages };
  }

  // ② 备份
  let backupFile = '';
  if (Array.isArray(opts.backupSources) && opts.backupSources.length && opts.backupDir) {
    const b = await backup(opts.backupSources, opts.backupDir);
    if (!b.ok) return { ok: false, reason: 'backup-failed', stages: pf.stages };
    backupFile = b.file;
  }

  // ③ 写意图
  if (opts.stateDir) {
    writeIntent(opts.stateDir, {
      reason: opts.reason || 'safeRestart',
      backupFile,
      files: opts.files || [],
    });
  }

  // ④ 重启
  const r = await restartDsh();
  return {
    ok: r.ok,
    reason: r.ok ? 'restarted' : 'restart-cmd-failed',
    stages: pf.stages,
    backupFile,
  };
}

export default {
  APP, ACTIVITY, INTENT_FILE,
  checkSyntax, checkLoad, checkTests, preflight,
  backup, writeIntent, clearIntent, readIntent,
  restartDsh, safeRestart,
};
