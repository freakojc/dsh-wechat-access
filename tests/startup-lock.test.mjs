/**
 * 数据目录锁的启动行为。
 *
 * 线上事故：用户重启 DSH 时，上一个进程还没退干净（锁心跳仍是「新鲜」的），
 * 新实例拿锁失败 → `apply()` 抛错 → 已注册的工具被注销、面板只剩一句
 * 「插件连不到 agent-wechat 守护进程，或者那个账号还没登录」。
 * 守护进程和微信其实都好好的，真正的原因（锁被占用）完全不可见。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const LIB = new URL('../lib/', import.meta.url).href;

async function makeRuntime(dir, { lockRetryMs = 0 } = {}) {
  const { WechatRuntime } = await import(LIB + 'runtime.mjs');
  const { normalizeConfig, bootstrapConfig } = await import(LIB + 'config.mjs');
  const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), join(dir, 'config.json'));
  cfg.dataDir = dir;
  const runtime = new WechatRuntime(cfg, {
    ctx: { logger: {}, get: () => undefined, on: () => {}, tools: { register: () => () => {}, guard: () => () => {} }, agents: { create: async () => ({}) } },
    createUserMessage: (x) => x,
    logger: { warn() {}, info() {} },
  });
  runtime.lockRetryMs = lockRetryMs;
  return runtime;
}

test('锁被活着进程占用：重试后失败，并把原因写进 bootError', async () => {
  const { acquireLock } = await import(LIB + 'lock.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-lock-'));
  const release = await acquireLock(dir, {});
  try {
    const runtime = await makeRuntime(dir, { lockRetryMs: 150 });
    await assert.rejects(() => runtime.start(), (error) => {
      assert.equal(error.code, 'LOCK_HELD');
      return true;
    });
    assert.equal(runtime.bootErrorCode, 'LOCK_HELD', '面板据此显示「启动失败（LOCK_HELD）」而不是笼统的没连上');
    assert.match(runtime.bootError, /另一个 DSH 实例占用/);
    assert.ok(runtime.lockOwner?.pid, '要能告诉用户是哪个进程占着锁');
  } finally {
    try { await release?.(); } catch { /* ok */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test('锁属于已死进程：即使心跳很新也直接接管', async () => {
  const { acquireLock } = await import(LIB + 'lock.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-lock2-'));
  try {
    // 心跳写成「刚刚」，但 pid 一定不存在 —— 这正是崩溃后被 kill 的现场。
    await writeFile(join(dir, 'runtime.lock'), JSON.stringify({
      version: 2, pid: 999_999, token: 'dead', hostname: 'x',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }), 'utf8');
    const release = await acquireLock(dir, { retries: 1 });
    assert.equal(typeof release, 'function');
    const owner = JSON.parse(await readFile(join(dir, 'runtime.lock'), 'utf8'));
    assert.notEqual(owner.pid, 999_999, '应当写入自己的锁');
    await release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
