/**
 * 首次配置（/bootstrap）的回归测试。
 *
 * 线上事故：面板把用户填的 baseUrl 和 token POST 上来，服务端只取了
 * ownerIds/selfId，token 永远是模板里的空串，于是 normalizeConfig 每次都回
 * 「请配置 agent-wechat 的 API token（wx tokens create 生成，至少 16 位）」。
 * 用户无论贴哪个合法 token 都过不去，插件卡在首次配置屏。
 *
 * 这里直接跑真实的 HTTP 处理函数（不 mock 校验逻辑），确保「提交 → 落盘」这条链
 * 真的把 token 写进了配置文件。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const TOKEN = 'a94a324386cbdfd1160d62ffe4b84a4af7dc8b81b2ecffad02f7d022aa01c789';

/** 造一个最小的 webServer + req + res，把 registerUi 注册的路由跑起来。 */
async function serve(configPath, { path, method = 'POST', body, remoteAddress = '127.0.0.1', host = '127.0.0.1:56744' }) {
  const { registerUi } = await import('../lib/ui.mjs');
  const routes = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => (name === 'webServer' ? { register: (route) => { routes.set(route.path, route.handler); return () => {}; } } : undefined),
  };
  const dispose = registerUi(ctx, null, configPath);

  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  const req = {
    method,
    socket: { remoteAddress },
    headers: { host, origin: `http://${host}` },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
  let status = 0;
  let text = '';
  const res = {
    writeHead(code) { status = code; },
    end(payload) { text = String(payload ?? ''); },
  };
  try {
    await routes.get(path)(req, res);
  } finally {
    try { await dispose?.(); } catch { /* 测试里无所谓 */ }
  }
  return { status, json: JSON.parse(text || '{}') };
}

async function tempConfig() {
  const dir = await mkdtemp(join(tmpdir(), 'wxa-boot-'));
  return { dir, configPath: join(dir, 'config.json') };
}

test('/bootstrap 会把面板提交的 token 与地址写进配置文件', async () => {
  const { dir, configPath } = await tempConfig();
  try {
  const res = await serve(configPath, {
    path: '/dsh-wechat/api/bootstrap',
    body: { ownerIds: [], baseUrl: 'http://127.0.0.1:6174/v1', token: TOKEN },
  });
  assert.equal(res.status, 200, `期望生成成功，实际：${JSON.stringify(res.json)}`);

  const raw = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(raw.wechat.token, TOKEN, 'token 必须原样落盘');
  assert.equal(raw.wechat.baseUrl, 'http://127.0.0.1:6174/v1');
  // 登录状态必须由 runtime 现算，不能落盘（否则永远停留在「还没连上微信」）。
  assert.equal(raw.loginPending, undefined, '不应把 loginPending 写进配置');

    // 落盘的内容必须能被插件自己读起来 —— 否则只是把错误推迟到重载插件之后。
    const { normalizeConfig } = await import('../lib/config.mjs');
    const cfg = normalizeConfig(raw, configPath);
    assert.equal(cfg.wechat.token, TOKEN);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('/bootstrap 容忍首尾空白，但不会把空白存进 token', async () => {
  const { dir, configPath } = await tempConfig();
  try {
    const res = await serve(configPath, {
      path: '/dsh-wechat/api/bootstrap',
      body: { baseUrl: 'http://127.0.0.1:6174/v1/', token: `  ${TOKEN}  ` },
    });
    assert.equal(res.status, 200);
    const raw = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(raw.wechat.token, TOKEN);
    // 尾部斜杠被规范化；默认端口路径保持 /v1。
    assert.equal(raw.wechat.baseUrl, 'http://127.0.0.1:6174/v1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('/bootstrap 缺 token 时明确报错且不写文件', async () => {
  const { dir, configPath } = await tempConfig();
  try {
    const res = await serve(configPath, {
      path: '/dsh-wechat/api/bootstrap',
      body: { baseUrl: 'http://127.0.0.1:6174/v1', token: '   ' },
    });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /API token/);
    await assert.rejects(() => readFile(configPath, 'utf8'), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('/bootstrap 拒绝非回环来源', async () => {
  const { dir, configPath } = await tempConfig();
  try {
    const res = await serve(configPath, {
      path: '/dsh-wechat/api/bootstrap',
      body: { baseUrl: 'http://10.0.0.9:6174/v1', token: TOKEN },
      remoteAddress: '10.0.0.9',
      host: '10.0.0.9:56744',
    });
    assert.equal(res.status, 403);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('/bootstrap 拒绝非本机地址的守护进程', async () => {
  const { dir, configPath } = await tempConfig();
  try {
    const res = await serve(configPath, {
      path: '/dsh-wechat/api/bootstrap',
      body: { baseUrl: 'http://192.168.1.20:6174/v1', token: TOKEN },
    });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /本机|127\.0\.0\.1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loginPending 跟随 runtime 实时状态，而不是配置里的旧标记', async () => {
  const { dir, configPath } = await tempConfig();
  try {
    const { writeFile } = await import('node:fs/promises');
    // 旧版本写进盘里的 loginPending：没有任何代码会清除它。
    await writeFile(configPath, JSON.stringify({
      loginPending: true,
      wechat: { token: TOKEN, baseUrl: 'http://127.0.0.1:6174/v1' },
    }, null, 2), 'utf8');

    const { registerUi } = await import('../lib/ui.mjs');
    const routes = new Map();
    const ctx = {
      logger: { info() {}, warn() {} },
      get: (name) => (name === 'webServer' ? { register: (route) => { routes.set(route.path, route.handler); return () => {}; } } : undefined),
    };
    const getState = async (runtime) => {
      const dispose = registerUi(ctx, runtime, configPath);
      try {
        const req = {
          method: 'GET', socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:56744' }, async *[Symbol.asyncIterator]() {},
        };
        let text = '';
        await routes.get('/dsh-wechat/api/state')(req, { writeHead() {}, end: (p) => { text = String(p ?? ''); } });
        return JSON.parse(text);
      } finally { try { await dispose?.(); } catch { /* ok */ } }
    };

    // 没连上 → 引导页；连上了 → 必须离开那一屏。
    assert.equal((await getState({ connected: false })).loginPending, true);
    assert.equal((await getState({ connected: true })).loginPending, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
