/**
 * repo-sync — 升级上游后同步仓库里的版本声明（R9-B 补充，2026-11-27）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这个：
 *
 *   executeUpgrade 只跑 pnpm add，把运行时升到新版。
 *   但仓库里还有一堆地方声明着旧版本：
 *
 *     套组：manifest.json（channelPlugin/pinnedVersion/install.cmd/versions）
 *           install.sh（PINNED_QQBOT_VERSION）
 *           INSTALL.md / README.md / THIRD-PARTY.md（版本表格）
 *     扩展包：qqbot-pack.json（minPluginVersion/testedWithPlugin/maxPluginVersion）
 *
 *   不同步的后果：
 *     · 仓库说「钉死 1.13.29」，运行时是 1.13.30
 *     · 新人装套组装的是旧版，老用户跑的是新版
 *     · doctor.mjs 显示「声明与验证版本不一致」
 *
 * ── 设计原则 ───────────────────────────────────────────────────────────────
 *
 *   ① **不假设仓库存在**：用户机器上可能只有运行时，没有仓库
 *   ② **只在检测到仓库时同步**：找到 .repos/ 或 repoRoot 才动手
 *   ③ **找不到就返回「需要改哪里」清单**：让开发者知道改什么
 *   ④ **绝不改历史记录**：CHANGELOG.md 里的旧版本号不动
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 需要同步的仓库（相对 repoRoot）。 */
export const REPOS = Object.freeze([
  { dir: 'BnnBot-Suite', kind: 'suite' },
  { dir: 'dsh-qqbot-bnn-custom', kind: 'pack' },
]);

/**
 * 同步套组的版本声明。
 *
 * @param {string} suiteDir
 * @param {string} version 新的 qqbot 版本
 * @returns {{ok:boolean, changed:string[]}}
 */
export function syncSuite(suiteDir, version) {
  const changed = [];
  if (!existsSync(suiteDir)) return { ok: false, changed };

  // ① manifest.json
  const mf = join(suiteDir, 'manifest.json');
  if (existsSync(mf)) {
    try {
      let s = readFileSync(mf, 'utf8');
      const before = s;
      s = s.replace(/"channelPlugin":\s*"[^"]+"/, `"channelPlugin": "${version}"`);
      s = s.replace(/"@zaofan\/dsh-qqbot":\s*"[^"]+"/, `"@zaofan/dsh-qqbot": "${version}"`);
      s = s.replace(/"pinnedVersion":\s*"[^"]+"/, `"pinnedVersion": "${version}"`);
      // ★ verified 是「已验证版本」，也要跟着升
      s = s.replace(/"verified":\s*"1\.13\.[0-9]+"/, `"verified": "${version}"`);
      s = s.replace(/"pinned":\s*"[^"]+"/, `"pinned": "${version}"`);
      s = s.replace(/pnpm add @zaofan\/dsh-qqbot@[\d.]+ --save-exact/, `pnpm add @zaofan/dsh-qqbot@${version} --save-exact`);
      s = s.replace(/钉死 [\d.]+）/, `钉死 ${version}）`);
      if (s !== before) { writeFileSync(mf, s); changed.push('manifest.json'); }
    } catch { /* 跳过坏文件 */ }
  }

  // ② install.sh
  const is = join(suiteDir, 'install.sh');
  if (existsSync(is)) {
    try {
      let s = readFileSync(is, 'utf8');
      const before = s;
      s = s.replace(/PINNED_QQBOT_VERSION="\$\{QQBOT_PLUGIN_VERSION:-[\d.]+\}"/, `PINNED_QQBOT_VERSION="\${QQBOT_PLUGIN_VERSION:-${version}}"`);
      if (s !== before) { writeFileSync(is, s); changed.push('install.sh'); }
    } catch { /* 跳过 */ }
  }

  // ③ 三个 markdown 的版本表格
  for (const name of ['INSTALL.md', 'README.md', 'THIRD-PARTY.md']) {
    const f = join(suiteDir, name);
    if (!existsSync(f)) continue;
    try {
      let s = readFileSync(f, 'utf8');
      const before = s;
      // 只改「版本表格」里的精确值，不改历史说明
      s = s.replace(/`1\.13\.\d+`（钉死）/g, `\`${version}\`（钉死）`);
      s = s.replace(/\| `@zaofan\/dsh-qqbot` \| `1\.13\.\d+` \|/g, `| \`@zaofan/dsh-qqbot\` | \`${version}\` |`);
      s = s.replace(/# 期望输出：1\.13\.\d+/, `# 期望输出：${version}`);
      s = s.replace(/钉在 `1\.13\.\d+`/g, `钉在 \`${version}\``);
      if (s !== before) { writeFileSync(f, s); changed.push(name); }
    } catch { /* 跳过 */ }
  }

  return { ok: true, changed };
}

/**
 * 同步扩展包的版本声明。
 *
 * @param {string} packDir
 * @param {string} version
 * @returns {{ok:boolean, changed:string[]}}
 */
export function syncPack(packDir, version) {
  const changed = [];
  if (!existsSync(packDir)) return { ok: false, changed };

  const f = join(packDir, 'qqbot-pack.json');
  if (!existsSync(f)) return { ok: false, changed };

  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    const before = JSON.stringify(j);
    j.minPluginVersion = version;
    j.testedWithPlugin = version;
    j.maxPluginVersion = version;
    if (JSON.stringify(j) !== before) {
      writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
      changed.push('qqbot-pack.json');
    }
    return { ok: true, changed };
  } catch {
    return { ok: false, changed };
  }
}

/**
 * 一次性同步所有仓库。
 *
 * @param {string} repoRoot 仓库根目录（含 BnnBot-Suite / dsh-qqbot-bnn-custom）
 * @param {string} version
 * @returns {{ok:boolean, synced:string[], skipped:string[]}}
 */
export function syncAll(repoRoot, version) {
  const root = String(repoRoot ?? '').trim();
  if (!root || !existsSync(root)) {
    return { ok: false, synced: [], skipped: ['repo-root-not-found'] };
  }

  const synced = [];
  const skipped = [];

  for (const r of REPOS) {
    const dir = join(root, r.dir);
    if (!existsSync(dir)) { skipped.push(r.dir); continue; }

    if (r.kind === 'suite') {
      const res = syncSuite(dir, version);
      if (res.ok) synced.push(...res.changed.map((x) => `${r.dir}/${x}`));
      else skipped.push(r.dir);
    } else if (r.kind === 'pack') {
      const res = syncPack(dir, version);
      if (res.ok) synced.push(...res.changed.map((x) => `${r.dir}/${x}`));
      else skipped.push(r.dir);
    }
  }

  return { ok: true, synced, skipped };
}

/**
 * 找出「声明还是旧版本」的位置（只读，用于报告）。
 *
 * @param {string} repoRoot
 * @param {string} currentVersion 当前运行时版本
 * @returns {Array<{file:string, line:number, text:string}>}
 */
export function findStale(repoRoot, currentVersion) {
  const root = String(repoRoot ?? '').trim();
  const out = [];
  if (!root || !existsSync(root)) return out;

  const files = [
    'BnnBot-Suite/manifest.json',
    'BnnBot-Suite/install.sh',
    'BnnBot-Suite/INSTALL.md',
    'BnnBot-Suite/README.md',
    'BnnBot-Suite/THIRD-PARTY.md',
    'dsh-qqbot-bnn-custom/qqbot-pack.json',
  ];

  for (const rel of files) {
    const f = join(root, rel);
    if (!existsSync(f)) continue;
    try {
      const lines = readFileSync(f, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i];
        // 匹配 1.13.x，但排除历史说明行
        if (!/1\.13\.\d+/.test(t)) continue;
        if (/历史|进入|起|note|CHANGELOG|已合并|已含/.test(t)) continue;
        if (t.includes(currentVersion)) continue;
        out.push({ file: rel, line: i + 1, text: t.trim().slice(0, 100) });
      }
    } catch { /* 跳过 */ }
  }
  return out;
}

export default { REPOS, syncSuite, syncPack, syncAll, findStale };
