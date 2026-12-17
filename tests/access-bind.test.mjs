/**
 * `AccessControl.bind` 与 origin 的读取。
 *
 * 线上事故：runtime 的 setup 回调里调用 `this.access.bind(agent, {kind, peerId})`，
 * 而微信版根本没实现 bind —— 于是**每条消息都在创建 agent 的 setup 阶段抛
 * TypeError，模型根本没被调用**。表现为：能收、能归档、一条不回，
 * debug.log 里是 `this.access.bind is not a function`。
 *
 * 顺带锁住另一个同类问题：`originOf` 原本只有 static，而 tools.mjs 用实例调用
 * （`runtime.access.originOf(...)`），实例上取不到 static，三个工具直接 TypeError。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const LIB = new URL('../lib/', import.meta.url).href;
const ALIASES = { idsOf: (id) => (id === 'lijiancheng1992' ? ['lijiancheng1992', 'freakojc'] : [id]) };

test('bind 记录会话来源，owner 微信号也能判定 isManager', async () => {
  const { AccessControl } = await import(LIB + 'access.mjs');
  const access = new AccessControl({ ownerIds: ['freakojc'] }, { aliases: ALIASES });
  const agent = {};
  access.bind(agent, { kind: 'private', peerId: 'lijiancheng1992' });
  const origin = access.originOf(agent);
  assert.equal(origin.kind, 'private');
  assert.equal(origin.peerId, 'lijiancheng1992');
  assert.equal(origin.isManager, true, 'ownerIds 填的是微信号，别名解析后要认');
});

test('bind 对冻结的 agent 也生效（弱映射兜底）', async () => {
  const { AccessControl } = await import(LIB + 'access.mjs');
  const access = new AccessControl({ ownerIds: [] }, { aliases: ALIASES });
  const frozen = Object.freeze({});
  assert.doesNotThrow(() => access.bind(frozen, { kind: 'group', peerId: '246386250@chatroom' }));
  assert.equal(access.originOf(frozen).kind, 'group');
  assert.equal(access.originOf(frozen).isManager, false);
});

test('bind 之后 guard 才能区分「管理员私聊」和「普通会话」', async () => {
  const { AccessControl } = await import(LIB + 'access.mjs');
  const access = new AccessControl({ ownerIds: ['freakojc'] }, { aliases: ALIASES });
  const owner = {};
  access.bind(owner, { kind: 'private', peerId: 'lijiancheng1992' });
  assert.equal(access.guard({ name: 'wx_send_message', agent: owner }), undefined);

  const stranger = {};
  access.bind(stranger, { kind: 'private', peerId: 'wxid_stranger' });
  const denied = access.guard({ name: 'wx_send_message', agent: stranger });
  assert.equal(typeof denied, 'string');
  assert.match(denied, /只能在本机 Harness 或管理员私聊/);
});

test('originOf 在实例上必须可用（tools.mjs 的三个工具靠它）', async () => {
  const { AccessControl } = await import(LIB + 'access.mjs');
  const access = new AccessControl({});
  assert.equal(typeof access.originOf, 'function', '实例上取不到 static，会 TypeError');
  assert.deepEqual(access.originOf({}), null);
  assert.deepEqual(access.originOf(undefined), null);
});

test('setup 回调不再因 access.bind 抛 TypeError（复现线上栈的调用点）', async () => {
  const { WechatRuntime } = await import(LIB + 'runtime.mjs');
  const { normalizeConfig, bootstrapConfig } = await import(LIB + 'config.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-bind-'));
  try {
    const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), join(dir, 'config.json'));
    cfg.access.privateMode = 'allowlist';
    cfg.access.privateIds = ['freakojc'];
    const runtime = new WechatRuntime(cfg, {
      ctx: {}, createUserMessage: () => ({}),
      client: { async contact() { throw Object.assign(new Error('not found'), { status: 404 }); } },
      logger: { warn() {}, info() {} },
    });
    // 线上栈就是这一行：setup (runtime.mjs) this.access.bind(agent, {...})
    assert.doesNotThrow(() => runtime.access.bind({}, { kind: 'private', peerId: 'lijiancheng1992' }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 跑真实的 setup 回调。
 *
 * 线上第一次失败就死在这段里的 `access.bind`。仅测 bind 本身不够 ——
 * setup 里还要 systemPrompt.section、tools.restrict、能力清单，
 * 任何一处抛错都会让「消息归档但一条不回」。所以这里用一个假宿主，
 * 把 recordFor() 走到 agent 创建成功为止。
 */
test('recordFor 的 setup 全流程在假宿主上跑通', async () => {
  const { WechatRuntime } = await import(LIB + 'runtime.mjs');
  const { normalizeConfig, bootstrapConfig } = await import(LIB + 'config.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'wxa-setup-'));
  try {
    const cfg = normalizeConfig(bootstrapConfig({ token: 'a'.repeat(64) }), join(dir, 'config.json'));
    cfg.dataDir = dir;
    cfg.access.privateMode = 'allowlist';
    cfg.access.privateIds = ['freakojc'];
    cfg.life = { ...cfg.life, enabled: false };
    const sections = [];
    const restrictCalls = [];
    const ctx = {
      agents: {
        create: async (opts) => {
          const agentCtx = {
            systemPrompt: {
              section: (spec) => { sections.push(String(spec?.name ?? '')); },
              suppressRuntimeContext: () => {},
            },
            tools: { restrict: (r) => { restrictCalls.push(r); } },
          };
          const agent = {
            whenIdle: async () => {}, cancel: () => {}, dispose: async () => {},
            model: { select: () => {} },
          };
          await opts.setup(agentCtx, agent);
          return { agent, dispose: async () => {}, prompt: async () => ({}) };
        },
      },
    };
    const runtime = new WechatRuntime(cfg, {
      ctx, createUserMessage: (x) => x,
      client: { async contact() { return { username: 'lijiancheng1992', alias: 'freakojc', nickname: '大表哥' }; } },
      logger: { warn() {}, info() {} },
    });
    const message = {
      kind: 'private', peerId: 'lijiancheng1992', senderId: 'lijiancheng1992',
      text: '你好', messageId: 'm-1', serverId: 's-1', time: Math.floor(Date.now() / 1000),
      images: [], stickers: [], mentioned: false, replyId: '',
    };
    const record = await runtime.recordFor(message);
    assert.ok(record.agent, 'agent 应当建出来');
    assert.ok(sections.includes('wechat-access-persona'), '人格段必须注入');
    assert.ok(sections.includes('wechat-access-capabilities'), '能力段必须注入');
    assert.equal(restrictCalls.length, 1, '非管理员会话要 restrict 工具');
    // setup 里 bind 过一次，recordFor 结尾又对 handle.agent bind 了一次（带 senderId）
    const origin = runtime.access.originOf(record.agent);
    assert.equal(origin.peerId, 'lijiancheng1992');
    assert.equal(origin.senderId, 'lijiancheng1992', '群里要按具体的人取表情包 / 绑 Steam');
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
