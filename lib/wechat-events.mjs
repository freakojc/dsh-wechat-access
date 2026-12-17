/**
 * agent-wechat 事件流（SSE）订阅与游标持久化。
 *
 * 这一层取代 dsh-qq-access 的 `lib/events.mjs`（本地 HTTP 服务器 + HMAC 上报）
 * 和 runtime 里的轮询兜底。三件事变简单了：
 *
 *   1. 不用开监听端口，也不用管签名密钥 —— 是我们主动连出去。
 *   2. 游标由服务端给（`?after=N`），断线重连天然可续传，不需要
 *      「记住最后一条消息 ID 再回查」那套补漏逻辑。
 *   3. 事件是**持久日志**，重连后能拿到断线期间漏掉的全部事件。
 *
 * 但有两点必须自己处理：
 *
 *   - `message.committed` **只给 messageId + threadId，没有正文**。
 *     收到事件后必须再 GET 一次消息本体，否则会以为收到了一条空消息。
 *   - 同一个 messageId 可能因为重放/重连被投递多次，去重不能省。
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assert, checkSignal, safeLog } from './util.mjs';

/** 断线重连的退避：0.5s 起步，最长 30s。 */
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 30_000;

/**
 * 解析一段 SSE 文本为事件数组。
 *
 * 只实现 agent-wechat 实际用到的子集：`id:` / `data:` / 注释行。
 * 单独抽出来是为了能脱离网络单测。
 */
export function parseSseChunk(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let id = '';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;           // ": connected" 之类的心跳注释
      if (line.startsWith('id:')) { id = line.slice(3).trim(); continue; }
      if (line.startsWith('data:')) { dataLines.push(line.slice(5).trimStart()); continue; }
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { continue; }                              // 半截 JSON 由调用方按块边界处理
    events.push({ id: id || String(parsed?.cursor ?? ''), event: parsed });
  }
  return events;
}

export class WechatEventStream {
  #controller = null;
  #running = false;
  #cursor = '';
  #cursorFile;
  #messageHandlers = new Set();
  #eventHandlers = new Set();
  #seen = new Set();
  #stats = { received: 0, dispatched: 0, duplicates: 0, reconnects: 0, errors: 0, refetchFailed: 0, cursorExpired: 0 };


  /**
   * @param {object} options
   * @param {import('./wechat-client.mjs').WechatClient} options.client
   * @param {string} options.dataDir      游标持久化目录
   * @param {object} [options.logger]
   */
  constructor({ client, dataDir, logger }) {
    this.client = client;
    this.logger = logger ?? console;
    this.#cursorFile = join(dataDir, 'wechat-events-cursor.json');
  }

  get cursor() { return this.#cursor; }
  get stats() { return { ...this.#stats, cursor: this.#cursor }; }

  onMessage(handler) { this.#messageHandlers.add(handler); return () => this.#messageHandlers.delete(handler); }
  onEvent(handler) { this.#eventHandlers.add(handler); return () => this.#eventHandlers.delete(handler); }

  async #loadCursor() {
    try {
      const raw = JSON.parse(await readFile(this.#cursorFile, 'utf8'));
      this.#cursor = String(raw?.cursor ?? '');
    } catch { /* 首次运行没有游标文件 */ }
    // 首次运行绝不能从头回放。
    //
    // 实测：不带 after 连上去会从游标 1 开始推——那是账号登录以来的**全部**
    // 历史事件（几千条联系人/群更新），插件会瞬间被淹没，还会把几天前的
    // 消息当成新消息回复。所以没有游标时先问服务端「现在到哪了」。
    if (!this.#cursor) {
      try {
        this.#cursor = await this.#resolveNewestCursor();
      } catch { this.#cursor = ''; }
    }
  }

  /**
   * 当前事件游标。
   *
   * `/events?newest=true&limit=1` 返回一条最新事件，取它的 cursor 作为起点。
   * 用「取一条」而不是「读全部」，避免为了知道位置付出回放几千条的代价。
   */
  async #resolveNewestCursor() {
    const base = this.client.baseUrl;
    const account = encodeURIComponent(this.client.accountId);
    const response = await fetch(`${base}/accounts/${account}/events?newest=true&limit=1`, {
      headers: { Authorization: `Bearer ${this.client.config.token}` },
    });
    if (!response.ok) return '';
    const data = await response.json();
    const newest = Array.isArray(data?.items) ? data.items[0] : null;
    return String(newest?.cursor ?? '');
  }

  async #saveCursor() {
    if (!this.#cursor) return;
    const temp = `${this.#cursorFile}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(this.#cursorFile), { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify({ cursor: this.#cursor, at: Date.now() }), { mode: 0o600 });
      await rename(temp, this.#cursorFile);
    } catch (error) { safeLog(this.logger, '微信事件游标写入失败', error); }
  }

  /**
   * 去重：事件重放会让同一个 messageId 出现多次。
   *
   * 用 messageId 而不是 cursor 做键——cursor 每次重连都会变，
   * 但同一条消息的 id 不会变。集合上限防止长时间运行无界增长。
   */
  #isDuplicate(messageId) {
    const id = String(messageId ?? '');
    if (!id) return false;
    if (this.#seen.has(id)) { this.#stats.duplicates += 1; return true; }
    this.#seen.add(id);
    if (this.#seen.size > 20_000) this.#seen.delete(this.#seen.values().next().value);
    return false;
  }

  async #dispatch(event) {
    this.#stats.received += 1;
    if (event?.cursor) {
      this.#cursor = String(event.cursor);
    }
    for (const handler of this.#eventHandlers) {
      try { await handler(event); }
      catch (error) { safeLog(this.logger, `微信事件处理失败（${event?.kind}）`, error); }
    }
    if (event?.kind !== 'message.committed') return;
    const data = event.data ?? {};
    // 只处理收到的消息；自己发出去的那份已经在发送时归档过了。
    if (String(data.direction ?? '') !== 'incoming') return;
    const threadId = String(data.threadId ?? '');
    const messageId = String(data.messageId ?? '');
    if (!threadId || !messageId) return;
    if (this.#isDuplicate(messageId)) return;

    // 事件里没有正文，必须回查。查失败不算致命：丢这一条，游标照常前进。
    let message;
    try {
      message = await this.client.message(threadId, messageId, this.#controller?.signal);
    } catch (error) {
      // 这个计数是刻意暴露的：回查失败时消息会被静默丢弃（游标照常前进），
      // 面板上「显示在线、一条不回、归档为空」，光看 received 根本看不出问题。
      // 线上就踩过：单条消息接口写成了 thread 级路径，每条入站消息都 404。
      this.#stats.refetchFailed += 1;
      safeLog(this.logger, `微信消息回查失败（${messageId.slice(0, 24)}）`, error);
      return;
    }
    if (!message) { this.#stats.refetchFailed += 1; return; }
    this.#stats.dispatched += 1;
    for (const handler of this.#messageHandlers) {
      try { await handler(message); }
      catch (error) { safeLog(this.logger, '微信入站消息处理失败', error); }
    }
  }

  /**
   * 建立 SSE 连接并持续消费，直到 stop() 或 signal 中止。
   *
   * 重连策略：断线后按指数退避重连，并从已保存的游标续传。
   * 只要游标还在，断线期间的事件不会丢。
   */
  async start(signal) {
    if (this.#running) return;
    this.#running = true;
    await this.#loadCursor();
    const loop = async () => {
      let backoff = RECONNECT_MIN_MS;
      while (this.#running) {
        checkSignal(signal);
        this.#controller = new AbortController();
        const onAbort = () => this.#controller?.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const ok = await this.#consumeOnce(this.#controller.signal);
          if (ok) backoff = RECONNECT_MIN_MS;
        } catch (error) {
          if (!this.#running || signal?.aborted) break;
          this.#stats.errors += 1;
          this.logger.warn?.('微信事件流断开，' + String(error?.message ?? error).slice(0, 200));
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (!this.#running || signal?.aborted) break;
        this.#stats.reconnects += 1;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(RECONNECT_MAX_MS, backoff * 2);
      }
    };
    // 不 await：start() 只负责把循环拉起来，调用方继续往下走。
    this.#loop = loop().catch((error) => safeLog(this.logger, '微信事件流终止', error));
  }

  #loop = null;

  async #consumeOnce(signal) {
    const base = this.client.baseUrl;
    const account = encodeURIComponent(this.client.accountId);
    // 参数名是 `after`，不是文档里写的 `cursor`——实测 400 会明确告诉你。
    const qs = new URLSearchParams();
    if (this.#cursor) qs.set('after', this.#cursor);
    const url = `${base}/accounts/${account}/events${qs.toString() ? `?${qs}` : ''}`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.client.config.token}`, Accept: 'text/event-stream' },
      signal,
    });
    if (!response.ok) {
      // 410 event_cursor_expired：守护进程只保留最近约 1 万条事件，游标太旧就过期。
      // 文档要求「以 newest=true 重新开始」，而不是拿废游标无限重连 ——
      // 以前这里只会抛错退避，游标永远旧，插件从此再也收不到任何事件。
      if (response.status === 410) {
        this.#stats.cursorExpired += 1;
        this.#cursor = '';
        try {
          const newest = await this.#resolveNewestCursor();
          if (newest) this.#cursor = newest;
        } catch { /* 取不到就下一轮再试 */ }
        await this.#saveCursor();
        throw new Error('事件游标已过期（410），已重置到最新位置');
      }
      throw new Error(`事件流返回 HTTP ${response.status}`);
    }
    if (!response.body) throw new Error('事件流没有响应体');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (this.#running) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE 以空行分帧；最后一段可能是半帧，留在 buffer 里等下一块。
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const { event } of parseSseChunk(frame)) {
            await this.#dispatch(event);
          }
          await this.#saveCursor();
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* 已关闭 */ }
    }
    return true;
  }

  async stop() {
    this.#running = false;
    try { this.#controller?.abort(); } catch { /* 忽略 */ }
    await this.#saveCursor();
    try { await this.#loop; } catch { /* 已记录 */ }
  }
}

/** 事件流健康状态，给 qq_status 风格的 status() 用。 */
export function eventStreamStatus(stream) {
  if (!stream) return { running: false };
  return { running: true, ...stream.stats };
}