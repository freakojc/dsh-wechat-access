/**
 * 微信号 / 备注 / 昵称 → 会话 ID 的解析缓存。
 *
 * 微信允许一年改一次微信号。改过之后，本地联系人库里的 `username` 仍然是历史值
 * （协议层标识），**新的微信号只出现在 `alias` 字段里**；而消息的 `senderId`
 * 用的正是 `username`。
 *
 * 于是出现一个从界面上完全看不出来的坑：用户照着面板的「微信号」提示填了
 * 现在的微信号，`access` 拿它和 `senderId` 做字符串相等比较，永远不成立。
 * 而访问判断发生在归档之前 —— 表现为「面板显示在线、消息一条不回、归档目录
 * 是空的」，既没有报错也没有日志。
 *
 * 这个解析器把一次通讯录查询的结果（username / alias / remark / nickname）
 * 缓存在内存里，让白名单、黑名单、管理员判断都能接受任意一种写法。
 * 查不到不是错误：登录早期的通讯录同步、对方改了隐私设置都会失败，
 * 这时退化成「只认 senderId 本身」，并按较短的 TTL 重试。
 */

import { noteLog } from './util.mjs';

export class PeerAliasResolver {
  /**
   * @param {object} client       WechatClient（需要 contact(username)）
   * @param {object} [options]
   * @param {number} [options.ttlMs]    命中缓存的有效期
   * @param {number} [options.retryMs]  查询失败后的重试间隔
   * @param {number} [options.maxEntries] 缓存条目上限（防长跑内存增长）
   */
  constructor(client, { logger = console, ttlMs = 6 * 3600_000, retryMs = 60_000, maxEntries = 5000 } = {}) {
    this.client = client;
    this.logger = logger;
    this.ttlMs = ttlMs;
    this.retryMs = retryMs;
    this.maxEntries = maxEntries;
    /** @type {Map<string, { ids: string[], at: number, ok: boolean }>} */
    this.cache = new Map();
    /** 同一个 id 的并发查询合并成一次请求。 */
    this.pending = new Map();
  }

  /** 同步读缓存。没查过或查询失败时只返回 id 本身。 */
  idsOf(id) {
    const key = String(id ?? '').trim();
    if (!key) return [];
    const hit = this.cache.get(key);
    return hit?.ok && hit.ids?.length ? hit.ids : [key];
  }

  /** 这个 id 是否已经成功解析过（面板/日志用得上）。 */
  has(id) {
    return this.cache.get(String(id ?? '').trim())?.ok === true;
  }

  /**
   * 解析一个会话 ID 的所有可匹配写法。
   *
   * 群 ID 直接返回：群没有 alias，按名字匹配会误伤同名群。
   */
  async resolve(id, signal) {
    const key = String(id ?? '').trim();
    if (!key || key.endsWith('@chatroom')) return [key];
    const hit = this.cache.get(key);
    if (hit) {
      const ttl = hit.ok ? this.ttlMs : this.retryMs;
      if (Date.now() - hit.at < ttl) return this.idsOf(key);
    }
    if (this.pending.has(key)) return this.pending.get(key);

    const task = (async () => {
      try {
        const contact = await this.client.contact(key, signal);
        const ids = [key, contact?.username, contact?.alias, contact?.remark, contact?.nickname]
          .map((value) => String(value ?? '').trim())
          .filter(Boolean);
        const unique = [...new Set(ids)].slice(0, 8);
        this.#remember(key, unique, true);
        return unique;
      } catch (error) {
        // 通讯录查询失败不该影响收发：退化成「只认 senderId」，稍后重试。
        this.#remember(key, [key], false);
        noteLog('peer alias lookup failed for ' + key + ': ' + String(error?.message ?? error).slice(0, 200));
        return [key];
      } finally {
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, task);
    return task;
  }

  #remember(key, ids, ok) {
    this.cache.set(key, { ids, at: Date.now(), ok });
    // 超出上限时按插入顺序淘汰最旧的一条：这只是缓存，丢了会重新查。
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }
}
