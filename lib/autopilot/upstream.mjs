/**
 * upstream — 上游升级检查（qqbot 插件，不碰 DSH 运行时）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 规则（主人已定）：
 *   · patch 级（1.13.x → 1.13.y）→ 自动升级 + 三道关
 *   · minor 级（1.13 → 1.14）→ 只报告（可能有 breaking）
 *   · major 级（1.x → 2.x）→ 只报告
 *   · DSH 运行时 → 绝不自动升级（主人找人搞）
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { syncAll, findStale } from './repo-sync.mjs';
import { qqbotPluginDir } from './paths.mjs';

/** npmmirror registry（实测可达）。 */
const REGISTRY = 'https://registry.npmmirror.com';
const PACKAGE = '@zaofan/dsh-qqbot';

/**
 * 查 npm 最新版本（纯网络，失败返回 null）。
 *
 * @returns {Promise<string|null>}
 */
export async function fetchLatestVersion() {
  try {
    const res = await fetch(`${REGISTRY}/${PACKAGE.replace('/', '%2F')}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return String(j?.['dist-tags']?.latest ?? '').trim() || null;
  } catch {
    return null;
  }
}

/**
 * 读当前安装的 qqbot 版本。
 *
 * @returns {string|null}
 */
export function readCurrentVersion() {
  try {
    const p = join(qqbotPluginDir(), 'package.json');
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return String(j?.version ?? '').trim() || null;
  } catch {
    return null;
  }
}

/**
 * 解析版本段。
 *
 * @param {string} v
 * @returns {{major:number, minor:number, patch:number}|null}
 */
export function parseVersion(v) {
  const m = String(v ?? '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * 判断升级级别。
 *
 * @param {string} current
 * @param {string} latest
 * @returns {{action:'none'|'upgrade'|'report', level:'patch'|'minor'|'major'|'same', current, latest}}
 */
export function decideUpgrade(current, latest) {
  const c = parseVersion(current);
  const l = parseVersion(latest);
  if (!c || !l) return { action: 'none', level: 'same', current, latest };
  if (l.major === c.major && l.minor === c.minor && l.patch === c.patch) {
    return { action: 'none', level: 'same', current, latest };
  }
  if (l.major > c.major) return { action: 'report', level: 'major', current, latest };
  if (l.minor > c.minor) return { action: 'report', level: 'minor', current, latest };
  if (l.patch > c.patch) return { action: 'upgrade', level: 'patch', current, latest };
  return { action: 'none', level: 'same', current, latest };
}

/**
 * 检查上游（查版本 + 判断，不执行升级）。
 *
 * @returns {Promise<{ok:boolean, current:string|null, latest:string|null, decision:object, error?:string}>}
 */
export async function checkUpstream() {
  const current = readCurrentVersion();
  const latest = await fetchLatestVersion();
  if (!current) return { ok: false, current, latest, decision: { action: 'none', level: 'same' }, error: '读不到当前版本' };
  if (!latest) return { ok: false, current, latest, decision: { action: 'none', level: 'same' }, error: '查不到最新版本' };
  const decision = decideUpgrade(current, latest);
  return { ok: true, current, latest, decision };
}

/**
 * 真正执行升级（patch 级自动，其他只报告）。
 *
 * @param {object} opts
 * @param {string} opts.profileDir  profile 目录（含 node_modules）
 * @param {string} [opts.pkg]       包名，默认 @zaofan/dsh-qqbot
 * @param {string} [opts.version]   目标版本（不传则用 latest）
 * @param {boolean} [opts.dryRun]   只检查不执行
 * @param {string} [opts.repoRoot]  仓库根目录（有就同步版本声明）
 * @returns {Promise<{ok:boolean, action:string, reason?:string, stdout?:string, stderr?:string}>}
 */
export async function executeUpgrade(opts = {}) {
  const profileDir = String(opts.profileDir ?? '').trim();
  if (!profileDir) return { ok: false, action: 'skip', reason: 'no-profile-dir' };

  const pkg = String(opts.pkg ?? '@zaofan/dsh-qqbot');
  const version = String(opts.version ?? '').trim();

  // ① 先算决策
  const current = readCurrentVersion(pkg);
  const latest = version || (await fetchLatestVersion(pkg));
  if (!latest) return { ok: false, action: 'skip', reason: 'no-latest' };

  const decision = decideUpgrade(current, latest);

  // ② 只升 patch 级
  if (decision.action !== 'upgrade') {
    return {
      ok: true,
      action: decision.action,
      reason: `${decision.level} 级不自动升（当前 ${current} → ${latest}）`,
    };
  }

  if (opts.dryRun) {
    return { ok: true, action: 'upgrade', reason: `dry-run: 会升 ${current} → ${latest}` };
  }

  // ③ 真正执行 pnpm add
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);

    const { stdout, stderr } = await execFileAsync(
      'pnpm',
      ['add', `${pkg}@${latest}`],
      { cwd: profileDir, timeout: 180000, maxBuffer: 10 * 1024 * 1024 },
    );

    // ★ 升级成功后同步仓库声明（如果给了 repoRoot）
    let repoResult = null;
    const repoRoot = String(opts.repoRoot ?? '').trim();
    if (repoRoot) {
      try {
        repoResult = syncAll(repoRoot, latest);
      } catch (e) {
        repoResult = { ok: false, error: String(e?.message || e).slice(0, 150) };
      }
    }

    // 找出还需要手动改哪里（只读）
    let stale = [];
    if (repoRoot) {
      try {
        stale = findStale(repoRoot, latest);
      } catch { /* ignore */ }
    }

    return {
      ok: true,
      action: 'upgraded',
      version: latest,
      stdout: String(stdout).slice(-500),
      stderr: String(stderr).slice(-500),
      repo: repoResult,
      stale,
    };
  } catch (e) {
    return {
      ok: false,
      action: 'failed',
      reason: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200),
    };
  }
}

export default { fetchLatestVersion, readCurrentVersion, parseVersion, decideUpgrade, checkUpstream, executeUpgrade };
