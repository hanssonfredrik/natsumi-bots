// The part of `openclaw/plugin-sdk/channel-core` this plugin uses, with the shapes of openclaw@2026.12.6
// (MIT, Copyright (c) OpenClaw contributors, https://github.com/openclaw/openclaw). OpenClaw is an optional
// peer that this repository never installs; the plugin is also typechecked against the real declarations
// (README, "Checking against OpenClaw"). Fields the plugin does not use are left out.

export type ChatType = 'direct' | 'group' | 'channel';

export interface OpenClawConfig {
  channels?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ReplyPayload {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
}

export interface ChannelDeliveryResult {
  messageIds?: string[];
  threadId?: string;
  replyToId?: string;
  visibleReplySent?: boolean;
}

export type InboundImplicitMentionKind = 'reply_to_bot' | 'quoted_bot' | 'bot_thread_participant' | 'native';

export interface InboundMentionDecision {
  effectiveWasMentioned: boolean;
  shouldSkip: boolean;
  implicitMention: boolean;
  matchedImplicitMentionKinds: InboundImplicitMentionKind[];
  shouldBypassMention: boolean;
}

/** OpenClaw calls `start` when the agent begins and again every `keepaliveIntervalMs`, `stop` at the end. */
export interface CreateTypingCallbacksParams {
  start: () => Promise<void>;
  stop?: () => Promise<void>;
  onStartError: (err: unknown) => void;
  onStopError?: (err: unknown) => void;
  keepaliveIntervalMs?: number;
  maxConsecutiveFailures?: number;
  maxDurationMs?: number;
}

export interface ResolvedAgentRoute {
  agentId: string;
  channel: string;
  accountId: string;
  sessionKey: string;
  mainSessionKey: string;
}

/** Opaque to the plugin: built by the host, handed back to it. */
export type FinalizedMsgContext = { readonly __openclawContext?: never } & Record<string, unknown>;

export interface PluginRuntime {
  channel: {
    routing: {
      resolveAgentRoute(input: {
        cfg: OpenClawConfig;
        channel: string;
        accountId?: string | null;
        peer?: { kind: ChatType; id: string } | null;
        parentPeer?: { kind: ChatType; id: string } | null;
      }): ResolvedAgentRoute;
    };
    mentions: {
      resolveInboundMentionDecision(params: {
        facts: {
          canDetectMention: boolean;
          wasMentioned: boolean;
          hasAnyMention?: boolean;
          implicitMentionKinds?: readonly InboundImplicitMentionKind[];
        };
        policy: {
          isGroup: boolean;
          requireMention: boolean;
          allowedImplicitMentionKinds?: readonly InboundImplicitMentionKind[];
          allowTextCommands: boolean;
          hasControlCommand: boolean;
          commandAuthorized: boolean;
        };
      }): InboundMentionDecision;
    };
    inbound: {
      buildContext(params: {
        channel: string;
        accountId?: string;
        messageId?: string;
        timestamp?: number;
        from: string;
        sender: { id?: string; name?: string; isBot?: boolean; isSelf?: boolean };
        conversation: { kind: ChatType; id: string; label?: string; parentId?: string; threadId?: string };
        route: { agentId: string; accountId?: string; routeSessionKey: string; parentSessionKey?: string };
        reply: {
          to: string;
          replyToId?: string;
          messageThreadId?: string | number;
          threadParentId?: string;
          sourceReplyDeliveryMode?: 'thread' | 'reply' | 'channel' | 'direct' | 'none';
        };
        message: {
          rawBody: string;
          body?: string;
          bodyForAgent?: string;
          inboundEventKind?: 'user_request' | 'room_event';
        };
        access?: { mentions?: { canDetectMention: boolean; wasMentioned: boolean; effectiveWasMentioned?: boolean } };
      }): FinalizedMsgContext;
      dispatch(params: {
        cfg: OpenClawConfig;
        channel: string;
        accountId?: string;
        messageId?: string;
        route: { agentId: string; sessionKey: string };
        ctxPayload: FinalizedMsgContext;
        replyPipeline?: { typing?: CreateTypingCallbacksParams };
        delivery: {
          deliver: (payload: ReplyPayload, info: unknown) => Promise<ChannelDeliveryResult | void>;
          onError?: (err: unknown, info: { kind: string }) => void;
        };
      }): Promise<unknown>;
    };
  };
}

export interface ChannelGatewayContext<ResolvedAccount> {
  cfg: OpenClawConfig;
  accountId: string;
  account: ResolvedAccount;
  abortSignal: AbortSignal;
}

export interface ChannelOutboundContext {
  cfg: OpenClawConfig;
  to: string;
  text: string;
  accountId?: string | null;
  replyToId?: string | null;
  threadId?: string | number | null;
}

export interface ChannelPlugin<ResolvedAccount = unknown> {
  id: string;
  meta: {
    id: string;
    label: string;
    selectionLabel: string;
    docsPath: string;
    blurb: string;
    markdownCapable?: boolean;
  };
  capabilities: { chatTypes: Array<ChatType | 'thread'>; threads?: boolean; reply?: boolean; media?: boolean };
  config: {
    listAccountIds: (cfg: OpenClawConfig) => string[];
    resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) => ResolvedAccount;
    isConfigured?: (account: ResolvedAccount, cfg: OpenClawConfig) => boolean | Promise<boolean>;
    isEnabled?: (account: ResolvedAccount, cfg: OpenClawConfig) => boolean;
  };
  outbound?: {
    deliveryMode: 'direct' | 'gateway' | 'hybrid';
    textChunkLimit?: number;
    sendText?: (ctx: ChannelOutboundContext) => Promise<{ channel: string; messageId: string }>;
  };
  gateway?: {
    startAccount?: (ctx: ChannelGatewayContext<ResolvedAccount>) => Promise<unknown>;
    stopAccount?: (ctx: ChannelGatewayContext<ResolvedAccount>) => Promise<void>;
  };
}

export interface OpenClawPluginApi {
  runtime: PluginRuntime;
}

export declare function defineChannelPluginEntry<TPlugin>(options: {
  id: string;
  name: string;
  description: string;
  plugin: TPlugin;
  setRuntime?: (runtime: PluginRuntime) => void;
}): { id: string; name: string; description: string };
