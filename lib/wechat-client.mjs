/**
 * agent-wechat `/v1` HTTP 客户端。
 *
 * 这一层取代 dsh-qq-access 里的 `OneBotClient`（lib/onebot.mjs）。两者的差别
 * 不只是换个 URL，而是**请求语义**变了：
 *
 *   OneBot   一个 POST /action 同步返回结果，message_id 直接可用。
 *   agent-wechat  发送是异步 job：202 + queued，要轮询 /sends/{id} 直到
 *                 accepted 才拿得到 localMessageId / serverId。
 *
 * 所以 send() 内部会把 job 等到终态——上层 runtime 拿到的仍然是「一条已确认
 * 发出的消息」，和 QQ 版本的调用形状保持一致，runtime 不用为此改。
 *
 * 认证：Bearer token。token 只读一次配置，不从 argv 或环境里捡。
 */

import { assert, checkSignal, combinedSignal } from './util.mjs';

/** 发送 job 的轮询节奏。accepted 通常在 1–3 秒内到，不需要很密。 */
const SEND_POLL_MS = 400;
const SEND_TIMEOUT_MS = 30_000;

export class WechatApiError extends Error {
  constructor(message, { status = 0, code = '', retryable = false } = {}) {
    super(message);
    this.name = 'WechatApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export class WechatClient {
  /**
   * @param {object} config
   * @param {string} config.baseUrl  形如 http://127.0.0.1:6174/v1
   * @param {string} config.token
   * @param {string} config.accountId
   * @param {number} [config.timeoutMs]
   */
  constructor(config, fetcher = fetch) {
    this.config = config;
    this.fetcher = fetcher;
    this.baseUrl = String(config.baseUrl ?? '').replace(/\/+$/, '');
    this.accountId = String(config.accountId ?? '');
    this.timeoutMs = Number(config.timeoutMs ?? 20_000);
  }

  get accountBase() {
    assert(this.accountId, '尚未确定微信账号 ID');
    return `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}`;
  }

  /**
   * 统一的 JSON 请求。
   *
   * `idempotencyKey` 不是可选项的装饰：agent-wechat 的发送、撤回、群操作
   * 全部要求它，重复用同一个 key 会返回同一个对象——这正是我们想要的
   * 「网络超时后重试不会重复发消息」。
   */
  async #request(method, path, { body, signal, timeoutMs, idempotencyKey, raw = false } = {}) {
    checkSignal(signal);
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    const headers = { Authorization: `Bearer ${this.config.token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    let response;
    try {
      response = await this.fetcher(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: combinedSignal(signal, timeoutMs ?? this.timeoutMs),
      });
    } catch (error) {
      const failure = new WechatApiError(
        `${method} ${path} 请求中断或连接失败；发送类操作请先确认微信是否在线，避免重复发送。`,
        { retryable: true },
      );
      failure.name = error?.name === 'AbortError' || signal?.aborted ? 'AbortError' : 'WechatTransportError';
      failure.cause = error;
      throw failure;
    }

    if (raw) {
      if (!response.ok) throw new WechatApiError(`${path} 返回 HTTP ${response.status}`, { status: response.status });
      return response;
    }

    let text;
    try { text = await response.text(); }
    catch (error) {
      throw new WechatApiError(`${path} 读取响应失败`, { status: response.status, retryable: true });
    }

    let data = null;
    if (text) {
      try { data = JSON.parse(text); }
      catch { throw new WechatApiError(`${path} 返回了无效 JSON：${text.slice(0, 200)}`, { status: response.status }); }
    }

    if (!response.ok) {
      const code = data?.error?.code ?? '';
      const detail = data?.error?.message ?? '';
      const retryable = response.status === 429 || response.status >= 500;
      throw new WechatApiError(
        `${path} 返回 HTTP ${response.status}${code ? `（${code}）` : ''}${detail ? `：${detail}` : ''}`,
        { status: response.status, code, retryable },
      );
    }
    return data;
  }

  // ── 身份 ────────────────────────────────────────────────────────────────

  /**
   * 账号列表。verifyIdentity 用它确认「配置里的 accountId 真的存在且已登录」。
   */
  async accounts(signal) {
    const data = await this.#request('GET', '/accounts?limit=50', { signal });
    return Array.isArray(data?.items) ? data.items : [];
  }

  /**
   * 确认配置的账号真实存在、且 connection 是 online。
   *
   * 这里刻意**不**因为「未登录」就抛异常：插件要能在等扫码登录时启动并显示面板，
   * 和 QQ 版本「未扫码也能挂面板」的行为一致。返回的 authenticated/online
   * 交给 runtime 决定怎么呈现。
   */
  async verifyIdentity(expectedId, signal) {
    const items = await this.accounts(signal);
    const account = expectedId
      ? items.find((a) => String(a.id) === String(expectedId))
      : items.find((a) => a.connection === 'online' && a.authenticated);
    if (!account) {
      return {
        ok: false,
        reason: items.length ? `账号 ${expectedId || '(未指定)'} 不在列表中` : '没有任何微信账号',
        accounts: items,
      };
    }
    return {
      ok: true,
      accountId: String(account.id),
      alias: String(account.alias ?? ''),
      ownUsername: String(account.ownUsername ?? ''),
      authenticated: account.authenticated === true,
      online: account.connection === 'online',
      contactSyncReady: account.contactSyncReady === true,
      accounts: items,
    };
  }

  async capabilities(signal) {
    return this.#request('GET', `${this.accountBase}/capabilities`, { signal });
  }

  // ── 读 ──────────────────────────────────────────────────────────────────

  async threads({ limit = 50, cursor, signal } = {}) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.#request('GET', `${this.accountBase}/threads?${qs}`, { signal });
  }

  async thread(threadId, signal) {
    return this.#request('GET', `${this.accountBase}/threads/${encodeURIComponent(threadId)}`, { signal });
  }

  /**
   * 一个会话的消息。注意返回的是 `{items, nextCursor, asOfEventCursor}`，
   * 新版在前——和历史归档「旧→新」的直觉相反，调用方要自己注意顺序。
   */
  async messages(threadId, { limit = 50, cursor, signal } = {}) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.#request('GET', `${this.accountBase}/threads/${encodeURIComponent(threadId)}/messages?${qs}`, { signal });
  }

  /**
   * 按 messageId 取单条。事件流只给 id，正文要回查。
   *
   * 注意路径层级：单条消息挂在**账号**下，不在 thread 下。
   * `/accounts/{a}/threads/{t}/messages/{id}` 实测对每条消息都返回 404，
   * 而事件流每条 inbound 消息都要经过这里 —— 于是所有入站消息在
   * `accept()` 之前就被丢掉：面板显示在线、归档目录永远空的、一条也不回。
   * 同一份 API 里 media / recall 也都是账号级（`/messages/{id}/media`），
   * 只有这里多套了一层 thread，属于写错了。
   *
   * threadId 仍然保留在签名里：调用方本来就拿着它，且旧版守护进程可能只认
   * thread 级路径，404 时回退一次，避免把老环境直接断掉。
   */
  async message(threadId, messageId, signal) {
    const id = encodeURIComponent(messageId);
    try {
      return await this.#request('GET', `${this.accountBase}/messages/${id}`, { signal });
    } catch (error) {
      const missing = error?.status === 404 || error?.status === 405;
      if (!missing || !threadId) throw error;
      return this.#request(
        'GET',
        `${this.accountBase}/threads/${encodeURIComponent(threadId)}/messages/${id}`,
        { signal },
      );
    }
  }

  /**
   * 跨会话搜索。
   * agent-wechat 用 `query`，不是 QQ 那种本地归档搜索——这是服务端/本地库联查。
   */
  async searchMessages({ query, limit = 20, cursor, signal } = {}) {
    const qs = new URLSearchParams({ query: String(query ?? ''), limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.#request('GET', `${this.accountBase}/messages?${qs}`, { signal });
  }

  async contacts({ search, limit = 50, cursor, signal } = {}) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (search) qs.set('search', String(search));
    if (cursor) qs.set('cursor', cursor);
    return this.#request('GET', `${this.accountBase}/contacts?${qs}`, { signal });
  }

  async contact(username, signal) {
    return this.#request('GET', `${this.accountBase}/contacts/${encodeURIComponent(username)}`, { signal });
  }

  async groups({ limit = 100, cursor, signal } = {}) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.#request('GET', `${this.accountBase}/groups?${qs}`, { signal });
  }

  async group(groupId, signal) {
    return this.#request('GET', `${this.accountBase}/groups/${encodeURIComponent(groupId)}`, { signal });
  }

  async groupMembers(groupId, { limit = 100, search, cursor, signal } = {}) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (search) qs.set('search', String(search));
    if (cursor) qs.set('cursor', cursor);
    return this.#request(
      'GET',
      `${this.accountBase}/groups/${encodeURIComponent(groupId)}/members?${qs}`,
      { signal },
    );
  }

  async groupMember(groupId, memberId, signal) {
    return this.#request(
      'GET',
      `${this.accountBase}/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`,
      { signal },
    );
  }

  /**
   * 一条消息的媒体清单。
   *
   * 注意：消息本体里的 `media` 数组是**空的**，真正的资源要单独查这里。
   * 返回项里有 `contentUrl` / `contentType` / `sha256` / `variant`，
   * 图片通常同时有 standard 和 thumbnail 两份，取 standard。
   */
  async messageMedia(messageId, signal) {
    const data = await this.#request(
      'GET',
      `${this.accountBase}/messages/${encodeURIComponent(messageId)}/media`,
      { signal },
    );
    return Array.isArray(data?.items) ? data.items : [];
  }

  /**
   * 下载一个媒体资源。
   *
   * contentUrl 是**相对路径**（/v1/accounts/.../media/asset_x/content），
   * 要拼回 daemon 的 origin——不能直接丢给 fetch。
   */
  async fetchMedia(contentUrl, signal) {
    const url = contentUrl.startsWith('http')
      ? contentUrl
      : `${new URL(this.baseUrl).origin}${contentUrl}`;
    const response = await this.fetcher(url, {
      headers: { Authorization: `Bearer ${this.config.token}` },
      signal: combinedSignal(signal, 120_000),
    });
    if (!response.ok) throw new WechatApiError(`下载媒体失败：HTTP ${response.status}`, { status: response.status });
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? '',
    };
  }

  /**
   * 一步拿到「一条消息里最适合送进视觉模型的图片」。
   * 优先 standard/original，退回 thumbnail。
   */
  async messageImage(messageId, signal) {
    const items = await this.messageMedia(messageId, signal);
    const images = items.filter((m) => String(m.kind ?? '').toLowerCase() === 'image');
    if (!images.length) return null;
    const rank = (v) => (v === 'original' ? 0 : v === 'standard' ? 1 : v === 'thumbnail' ? 2 : 3);
    const best = images.sort((a, b) => rank(a.variant) - rank(b.variant))[0];
    if (!best?.contentUrl) return null;
    const { bytes, contentType } = await this.fetchMedia(best.contentUrl, signal);
    return { bytes, mediaType: contentType || best.contentType || 'image/jpeg', assetId: best.id, sha256: best.sha256 ?? null };
  }

  async avatar(username, signal) {
    return this.#request('GET', `${this.accountBase}/avatars/${encodeURIComponent(username)}`, { signal, raw: true });
  }

  // ── 发 ──────────────────────────────────────────────────────────────────

  /**
   * 等到发送 job 进入终态。
   *
   * agent-wechat 的 send 是 `202 queued`，真正落地要轮询。终态有三种：
   *   accepted  —— 已提交成功，有 localMessageId / serverId
   *   failed    —— 明确失败，可以安全重试（换新 key）
   *   uncertain —— 结果不明，**绝不能重发**，否则对方收到两条
   */
  async #awaitSend(sendId, signal, timeoutMs = SEND_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      checkSignal(signal);
      last = await this.#request('GET', `${this.accountBase}/sends/${encodeURIComponent(sendId)}`, { signal });
      const state = String(last?.state ?? '');
      if (state === 'accepted' || state === 'failed' || state === 'uncertain' || state === 'rejected') return last;
      // 这里**不能** unref()。
      //
      // unref 的语义是「这个句柄不阻止进程退出」，但它同样不会把事件循环
      // 从等待中唤醒——在没有其它活跃句柄的场景下（测试、CLI、刚启动的插件），
      // await 会永远挂住，表现是「发送卡死、也不报错」。
      // 轮询间隔只有 400ms，保持引用完全没有代价。
      await new Promise((r) => setTimeout(r, SEND_POLL_MS));
    }
    // 超时不等于失败：后台可能已经发出去了。原样返回让上层按 uncertain 处理。
    return { ...(last ?? {}), state: last?.state ?? 'unknown', pollTimedOut: true };
  }

  /**
   * 发一条消息（文本，或带 mentions / quote 的文本）。
   *
   * 返回值刻意做成和 OneBot 的 `{message_id}` 兼容：runtime 那边
   * `assert(result?.message_id)` 之后的逻辑一行都不用改。同时额外带上
   * serverId —— 撤回、引用回复都需要它。
   */
  async send(kind, peerId, text, signal, mentions = [], options = {}) {
    const { quote, idempotencyKey } = options;
    const body = { threadId: String(peerId), text: String(text ?? '') };

    const mentionIds = (mentions ?? []).filter((m) => m !== 'all').map(String);
    if (mentionIds.length || (mentions ?? []).includes('all')) {
      // 微信只允许群主/管理员 @全体；这里不预判，交给服务端回 403。
      body.mentions = mentionIds.length ? { userIds: mentionIds } : { all: true };
      if (mentionIds.length && (mentions ?? []).includes('all')) body.mentions.all = true;
    }
    if (quote?.messageId && quote?.serverId) {
      body.quote = { messageId: String(quote.messageId), serverId: String(quote.serverId) };
    }

    const created = await this.#request('POST', `${this.accountBase}/sends`, {
      body,
      signal,
      idempotencyKey: idempotencyKey ?? `send-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    });
    const settled = await this.#awaitSend(created.id, signal);
    if (settled.state !== 'accepted') {
      const error = new WechatApiError(
        settled.state === 'uncertain'
          ? '微信发送结果不明确；已停止重试，请人工确认对方是否收到。'
          : `微信发送失败（state=${settled.state}${settled.errorCode ? `, code=${settled.errorCode}` : ''}）`,
        { retryable: settled.state === 'failed' || settled.state === 'rejected' },
      );
      error.send = settled;
      throw error;
    }
    return {
      message_id: settled.localMessageId ?? settled.id,
      serverId: settled.serverId ?? null,
      sendId: settled.id,
      state: settled.state,
    };
  }

  /**
   * 先上传拿 sourceId，再提交 media 发送。
   *
   * 这是和 QQ 最大的不同：NapCat 可以直接吃 URL，agent-wechat 必须先把字节
   * 落到它的 staging 区。`kind` 必须是 image / file / video / voice 之一。
   */
  async #upload({ bytes, filename, mediaType }, signal) {
    const form = new FormData();
    const blob = new Blob([bytes], { type: mediaType || 'application/octet-stream' });
    form.append('file', blob, filename || 'upload.bin');
    let response;
    try {
      response = await this.fetcher(`${this.accountBase}/uploads`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.token}` },
        body: form,
        signal: combinedSignal(signal, 120_000),
      });
    } catch (error) {
      throw new WechatApiError('上传媒体失败：连接中断', { retryable: true });
    }
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 落到下面统一报错 */ }
    if (!response.ok || !data?.id) {
      throw new WechatApiError(
        `上传媒体失败：HTTP ${response.status}${data?.error?.code ? `（${data.error.code}）` : ''}`,
        { status: response.status },
      );
    }
    return data;
  }

  /**
   * 发媒体。`source` 可以是 { bytes, filename, mediaType } 或 { path }。
   */
  async sendMedia(kind, peerId, source, { mediaKind = 'image', caption = '', signal, idempotencyKey } = {}) {
    let bytes = source.bytes;
    let filename = source.filename;
    let mediaType = source.mediaType;
    if (!bytes && source.path) {
      const { readFile } = await import('node:fs/promises');
      const { basename } = await import('node:path');
      bytes = await readFile(source.path);
      filename = filename || basename(source.path);
    }
    assert(bytes && bytes.byteLength > 0, '媒体内容为空');
    const upload = await this.#upload({ bytes, filename, mediaType }, signal);
    const body = { threadId: String(peerId), kind: mediaKind, sourceId: String(upload.id) };
    if (caption) body.text = String(caption);
    const created = await this.#request('POST', `${this.accountBase}/sends`, {
      body,
      signal,
      idempotencyKey: idempotencyKey ?? `media-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    });
    const settled = await this.#awaitSend(created.id, signal, 120_000);
    if (settled.state !== 'accepted') {
      throw new WechatApiError(`媒体发送失败（state=${settled.state}）`, { retryable: settled.state === 'failed' });
    }
    return {
      message_id: settled.localMessageId ?? settled.id,
      serverId: settled.serverId ?? null,
      sendId: settled.id,
      state: settled.state,
    };
  }

  /** 兼容 OneBot 时代的调用点；图片固定走 image 上传。 */
  async sendImage(kind, peerId, file, signal, mentions = [], caption = '') {
    return this.sendMedia('image', peerId, file, { mediaKind: 'image', caption, signal });
  }

  /**
   * 撤回。agent-wechat 要求 **同时** 给 messageId 和 serverId，
   * 只给 messageId 会 422。所以 messageId/serverId 必须成对保存。
   */
  async recall(messageId, signal, serverId) {
    assert(messageId, '撤回需要 messageId');
    assert(serverId, '微信撤回需要 serverId；请从归档里取该消息的 serverId');
    return this.#request('POST', `${this.accountBase}/messages/${encodeURIComponent(messageId)}/recall`, {
      body: { serverId: String(serverId) },
      signal,
      idempotencyKey: `recall-${messageId}-${Date.now()}`,
    });
  }

  /**
   * 把会话标为已读。
   *
   * 路径是 `read-state`，不是 `read`（后者 404）。文档的 NativeReadRequest 把
   * `expectedVersion` 定为必填：它是读会话时拿到的 `readStateVersion`，
   * 会话变了就会被拒（409 语义）。所以这里始终带上这个字段。
   */
  async markRead(threadId, expectedVersion, signal) {
    return this.#request('POST', `${this.accountBase}/threads/${encodeURIComponent(threadId)}/read-state`, {
      body: { expectedVersion: String(expectedVersion ?? '') },
      signal,
    });
  }

  /**
   * 改自己在群里的昵称。微信只能改自己的群名片，没有改别人名片的能力。
   */
  async setMyGroupName(groupId, name, signal) {
    // 路径是群下的 `my-name`（`/group-mutations` 不存在，404）。
    return this.#request('POST', `${this.accountBase}/groups/${encodeURIComponent(groupId)}/my-name`, {
      body: { name: String(name) },
      signal,
      idempotencyKey: `my-name-${groupId}-${Date.now()}`,
    });
  }
}
