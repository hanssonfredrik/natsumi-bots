// Natsumi as an OpenClaw channel (BOT-11, D112). The bot client keeps the connection and reads what the
// server lets the bot read; this hands each message that should get an answer to OpenClaw's agent, with
// one agent session per thread, and posts the answer in that thread. A person's chat with the bot
// (BOT-14, D114) is a direct chat: one session, every message answered, the answer at the top level.
import { BotClient, type BotClientOptions, type BotMessage } from '../bot-client/src';
import type { ChannelPlugin, OpenClawConfig, PluginRuntime } from 'openclaw/plugin-sdk/channel-core';

export const CHANNEL_ID = 'natsumi';
const DEFAULT_ACCOUNT_ID = 'default';

export interface NatsumiAccount {
  accountId: string;
  apiUrl: string;
  /** Whether a token is set. The token itself stays out of the account object, which OpenClaw may show
   * or keep; it is read again when the account starts (resolveToken). */
  hasToken: boolean;
  requireMention: boolean;
  /** A reply in a thread the bot takes part in counts as a mention (BOT-12); on unless set to false. */
  threadFollowUps: boolean;
  enabled: boolean;
}

type Section = {
  enabled?: unknown;
  apiUrl?: unknown;
  token?: unknown;
  requireMention?: unknown;
  threadFollowUps?: unknown;
};

/** `channels.natsumi` from OpenClaw's config; the token may come from NATSUMI_BOT_TOKEN instead. */
export function resolveAccount(
  cfg: OpenClawConfig,
  accountId?: string | null,
  env: Record<string, string | undefined> = process.env,
): NatsumiAccount {
  const s = (cfg.channels?.[CHANNEL_ID] ?? {}) as Section;
  return {
    accountId: accountId ?? DEFAULT_ACCOUNT_ID,
    apiUrl: typeof s.apiUrl === 'string' ? s.apiUrl : (env.NATSUMI_API_URL ?? ''),
    hasToken: resolveToken(cfg, env) !== '',
    requireMention: s.requireMention !== false,
    threadFollowUps: s.threadFollowUps !== false,
    enabled: s.enabled !== false,
  };
}

/** The bot's token, from `channels.natsumi.token` or NATSUMI_BOT_TOKEN. */
export function resolveToken(cfg: OpenClawConfig, env: Record<string, string | undefined> = process.env): string {
  const s = (cfg.channels?.[CHANNEL_ID] ?? {}) as Section;
  return typeof s.token === 'string' && s.token ? s.token : (env.NATSUMI_BOT_TOKEN ?? '');
}

/** The text for the agent, with the bot's own mention taken out. */
export function textForAgent(m: BotMessage, botId: string): string {
  return m.text.split(`<@${botId}>`).join('').trim();
}

type ClientFactory = (
  options: BotClientOptions,
) => Pick<BotClient, 'start' | 'stop' | 'post' | 'working' | 'botId' | 'isDirect'>;

/**
 * The plugin. `runtime` is the host's, set when OpenClaw loads the entry; `makeClient` is the bot client,
 * a fake in tests.
 */
export function createNatsumiPlugin(
  runtime: () => PluginRuntime | undefined,
  makeClient: ClientFactory = (o) => new BotClient(o),
): ChannelPlugin<NatsumiAccount> {
  const running = new Map<string, ReturnType<ClientFactory>>();

  /** Hands one message to the agent and posts what it answers in the message's thread. */
  async function handle(
    rt: PluginRuntime,
    cfg: OpenClawConfig,
    account: NatsumiAccount,
    client: ReturnType<ClientFactory>,
    m: BotMessage,
  ): Promise<void> {
    // A follow-up in a thread the bot takes part in counts as a mention, as OpenClaw's Slack channel does,
    // unless `threadFollowUps` is false (BOT-12).
    const followUps = account.threadFollowUps ? (['bot_thread_participant'] as const) : [];
    // In a person's chat with the bot every message is for the bot, so it counts as a mention. The chat is
    // routed as a channel peer (below), and OpenClaw's default typing mode for such a session starts typing
    // at once only for a mentioned message; otherwise "working" would come with the answer and go at once.
    const mentioned = m.mentionsMe || m.direct;
    const decision = rt.channel.mentions.resolveInboundMentionDecision({
      facts: {
        canDetectMention: true,
        wasMentioned: mentioned,
        implicitMentionKinds: m.inMyThread ? followUps : [],
      },
      // Natsumi channels are group conversations; a person's chat with the bot (BOT-14, D114) is a direct
      // chat, where every message is for the bot and no mention is needed. Text commands are offered in
      // neither.
      policy: {
        isGroup: !m.direct,
        requireMention: m.direct ? false : account.requireMention,
        allowedImplicitMentionKinds: followUps,
        allowTextCommands: false,
        hasControlCommand: false,
        commandAuthorized: false,
      },
    });
    if (decision.shouldSkip) return;

    // In a channel the answer goes in the message's thread; in a direct chat at the top level, one running
    // conversation (D114 point 4), so a message there in a thread is answered in that thread only.
    const root = (m.threadRootSeq ?? m.seq).toString();
    const answerIn = m.direct ? m.threadRootSeq : BigInt(root);
    // One agent session per thread, under the channel, so bindings on the channel still match. A direct
    // chat is one session: the chat is the person's one conversation with the bot.
    const route = rt.channel.routing.resolveAgentRoute({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      // A chat is routed as a peer of its own, never as an OpenClaw direct peer: OpenClaw may put every
      // direct peer in one shared session (its `dmScope`), and one person's chat must never become
      // context for another's (security review of BOT-14).
      ...(m.direct
        ? { peer: { kind: 'channel' as const, id: `chat:${m.conversationId}` } }
        : {
            peer: { kind: 'channel' as const, id: `${m.conversationId}:${root}` },
            parentPeer: { kind: 'channel' as const, id: m.conversationId },
          }),
    });
    const text = textForAgent(m, client.botId);
    const ctxPayload = rt.channel.inbound.buildContext({
      channel: CHANNEL_ID,
      accountId: account.accountId,
      messageId: m.seq.toString(),
      from: `${CHANNEL_ID}:${m.authorId}`,
      sender: { id: m.authorId, name: m.authorName, isBot: false },
      conversation: m.direct
        ? { kind: 'direct', id: m.conversationId, label: m.authorName }
        : { kind: 'channel', id: m.conversationId, label: m.channelName, threadId: root },
      route: { agentId: route.agentId, accountId: account.accountId, routeSessionKey: route.sessionKey },
      // In a chat the answer is a new message, never a reply to the person's message: no replyToId, which
      // would let OpenClaw thread its answer under that message (D114 point 4, one running conversation).
      reply: m.direct
        ? { to: m.conversationId, sourceReplyDeliveryMode: 'direct' }
        : {
            to: m.conversationId,
            replyToId: m.seq.toString(),
            messageThreadId: root,
            sourceReplyDeliveryMode: 'thread',
          },
      message: { rawBody: m.text, body: text, bodyForAgent: text, inboundEventKind: 'user_request' },
      access: {
        mentions: {
          canDetectMention: true,
          wasMentioned: mentioned,
          effectiveWasMentioned: decision.effectiveWasMentioned,
        },
      },
    });
    await rt.channel.inbound.dispatch({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      messageId: m.seq.toString(),
      route: { agentId: route.agentId, sessionKey: route.sessionKey },
      ctxPayload,
      // "Helper is working…" in the thread while the agent runs (BOT-13). OpenClaw repeats start every
      // 5 seconds, within the server's one call per 3 seconds, and gives up after the server's 2 minutes.
      // A refused or failed call only means no indicator: never logged, never an error for the person.
      // At the top level of a direct chat it names thread 0, which Natsumi shows above the message box
      // (D114 point 9).
      replyPipeline: {
        typing: {
          start: () => client.working(m.conversationId, answerIn ?? 0n, 'working'),
          stop: () => client.working(m.conversationId, answerIn ?? 0n, 'off'),
          onStartError: () => {},
          onStopError: () => {},
          keepaliveIntervalMs: 5_000,
          maxDurationMs: 120_000,
        },
      },
      delivery: {
        // Text only: a bot posts no files (BOT-06).
        deliver: async (payload) => {
          const answer = payload.text?.trim();
          if (!answer) return;
          const seq = await client.post(m.conversationId, answer, answerIn);
          return {
            messageIds: [seq.toString()],
            ...(answerIn === null ? {} : { threadId: answerIn.toString() }),
            visibleReplySent: true,
          };
        },
      },
    });
  }

  return {
    id: CHANNEL_ID,
    meta: {
      id: CHANNEL_ID,
      label: 'Natsumi',
      selectionLabel: 'Natsumi (bot)',
      docsPath: '/channels/natsumi',
      blurb: "Answers mentions in Natsumi channels, in the message's thread, and people's chats with the bot.",
      markdownCapable: true,
    },
    capabilities: { chatTypes: ['channel', 'thread', 'direct'], threads: true, reply: true, media: false },
    config: {
      listAccountIds: () => [DEFAULT_ACCOUNT_ID],
      resolveAccount: (cfg, accountId) => resolveAccount(cfg, accountId),
      isConfigured: (account) => Boolean(account.apiUrl && account.hasToken),
      isEnabled: (account) => account.enabled,
    },
    outbound: {
      deliveryMode: 'direct',
      // The largest message the server takes (BOT-06).
      textChunkLimit: 40_000,
      // The agent posting on its own: `to` is a channel id, `threadId` a thread's root seq. In a person's
      // chat with the bot it always posts a new message at the top level, whatever thread OpenClaw names:
      // OpenClaw may turn a reply into a thread under the person's message (D114 point 4).
      sendText: async (ctx) => {
        const client = running.get(ctx.accountId ?? DEFAULT_ACCOUNT_ID);
        if (!client) throw new Error('The Natsumi channel is not running.');
        const named = ctx.threadId != null && /^\d+$/.test(String(ctx.threadId)) ? BigInt(ctx.threadId) : null;
        const thread = client.isDirect(ctx.to) ? null : named;
        const seq = await client.post(ctx.to, ctx.text, thread);
        return { channel: CHANNEL_ID, messageId: seq.toString() };
      },
    },
    gateway: {
      startAccount: async (ctx) => {
        const rt = runtime();
        if (!rt) throw new Error('The Natsumi channel started before OpenClaw gave it a runtime.');
        const { cfg, account } = ctx;
        let client: ReturnType<ClientFactory> | undefined;
        client = makeClient({
          apiUrl: account.apiUrl,
          token: resolveToken(cfg),
          // Answered in the agent's own time; the client reads the channel's next message after this.
          onMessage: async (m) => {
            if (client) await handle(rt, cfg, account, client, m);
            return null;
          },
        });
        // Only a started client is used for the agent's own posts.
        await client.start();
        running.set(account.accountId, client);
        // Runs until OpenClaw stops the account.
        await new Promise<void>((resolve) => {
          if (ctx.abortSignal.aborted) return resolve();
          ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
        });
        client.stop();
        running.delete(account.accountId);
      },
      stopAccount: async (ctx) => {
        running.get(ctx.accountId)?.stop();
        running.delete(ctx.accountId);
      },
    },
  };
}
