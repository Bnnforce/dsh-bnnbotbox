import { pathToFileURL } from 'node:url';
let pass = 0, fail = 0;
const ok = (c, n, x) => (c ? (pass++, console.log('  ✅', n)) : (fail++, console.log('  ❌', n, x ? '| ' + x : '')));

const m = await import(pathToFileURL('/data/data/com.dsharnessmobile.shell/files/home/.dsh/plugins/dsh-bnnbotbox/lib/index.js').href);

console.log('=== L1 总开关：enabled=false 时必须停一切业务 ===');
{
  const logs = [];
  const reg = new Map([['life-stream', {}], ['r4-own-time', {}], ['guideline-refresh', {}]]);
  globalThis[Symbol.for('dsh.taskcenter.registry.v1')] = reg;

  const ctx = {
    logger: { info: (s) => logs.push(s), warn: (s) => logs.push(s) },
    fiber: { entry: { options: { id: 'bnnbotbox' } } },
    on: () => {}, inject: () => {}, get: () => undefined,
  };

  const ret = m.apply(ctx, { enabled: false });
  ok(ret === undefined, 'apply 返回 undefined（cordis 要求）');
  ok(reg.size === 0, '★ 任务执行器已全部摘除（旧实现不摘 ⇒ 任务空转写 unknown-run）',
    '剩余 ' + reg.size + ' 个: ' + [...reg.keys()].join(','));
  ok(logs.some((s) => /L1 总开关关闭/.test(s)), '有明确的关闭日志');
  ok(!logs.some((s) => /persona 模块已启动/.test(s)), 'persona 模块未启动');
  ok(!logs.some((s) => /memory 模块已启动/.test(s)), 'memory 模块未启动');
}

console.log('=== L1 总开关：enabled=true 时业务正常启动 ===');
{
  const logs = [];
  const reg = new Map();
  globalThis[Symbol.for('dsh.taskcenter.registry.v1')] = reg;
  const ctx = {
    logger: { info: (s) => logs.push(s), warn: (s) => logs.push(s) },
    fiber: { entry: { options: { id: 'bnnbotbox' } } },
    on: () => {}, inject: () => {}, get: () => undefined,
  };
  try { m.apply(ctx, { enabled: true }); } catch { /* 假 ctx 会缺服务，不影响断言 */ }
  ok(!logs.some((s) => /L1 总开关关闭/.test(s)), 'enabled=true 不走关闭分支');
}

console.log('');
console.log('[box-switch-test] ' + pass + ' 通过 / ' + fail + ' 失败');
if (fail > 0) process.exit(1);
