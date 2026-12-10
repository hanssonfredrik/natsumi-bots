// Natsumi as an OpenClaw channel (BOT-11, D112). The bot client keeps the connection and reads what the
// server lets the bot read; this hands each message that should get an answer to OpenClaw's agent, with
// one agent session per thread, and posts the answer in that thread.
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

type ClientFactory = (options: BotClientOptions) => Pick<BotClient, 'start' | 'stop' | 'post' | 'working' | 'botId'>;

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
    const decision = rt.channel.mentions.resolveInboundMentionDecision({
      facts: {
        canDetectMention: true,
        wasMentioned: m.mentionsMe,
        implicitMentionKinds: m.inMyThread ? followUps : [],
      },
      // Natsumi channels are group conversations; text commands are not offered to channel members.
      policy: {
        isGroup: true,
        requireMention: account.requireMention,
        allowedImplicitMentionKinds: followUps,
        allowTextCommands: false,
        hasControlCommand: false,
        commandAuthorized: false,
      },
    });
    if (decision.shouldSkip) return;

    const root = (m.threadRootSeq ?? m.seq).toString();
    // One agent session per thread, under the channel, so bindings on the channel still match.
    const route = rt.channel.routing.resolveAgentRoute({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      peer: { kind: 'channel', id: `${m.conversationId}:${root}` },
      parentPeer: { kind: 'channel', id: m.conversationId },
    });
    const text = textForAgent(m, client.botId);
    const ctxPayload = rt.channel.inbound.buildContext({
      channel: CHANNEL_ID,
      accountId: account.accountId,
      messageId: m.seq.toString(),
      from: `${CHANNEL_ID}:${m.authorId}`,
      sender: { id: m.authorId, name: m.authorName, isBot: false },
      conversation: {
        kind: 'channel',
        id: m.conversationId,
        label: m.channelName,
        threadId: root,
      },
      route: { agentId: route.agentId, accountId: account.accountId, routeSessionKey: route.sessionKey },
      reply: {
        to: m.conversationId,
        replyToId: m.seq.toString(),
        messageThreadId: root,
        sourceReplyDeliveryMode: 'thread',
      },
      message: { rawBody: m.text, body: text, bodyForAgent: text, inboundEventKind: 'user_request' },
      access: {
        mentions: {
          canDetectMention: true,
          wasMentioned: m.mentionsMe,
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
      replyPipeline: {
        typing: {
          start: () => client.working(m.conversationId, BigInt(root), 'working'),
          stop: () => client.working(m.conversationId, BigInt(root), 'off'),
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
          const seq = await client.post(m.conversationId, answer, BigInt(root));
          return { messageIds: [seq.toString()], threadId: root, visibleReplySent: true };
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
      blurb: "Answers mentions in Natsumi channels, in the message's thread.",
      markdownCapable: true,
    },
    capabilities: { chatTypes: ['channel', 'thread'], threads: true, reply: true, media: false },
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
      // The agent posting on its own: `to` is a channel id, `threadId` a thread's root seq.
      sendText: async (ctx) => {
        const client = running.get(ctx.accountId ?? DEFAULT_ACCOUNT_ID);
        if (!client) throw new Error('The Natsumi channel is not running.');
        const thread = ctx.threadId != null && /^\d+$/.test(String(ctx.threadId)) ? BigInt(ctx.threadId) : null;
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
