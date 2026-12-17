/**
 * 会话级权限。
 *
 * 规则和 QQ 版本一致，只有两处为了微信改动：
 *
 *   1. 工具名从 qq_* 换成 wx_*。
 *   2. 群/人的标识是字符串（wxid_xxx / xxx@chatroom），不再有「5–12 位数字」假设。
 *
 * 设计意图没变：模型在 A 会话里能读到 B 会话的内容，是隐私事故；
 * 但「读自己的历史」「撤回自己发的消息」不涉及别人，任何会话都可以。
 */

import { assert, peerId as toPeerId } from './util.mjs';

/** 允许在普通会话里调用、且不触及其他人的工具。 */
const SELF_SCOPED = new Set([
  'wx_status',
  'wx_read_history',
  'wx_search_messages',
  'wx_recall_message',
]);

/** 只有本机 Harness / 管理员私聊才能用的工具（跨会话、跨人）。 */
export const MANAGER_ONLY_TOOLS = new Set([
  'wx_list_contacts',
  'wx_list_conversations',
  'wx_send_message',
  'wx_send_image',
  'wx_send_face',
  'wx_group_member_info',
  'wx_get_group_members',
  'wx_set_group_card',
  'wx_group_ban',
  'wx_set_essence',
  'wx_send_like',
  'wx_poke',
  'wx_repeat_message',
  'wx_get_user_info',
  'wx_get_avatar',
  'wx_get_message',
  'wx_generate_image',
  'wx_life_generate',
  'wx_emotion_adjust',
  'wx_endocrine',
  'wx_memory_save',
  'wx_web_search',
  'wx_web_extract',
  'wx_web_batch',
]);

/**
 * agent → 会话来源。
 *
 * 宿主的 agent 对象有可能被冻结/密封，直接赋值会抛 TypeError（ESM 是严格模式），
 * 所以同时存一份弱映射；读取时两者都认。
 */
const agentOrigins = new WeakMap();

function readOrigin(agent) {
  const origin = agent?.origin ?? (agent && typeof agent === 'object' ? agentOrigins.get(agent) : undefined);
  if (!origin) return null;
  return {
    kind: origin.kind === 'group' ? 'group' : 'private',
    peerId: String(origin.peerId ?? ''),
    isManager: origin.isManager === true,
    // 群聊里 peerId 是群号，工具要按「具体的人」取表情包 / 绑 Steam，
    // 所以 bind 传进来的 senderId 必须原样带回去。
    ...(origin.senderId ? { senderId: String(origin.senderId) } : {}),
  };
}

export class AccessControl {
  /**
   * @param {object} config
   * @param {{ idsOf(id: string): string[] }} [aliases] 微信号/备注 → 会话 ID 的缓存。
   *   没传时所有 owner 判断只认会话 ID 本身。
   */
  constructor(config, { aliases } = {}) {
    this.config = config;
    this.aliases = aliases ?? null;
  }

  /**
   * 管理员判定。管理员号在 config.ownerIds 里按会话 ID 存，但管理员也可能
   * 按微信号 / 备注名来填 —— 这里用别名缓存兜一层。
   */
  isOwner(origin) {
    if (!origin) return true;                 // 本机 Harness 一律视为管理员
    if (origin.kind !== 'private') return false;
    const ids = this.aliases?.idsOf(origin.peerId) ?? [origin.peerId];
    return ids.some((id) => this.config?.ownerIds?.includes(id) === true);
  }

  /**
   * 把「这个 agent 属于哪个会话」记到 agent 上。
   *
   * 工具的权限判定全看它：没有 origin，任何工具调用都会被当成「本机 Harness」，
   * 群里的人就能让模型去读别人的私聊。QQ 版有这个方法，微信版漏了实现 ——
   * runtime 的 setup 回调里一调就 `this.access.bind is not a function`，
   * 于是每条消息都在**创建 agent 的 setup 阶段**就抛错：能收、能归档、
   * 一条都不回，模型根本没被调用（debug.log 里那串 TypeError 就是它）。
   */
  bind(agent, origin) {
    if (!agent || typeof agent !== 'object') return agent;
    const value = {
      kind: origin?.kind === 'group' ? 'group' : 'private',
      peerId: String(origin?.peerId ?? ''),
      isManager: origin ? this.isOwner(origin) : false,
      ...(origin?.senderId ? { senderId: String(origin.senderId) } : {}),
    };
    agentOrigins.set(agent, value);
    try { agent.origin = value; } catch { /* 被冻结时靠弱映射兜住 */ }
    return agent;
  }

  /** agent 上下文里能否拿到插件自己的会话信息。 */
  static originOf(agent) {
    return readOrigin(agent);
  }

  /**
   * 实例上的同名校验。
   *
   * `originOf` 是 static，而 tools.mjs 大量写 `runtime.access.originOf(exec.agent)` ——
   * 实例上取不到 static 方法，调用时直接 TypeError（wx_emotion_status /
   * wx_memory_recall / wx_memory_save 三个工具因此全废）。这里补一个实例方法。
   */
  originOf(agent) {
    return readOrigin(agent);
  }

  guard(exec) {
    const origin = AccessControl.originOf(exec?.agent);
    // 没有 origin = 本机 Harness（面板/CLI），不受会话限制。
    if (!origin) return undefined;
    if (origin.isManager) return undefined;
    // 只读自己的东西：任何来源都放行。
    if (SELF_SCOPED.has(exec.name)) return undefined;
    if (MANAGER_ONLY_TOOLS.has(exec.name)) {
      return '这个操作会触及其他会话或其他人，只能在本机 Harness 或管理员私聊里执行。';
    }
    // 其余工具（记忆、情绪、生活）只允许在「当前这个会话」里用。
    // 微信的 peer_id 可能是任意字符串，形状校验交给调用方，这里只比相等。
    const target = exec?.args?.peer_id;
    if (target !== undefined) {
      let normalized;
      try { normalized = toPeerId(target); }
      catch { return '会话 ID 格式不正确。'; }
      if (normalized !== origin.peerId) {
        return '只能操作当前会话；跨会话请在本机 Harness 或管理员私聊中执行。';
      }
    }
    return undefined;
  }


  /**
   * 解析工具参数里的发送目标。
   *
   * 管理场景（面板/管理员私聊）可以指定任意会话；普通会话里只能发给
   * 「当前这个会话」，否则模型一句 `peer_id: 别人的wxid` 就能把消息发出去。
   */
  target(args, agent, { management = false } = {}) {
    const kind = args?.kind === 'group' ? 'group' : 'private';
    const raw = args?.peer_id;
    const peerIdValue = toPeerId(raw);
    if (kind === 'group' && !peerIdValue.endsWith('@chatroom')) {
      throw new Error('kind=group 时 peer_id 必须是 xxx@chatroom');
    }
    if (kind === 'private' && peerIdValue.endsWith('@chatroom')) {
      throw new Error('kind=private 时 peer_id 不能是群 ID');
    }
    const origin = AccessControl.originOf(agent);
    if (!origin) return { kind, peerId: peerIdValue };          // 本机 Harness
    if (origin.isManager && management) return { kind, peerId: peerIdValue };
    if (peerIdValue !== origin.peerId || kind !== origin.kind) {
      throw new Error('只能操作当前会话；跨会话请在本机 Harness 或管理员私聊中执行。');
    }
    return { kind, peerId: peerIdValue };
  }

  /** 当前会话本身（工具没给 peer_id 时用）。 */
  context(agent) {
    return AccessControl.originOf(agent);
  }

  requireManager(agent) {
    const origin = AccessControl.originOf(agent);
    // 本机 Harness 视为管理员。
    if (!origin) return;
    assert(origin.isManager, '这个操作只能在管理员私聊里使用。');
  }
}

/** 打包成 ctx.tools.guard 需要的形状。 */
export function pluginToolNames(definitions) {
  return definitions.map((d) => d.name);
}
