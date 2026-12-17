/**
 * 微信号 / 备注 → 会话 ID 的解析。
 *
 * 真实场景：联系人的 username 是 `lijiancheng1992`（历史微信号，协议层标识），
 * 现在对外显示的微信号是 `freakojc`（alias），昵称「大表哥」。
 * 消息的 senderId 永远是 username，所以白名单里写微信号必须靠这层解析。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIB = new URL('../lib/', import.meta.url).href;

const CONTACT = {
  username: 'lijiancheng1992',
  alias: 'freakojc',
  remark: '',
  nickname: '大表哥',
};

function fakeClient(contact = CONTACT) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async contact(username) {
      calls += 1;
      if (String(username) !== CONTACT.username) {
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      return contact;
    },
  };
}

test('解析出 username / 微信号 / 备注 / 昵称，并缓存（只查一次）', async () => {
  const { PeerAliasResolver } = await import(LIB + 'peer-alias.mjs');
  const client = fakeClient();
  const resolver = new PeerAliasResolver(client, { logger: { warn() {} } });

  assert.deepEqual(resolver.idsOf(CONTACT.username), [CONTACT.username], '没查过时只认自己');
  const ids = await resolver.resolve(CONTACT.username);
  assert.deepEqual(ids, ['lijiancheng1992', 'freakojc', '大表哥']);
  assert.equal(resolver.has(CONTACT.username), true);
  assert.deepEqual(resolver.idsOf(CONTACT.username), ids, '之后同步读缓存即可');

  await resolver.resolve(CONTACT.username);
  assert.equal(client.calls, 1, '缓存命中时不该再打通讯录接口');
});

test('并发解析同一个人只发一次请求', async () => {
  const { PeerAliasResolver } = await import(LIB + 'peer-alias.mjs');
  const client = fakeClient();
  const resolver = new PeerAliasResolver(client, { logger: { warn() {} } });
  const [a, b, c] = await Promise.all([
    resolver.resolve(CONTACT.username), resolver.resolve(CONTACT.username), resolver.resolve(CONTACT.username),
  ]);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal(client.calls, 1);
});

test('通讯录查询失败时退化成「只认 ID」，并按 retryMs 重试', async () => {
  const { PeerAliasResolver } = await import(LIB + 'peer-alias.mjs');
  let calls = 0;
  const failing = {
    async contact() { calls += 1; throw new Error('HTTP 503'); },
  };
  const resolver = new PeerAliasResolver(failing, { logger: { warn() {} }, retryMs: 0 });
  assert.deepEqual(await resolver.resolve(CONTACT.username), [CONTACT.username]);
  assert.equal(resolver.has(CONTACT.username), false, '失败不能当成解析成功');
  await resolver.resolve(CONTACT.username);
  assert.equal(calls, 2, 'retryMs 到了就要重新试');
});

test('群 ID 不查通讯录（群没有 alias，按名字匹配会误伤同名群）', async () => {
  const { PeerAliasResolver } = await import(LIB + 'peer-alias.mjs');
  const client = fakeClient();
  const resolver = new PeerAliasResolver(client, { logger: { warn() {} } });
  const ids = await resolver.resolve('246386250@chatroom');
  assert.deepEqual(ids, ['246386250@chatroom']);
  assert.equal(client.calls, 0);
});

test('白名单填微信号经解析后命中；拉黑微信号也真的能拉黑', async () => {
  const { allowConversation, bootstrapConfig, normalizeConfig } = await import(LIB + 'config.mjs');
  const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), 'C:\\t\\c.json');
  const aliases = ['lijiancheng1992', 'freakojc', '大表哥'];

  cfg.access.privateMode = 'allowlist';
  cfg.access.privateIds = ['freakojc'];
  assert.equal(allowConversation(cfg, 'private', 'lijiancheng1992', 'lijiancheng1992', aliases), true);

  cfg.access.blockedUsers = ['freakojc'];
  assert.equal(allowConversation(cfg, 'private', 'lijiancheng1992', 'lijiancheng1992', aliases), false,
    '按微信号拉黑必须生效，否则改过 ID 的人可以绕过黑名单');
});

test('管理员判断认微信号（AccessControl.isOwner）', async () => {
  const { AccessControl } = await import(LIB + 'access.mjs');
  const config = { ownerIds: ['freakojc'] };
  const aliases = { idsOf: (id) => (id === 'lijiancheng1992' ? ['lijiancheng1992', 'freakojc'] : [id]) };
  const access = new AccessControl(config, { aliases });

  assert.equal(access.isOwner(null), true, '本机 Harness 视为管理员');
  assert.equal(access.isOwner({ kind: 'private', peerId: 'lijiancheng1992' }), true, '填微信号也要认');
  assert.equal(access.isOwner({ kind: 'private', peerId: 'wxid_stranger' }), false);
  assert.equal(access.isOwner({ kind: 'group', peerId: '246386250@chatroom' }), false, '群里不算管理员');
});

test('AccessControl 没传别名缓存时退化为精确匹配', async () => {
  const { AccessControl } = await import(LIB + 'access.mjs');
  const access = new AccessControl({ ownerIds: ['lijiancheng1992'] });
  assert.equal(access.isOwner({ kind: 'private', peerId: 'lijiancheng1992' }), true);
  assert.equal(access.isOwner({ kind: 'private', peerId: 'freakojc' }), false);
});

test('runtime 准入：白名单填微信号时，带旧 username 的消息被放行；陌生人不放行', async () => {
  const { WechatRuntime } = await import(LIB + 'runtime.mjs');
  const { normalizeConfig, bootstrapConfig } = await import(LIB + 'config.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-admit-'));
  try {
    const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), join(dir, 'config.json'));
    cfg.access.privateMode = 'allowlist';
    cfg.access.privateIds = ['freakojc'];
    cfg.access.groupMode = 'allowlist';
    cfg.access.groupIds = [];
    const runtime = new WechatRuntime(cfg, {
      ctx: {}, createUserMessage: () => ({}), client: fakeClient(), logger: { warn() {}, info() {} },
    });

    const mine = await runtime.admitFor({ kind: 'private', peerId: CONTACT.username, senderId: CONTACT.username });
    assert.ok(mine.aliasIds.includes('freakojc'), '要解析出对方的微信号');
    assert.equal(mine.admitted, true, '白名单里填微信号就必须放行');

    const stranger = await runtime.admitFor({ kind: 'private', peerId: 'wxid_stranger', senderId: 'wxid_stranger' });
    assert.equal(stranger.admitted, false, '不在名单里的人仍然不回');

    const group = await runtime.admitFor({ kind: 'group', peerId: '246386250@chatroom', senderId: CONTACT.username });
    assert.equal(group.admitted, false, '群没进白名单就不收');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('admittedFor 是 accept / reply / restore 共用的判定（白名单填微信号要放行）', async () => {
  const { WechatRuntime } = await import(LIB + 'runtime.mjs');
  const { normalizeConfig, bootstrapConfig } = await import(LIB + 'config.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-admit2-'));
  try {
    const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), join(dir, 'config.json'));
    cfg.access.privateMode = 'allowlist';
    cfg.access.privateIds = ['freakojc'];
    const runtime = new WechatRuntime(cfg, {
      ctx: {}, createUserMessage: () => ({}), client: fakeClient(), logger: { warn() {}, info() {} },
    });
    const mine = await runtime.admittedFor('private', CONTACT.username, CONTACT.username);
    assert.equal(mine.admitted, true, 'reply() 与 restorePending() 都调这个方法，必须认微信号');
    const stranger = await runtime.admittedFor('private', 'wxid_x', 'wxid_x');
    assert.equal(stranger.admitted, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('诊断日志落在微信自己的目录，而不是 QQ 版残留路径', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wxa-log-'));
  const previous = process.env.DSH_WECHAT_CONFIG;
  process.env.DSH_WECHAT_CONFIG = join(dir, 'config.json');
  try {
    const { noteLog, safeLog } = await import(LIB + 'util.mjs');
    noteLog('probe-marker');
    safeLog({ warn() {} }, 'reply failed', new Error('boom'));
    const text = await readFile(join(dir, 'debug.log'), 'utf8');
    assert.match(text, /probe-marker/);
    assert.match(text, /reply failed \(Error\).*boom/s);
  } finally {
    if (previous === undefined) delete process.env.DSH_WECHAT_CONFIG;
    else process.env.DSH_WECHAT_CONFIG = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
