/**
 * paths-route — 路径管理器的服务端端点（2026-12-06）

 * ══════════════════════════════════════════════════════════════════════════
 * 为什么需要

 *   工作区重构（01-运行时/02-资料/…）之后，路径散落在上百个文件里。
 *   以前改一次目录就要全仓替换字符串，容易漏、容易错。

 *   现在所有路径收敛到一份 **可编辑的 JSON**：
 *     {DSH_HOME}/data/dsh-bnnbotbox/state/paths.json
 *   这份 JSON 是**唯一真相源**，所有模块通过 paths-manager 读它。

 * ── 提供三个端点 ────────────────────────────────────────────────────────

 *   GET  /bnnbotbox/paths
 *     → { ok, paths: {name: {value, exists, source}}, detected: {...} }
 *       · value    当前生效值
 *       · exists   目录是否存在
 *       · source   'config'=用户配置 / 'derived'=自动推导 / 'env'=环境变量
 *
 *   POST /bnnbotbox/paths
 *     ← { workspace?, dataRoot?, ... }  只改传了的键
 *     → { ok, changed: [...], validate: {...} }
 *
 *   POST /bnnbotbox/paths/ensure
 *     ← { keys: ['persona', 'docs', ...] }
 *     → { ok, created: [...], existed: [...] }  按当前配置建目录

 * ── 安全 ────────────────────────────────────────────────────────────────

 *   · 与设置页同一套令牌（同源 + token）
 *   · 只允许改**白名单键**（不能随便写任意路径）
 *   · 改完不重启也能生效（下次读配置时重算）
 * ══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** 可以改的键（白名单）。 */
export const EDITABLE_KEYS = Object.freeze([
  'workspace',
  'runtime',
  'bot',
  'dataRoot',
  'persona',
]);

/**
 * 建路径管理器端点。
 *
 * @param {object} deps
 * @param {object} deps.logger
 * @param {string} deps.stateDir   状态目录（paths.json 放这儿）
 * @param {Function} deps.getPaths  () => 当前路径表（由 index.js 注入）
 * @param {Function} deps.setPaths  (patch) => 写配置并返回新表
 * @param {Function} deps.ensurePaths (keys) => {created, existed}
 * @param {Function} deps.isAuthorized (req) => boolean
 * @returns {{ handleGet, handlePost, handleEnsure }}
 */
export function createPathsRoute(deps) {
  const logger = deps?.logger ?? console;
  const getPaths = deps.getPaths;
  const setPaths = deps.setPaths;
  const ensurePaths = deps.ensurePaths;
  const isAuthorized = deps.isAuthorized ?? (() => true);

  /** 统一的 JSON 回复。 */
  function sendJson(res, code, obj) {
    try {
      const body = JSON.stringify(obj);
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch { /* ignore */ }
  }

  /** 读请求体（限 64KB，防滥用）。 */
  function readBody(req) {
    return new Promise((resolvePromise) => {
      let data = '';
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 65536) { req.destroy(); resolvePromise(null); return; }
        data += chunk;
      });
      req.on('end', () => {
        try { resolvePromise(data ? JSON.parse(data) : {}); }
        catch { resolvePromise(null); }
      });
      req.on('error', () => resolvePromise(null));
    });
  }

  /** GET：返回「功能 → 路径」清单（2026-12-06 重做）。 */
  async function handleGet(req, res) {
    if (!isAuthorized(req)) {
      // ★ 诊断用（2026-12-06）：把收到的头和期望值一起返回，便于定位 403 原因。
      //   定位完会删掉这行细节。
      const h = req?.headers ?? {};
      return sendJson(res, 403, {
        ok: false,
        error: 'forbidden',
        diag: {
          headerNames: Object.keys(h),
          tokenHeader: String(h['x-bnn-token'] ?? h['X-Bnn-Token'] ?? '').slice(0, 8),
          method: String(req?.method || ''),
          url: String(req?.url || ''),
        },
      });
    }
    try {
      const raw = typeof getPaths === 'function' ? getPaths() : [];
      // getPaths 现在返回数组（功能项列表）；兼容旧的 {key:{value}} 对象
      const items = Array.isArray(raw)
        ? raw
        : Object.entries(raw).map(([key, info]) => ({
            key,
            label: key,
            group: 'system',
            kind: 'directory',
            value: String(info?.value ?? info ?? ''),
            raw: String(info?.value ?? info ?? ''),
            readonly: true,
            note: '',
            exists: Boolean(info?.value) && existsSync(String(info.value)),
            source: String(info?.source ?? 'derived'),
          }));
      return sendJson(res, 200, { ok: true, items, count: items.length });
    } catch (err) {
      logger?.warn?.('[paths-route] GET 失败: ' + (err instanceof Error ? err.message : String(err)));
      return sendJson(res, 500, { ok: false, error: 'read-failed' });
    }
  }

  /** POST：改路径。只接受白名单键。 */
  async function handlePost(req, res) {
    if (!isAuthorized(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
    const body = await readBody(req);
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'bad-json' });

    const patch = {};
    const rejected = [];
    for (const [k, v] of Object.entries(body)) {
      if (!EDITABLE_KEYS.includes(k)) { rejected.push(k); continue; }
      const s = String(v ?? '').trim();
      if (!s) continue;                       // 空串 = 不修改
      if (!s.startsWith('/')) { rejected.push(k); continue; }  // 只接受绝对路径
      patch[k] = s;
    }
    if (!Object.keys(patch).length) {
      return sendJson(res, 400, { ok: false, error: 'nothing-to-change', rejected });
    }

    try {
      const next = typeof setPaths === 'function' ? setPaths(patch) : [];
      // 改完立刻校验：返回「不存在的项」让 UI 提示
      const items = Array.isArray(next) ? next : [];
      const missing = items.filter((x) => x && x.exists === false).map((x) => ({ key: x.key, label: x.label, value: x.value }));
      logger?.info?.('[paths-route] 已更新: ' + Object.keys(patch).join(', '));
      return sendJson(res, 200, { ok: true, changed: Object.keys(patch), rejected, missing, count: items.length });
    } catch (err) {
      logger?.warn?.('[paths-route] POST 失败: ' + (err instanceof Error ? err.message : String(err)));
      return sendJson(res, 500, { ok: false, error: 'write-failed' });
    }
  }

  /** POST /ensure：按当前配置建目录。 */
  async function handleEnsure(req, res) {
    if (!isAuthorized(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
    const body = await readBody(req);
    const keys = Array.isArray(body?.keys) ? body.keys.map(String) : [];
    if (!keys.length) return sendJson(res, 400, { ok: false, error: 'no-keys' });
    if (typeof ensurePaths !== 'function') return sendJson(res, 500, { ok: false, error: 'not-supported' });
    try {
      const r = ensurePaths(keys);
      return sendJson(res, 200, { ok: true, created: r.created ?? [], existed: r.existed ?? [] });
    } catch (err) {
      logger?.warn?.('[paths-route] ensure 失败: ' + (err instanceof Error ? err.message : String(err)));
      return sendJson(res, 500, { ok: false, error: 'ensure-failed' });
    }
  }

  return { handleGet, handlePost, handleEnsure };
}

export default { createPathsRoute, EDITABLE_KEYS };
