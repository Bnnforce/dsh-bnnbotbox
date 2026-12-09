/**
 * memory-route — 记忆数据管理端点（2026-12-09）
 *
 * ← 模板：paths-route.js（同一套授权 + 响应格式）
 *
 * 三个端点：
 *
 *   GET  /bnnbotbox/memory
 *     → { ok, sources:[{id,label,desc,files,bytes,roots}], total:{files,bytes} }
 *       不带 file 参数时返回「有哪些记忆、各多少」的概览。
 *
 *   GET  /bnnbotbox/memory?source=facts&file=xxx
 *     → { ok, content, size, truncated, writable, path }
 *       带 source 时返回该来源下的**文件清单**；
 *       再带 file（相对路径）时返回内容。
 *
 *   POST /bnnbotbox/memory
 *     ← { path: '/abs/path', content: '...' }
 *     → { ok, backup }
 *       写一个记忆文件（写前自动备份）。
 *
 *   POST /bnnbotbox/memory  ← { action: 'delete', paths: ['/abs/1','/abs/2'] }
 *     → { ok, deleted:[...], failed:[...], trashRoot }
 *       批量软删除：文件移进回收站（memory-trash/），不直接销毁。
 *
 * ── 安全 ──────────────────────────────────────────────────────────────────
 *
 *   · 与设置页同一套令牌（x-bnn-token）
 *   · 路径必须落在已知记忆根目录内（memory-store.validatePath）
 *   · 只允许 .md/.txt/.json/.jsonl 写入
 *   · 删除 = 软删除（移进 state/memory-trash/，可找回）
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { scanAll, buildSources, validatePath, readMemory, writeMemory, deleteMemory } from './memory-store.js';

const MAX_BODY = 4 * 1024 * 1024;

function sendJson(res, code, obj) {
  try {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  } catch { try { res.writeHead(500); res.end('{}'); } catch {} }
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve2) => {
    let buf = '';
    let over = false;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve2(over ? null : buf);
    };
    try {
      req.on('data', (c) => {
        if (over) return;
        buf += c;
        if (buf.length > limit) { over = true; done(); }
      });
      req.on('end', done);
      req.on('error', done);
    } catch { done(); }
  });
}

/** 列某个来源下的文件清单。 */
function listSourceFiles(source, baseRoot) {
  const out = [];
  const walk = (dir, dep) => {
    if (dep > 5) return;
    let es; try { es = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (e.name.startsWith('.')) continue;
      const fp = join(dir, e.name);
      if (e.isDirectory()) { walk(fp, dep + 1); continue; }
      let st; try { st = statSync(fp); } catch { continue; }
      out.push({ abs: fp, path: fp, rel: relative(baseRoot, fp), size: st.size, mtime: st.mtimeMs, writable: ['.md','.txt','.json','.jsonl'].includes(extname(fp).toLowerCase()) });
    }
  };
  for (const r of (source.roots || [])) walk(r, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/**
 * 归一化路径：兼容两种形态。
 *
 * 2026-12-09 修（实测「没有找到记忆数据」）：
 *   pathTable.getTable() 返回**数组**（[{key,label,value,...}]），
 *   而 buildSources 要**扁平对象**（{bot:'/x', card:'/y'}）。
 *   直接传数组 -> paths.bot 是 undefined -> 来源为空 -> 面板空白。
 */
function flattenPaths(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (const row of raw) {
      if (row && row.key && row.value) out[String(row.key)] = String(row.value);
    }
    return out;
  }
  if (typeof raw === 'object') return raw;
  return {};
}
export function createMemoryRoute(deps) {
  const { logger, getPaths, isAuthorized, backupDir } = deps;

  /** GET：概览 or 文件清单 or 文件内容。 */
  async function handleGet(req, res) {
    if (!isAuthorized(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
    try {
      const u = new URL(String(req?.url || '/'), 'http://x');
      const paths = flattenPaths(typeof getPaths === 'function' ? getPaths() : {});
      const sourceId = String(u.searchParams.get('source') || '').trim();
      const fileRel = String(u.searchParams.get('file') || '').trim();

      // ① 概览
      if (!sourceId) {
        const r = scanAll(paths);
        return sendJson(res, 200, {
          ok: true,
          sources: r.sources.map(s => ({ id: s.id, label: s.label, desc: s.desc, files: s.files, bytes: s.bytes, roots: s.roots })),
          total: r.total,
        });
      }

      // ② 找来源
      const sources = buildSources(paths);
      const src = sources.find(s => s.id === sourceId);
      if (!src) return sendJson(res, 404, { ok: false, error: 'unknown-source' });

      // ③ 文件清单
      if (!fileRel) {
        const base = src.roots[0] || '';
        const files = listSourceFiles(src, base);
        return sendJson(res, 200, { ok: true, source: src.id, label: src.label, roots: src.roots, files: files.map(f => ({ path: f.path, rel: f.rel, size: f.size, mtime: f.mtime, writable: f.writable })) });
      }

      // ④ 文件内容
      let abs = fileRel;
      if (!abs.startsWith('/')) {
        // 相对路径：在每个 root 下找
        let found = '';
        for (const r of src.roots) {
          const cand = join(r, fileRel);
          if (existsSync(cand)) { found = cand; break; }
        }
        if (!found) return sendJson(res, 404, { ok: false, error: 'file-not-found' });
        abs = found;
      }
      const rr = readMemory(paths, abs);
      if (!rr.ok) return sendJson(res, 400, { ok: false, error: rr.error });
      return sendJson(res, 200, { ok: true, path: abs, rel: relative(src.roots[0] || '', abs), content: rr.content, size: rr.size, truncated: rr.truncated, writable: rr.writable });
    } catch (err) {
      logger?.warn?.('[memory-route] GET 失败: ' + (err instanceof Error ? err.message : String(err)));
      return sendJson(res, 500, { ok: false, error: 'read-failed' });
    }
  }

  /** POST：写文件。 */
  async function handlePost(req, res) {
    if (!isAuthorized(req)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
    const raw = await readBody(req);
    if (!raw) return sendJson(res, 400, { ok: false, error: 'body-too-large-or-empty' });
    let body;
    try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { ok: false, error: 'bad-json' }); }
    const action = String(body?.action || '').trim();
    // 批量（软）删除：{ action:'delete', paths:[...] }
    if (action === 'delete') {
      const items = Array.isArray(body?.paths) ? body.paths.map(String) : [];
      if (!items.length) return sendJson(res, 400, { ok: false, error: 'missing-paths' });
      try {
        const paths = flattenPaths(typeof getPaths === 'function' ? getPaths() : {});
        const r = deleteMemory(paths, items, backupDir || '');
        if (!r.ok && !r.deleted.length) return sendJson(res, 400, { ok: false, error: 'nothing-deleted' });
        logger?.info?.('[memory-route] 已软删除 ' + r.deleted.length + ' 个文件 → ' + r.trashRoot);
        return sendJson(res, 200, { ok: true, deleted: r.deleted, failed: r.failed, trashRoot: r.trashRoot });
      } catch (err) {
        logger?.warn?.('[memory-route] delete 失败: ' + (err instanceof Error ? err.message : String(err)));
        return sendJson(res, 500, { ok: false, error: 'delete-failed' });
      }
    }
    const p = String(body?.path || '').trim();
    const content = typeof body?.content === 'string' ? body.content : null;
    if (!p) return sendJson(res, 400, { ok: false, error: 'missing-path' });
    if (content === null) return sendJson(res, 400, { ok: false, error: 'missing-content' });
    try {
      const paths = flattenPaths(typeof getPaths === 'function' ? getPaths() : {});
      const r = writeMemory(paths, p, content, backupDir || '');
      if (!r.ok) return sendJson(res, 400, { ok: false, error: r.error });
      logger?.info?.('[memory-route] 已写入: ' + p);
      return sendJson(res, 200, { ok: true, backup: r.backup || '', path: resolve(p) });
    } catch (err) {
      logger?.warn?.('[memory-route] POST 失败: ' + (err instanceof Error ? err.message : String(err)));
      return sendJson(res, 500, { ok: false, error: 'write-failed' });
    }
  }

  return { handleGet, handlePost };
}

export default { createMemoryRoute };