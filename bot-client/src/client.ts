// A Natsumi bot's client (BOT-11, D112): one outgoing connection for hints, the RPC API for the rest.
// The server decides what the bot may read (BOT-06); this keeps a cursor per channel, hands each new
// message to the handler and posts its answer in the message's thread.
import { randomUUID } from 'node:crypto';
import { fromBinary } from '@bufbuild/protobuf';
import { Code, ConnectError, createClient, type Client, type Interceptor, type Transport } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import {
  BotAccessLevel,
  BotService,
  BotWorkingState,
  MessageKind,
  MessageService,
  ServerFrameSchema,
} from './proto';
import WebSocket from 'ws';

/** One message the bot may read, as the handler gets it. */
export interface BotMessage {
  conversationId: string;
  channelName: string;
  seq: bigint;
  /** The thread it is in, or null at the top level; the answer goes to `threadRootSeq ?? seq`. */
  threadRootSeq: bigint | null;
  authorId: string;
  authorName: string;
  /** The text as sent; a mention is `<@user-id>`. */
  text: string;
  /** Whether it mentions this bot. */
  mentionsMe: boolean;
  /**
   * A reply in a thread the bot takes part in: its first message mentions the bot or is the bot's, or the
   * bot was mentioned or answered there before (BOT-12). An adapter may treat it as a mention, so people
   * can follow up without naming the bot again. Always false at the top level.
   */
  inMyThread: boolean;
  /**
   * A chat one person started with the bot (BOT-14, D114), not a channel: everything there is for the
   * bot, so an adapter treats it as a direct chat that needs no mention. The client answers at the top
   * level of the chat. `channelName` is then empty. Server-encrypted, like a channel; never end-to-end.
   */
  direct: boolean;
}

/** What the bot shows it is doing in a thread (`BotClient.working`). */
export type WorkingState = 'working' | 'searching' | 'writing' | 'off';

const WORKING_STATES: Record<WorkingState, BotWorkingState> = {
  working: BotWorkingState.WORKING,
  searching: BotWorkingState.SEARCHING,
  writing: BotWorkingState.WRITING,
  off: BotWorkingState.OFF,
};

/** What to post in the message's thread, or nothing. */
export type BotHandler = (
  message: BotMessage,
) => Promise<string | null | undefined | void> | string | null | undefined | void;

/** The one outgoing socket; `ws` in Node, a fake in tests. */
export interface BotSocket {
  on(event: 'open', listener: () => void): void;
  on(event: 'message', listener: (data: Uint8Array) => void): void;
  on(event: 'close', listener: (code: number) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  close(): void;
}

export interface BotClientOptions {
  /** The API's address as the apps use it, e.g. https://app.natsumiapp.eu/api. */
  apiUrl: string;
  /** The bot's token, from the Bots page. Sent only as a header; never logged. */
  token: string;
  onMessage: BotHandler;
  /** Fixed sentences about the connection; never a token, a text or an id. */
  log?: (line: string) => void;
  /** Tests: the RPC transport and the socket. */
  transport?: Transport;
  openSocket?: (url: string, headers: Record<string, string>) => BotSocket;
  /** Backoff between reconnections, in ms. */
  backoff?: { minMs: number; maxMs: number };
}

interface Channel {
  name: string;
  /** "Reads messages that mention it": the server sends only replies in its threads (BOT-06, BOT-12). */
  mentionsOnly: boolean;
  /** A person's chat with the bot (D114): it answers at the top level. */
  direct: boolean;
  /** Threads by root seq: whether the bot takes part, as far as it knows; the oldest go first. */
  threads: Map<bigint, boolean>;
  cursor: bigint;
  /** A sync in progress, and whether another hint came while it ran. */
  running: Promise<void> | null;
  again: boolean;
}

/** The largest answer the server takes (BOT-06: the limits of a person's message). */
const MAX_TEXT = 40_000;
/** Threads remembered per channel; an older one is looked up again when it comes back. */
const MAX_THREADS = 500;
/** Replies read to learn whether the bot takes part in a thread it has not seen yet. */
const THREAD_LOOKUP = 200;

export class BotClient {
  readonly #messages: Client<typeof MessageService>;
  readonly #me: Client<typeof BotService>;
  readonly #channels = new Map<string, Channel>();
  /** The cursor of a channel that dropped out (NotFound, or left out of the list), kept so that its
   * coming back never hands old messages to the handler again. */
  readonly #dropped = new Map<string, bigint>();
  readonly #log: (line: string) => void;
  /** A private field, not an option, so that inspecting or printing the client never shows it. */
  readonly #token: string;
  private readonly options: Omit<BotClientOptions, 'token'>;
  #botId = '';
  #socket: BotSocket | null = null;
  #stopped = false;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor({ token, ...options }: BotClientOptions) {
    assertSafeUrl(options.apiUrl);
    this.#token = token;
    this.options = options;
    const auth: Interceptor = (next) => (req) => {
      req.header.set('authorization', `Bearer ${this.#token}`);
      return next(req);
    };
    const transport =
      options.transport ??
      createConnectTransport({ baseUrl: options.apiUrl, httpVersion: '1.1', interceptors: [auth] });
    this.#messages = createClient(MessageService, transport);
    this.#me = createClient(BotService, transport);
    this.#log = options.log ?? (() => {});
  }

  /** The bot's own user id, once started. */
  get botId(): string {
    return this.#botId;
  }

  /** Whether the conversation is a person's chat with the bot (BOT-14, D114), as far as the bot knows. */
  isDirect(conversationId: string): boolean {
    return this.#channels.get(conversationId)?.direct ?? false;
  }

  /** Names the bot, learns its channels, starts each at its newest message, and connects. */
  async start(): Promise<void> {
    this.#stopped = false;
    await this.#refreshChannels(true);
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#socket?.close();
    this.#socket = null;
  }

  /** Posts in a channel the bot is in, at the top level or in a thread; returns the new message's seq. */
  async post(conversationId: string, text: string, threadRootSeq: bigint | null = null): Promise<bigint> {
    const body = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
    const send = () =>
      this.#messages.sendMessage({
        conversationId,
        id: randomUUID(),
        content: { case: 'body', value: body },
        threadRootSeq: threadRootSeq ?? undefined,
      });
    let seq: bigint;
    try {
      seq = (await send()).seq;
    } catch (err) {
      const wait = retryAfterMs(err);
      if (wait === null) throw err;
      this.#log('Sending too fast; waiting before one more try.');
      await sleep(wait);
      seq = (await send()).seq;
    }
    // It answered there, so it takes part in that thread, or in the one under its own new message.
    const ch = this.#channels.get(conversationId);
    if (ch) remember(ch, threadRootSeq ?? seq, true);
    return seq;
  }

  /**
   * Shows the channel's people that the bot is working on an answer in a thread (BOT-13): "working",
   * "searching" or "writing", in Natsumi's words, or "off". `threadRootSeq` 0 is the top level of a
   * person's chat with the bot (`isDirect`, D114 point 9). The apps drop it after 10 seconds, so call it
   * again about every 5 while the work goes on; posting there clears it. The server takes one call per 3
   * seconds per thread, and none once the thread has been quiet for 2 minutes.
   */
  async working(conversationId: string, threadRootSeq: bigint, state: WorkingState): Promise<void> {
    await this.#me.setWorking({ conversationId, threadRootSeq, state: WORKING_STATES[state] });
  }

  /** Whether a reply is in a thread the bot takes part in (`BotMessage.inMyThread`). */
  async #inMyThread(conversationId: string, ch: Channel, rootSeq: bigint, beforeSeq: bigint): Promise<boolean> {
    // The server hands a bot at "Reads messages that mention it" only replies in its own threads.
    if (ch.mentionsOnly) return true;
    const known = ch.threads.get(rootSeq);
    if (known !== undefined) return known;
    let mine = false;
    try {
      const t = await this.#messages.listThread({ conversationId, rootSeq, limit: THREAD_LOOKUP });
      mine = [t.root, ...t.replies].some(
        (m) => m !== undefined && m.seq < beforeSeq && this.#takesPart(m.authorUserId, m.content),
      );
    } catch {
      // Not readable: not its thread.
    }
    remember(ch, rootSeq, mine);
    return mine;
  }

  #takesPart(authorId: string, content: { case: string | undefined; value?: unknown }): boolean {
    return (
      authorId === this.#botId ||
      (content.case === 'body' && typeof content.value === 'string' && content.value.includes(`<@${this.#botId}>`))
    );
  }

  /** The channels and the bot's id; new channels start at their newest message. */
  async #refreshChannels(first: boolean): Promise<void> {
    const mine = await this.#me.listMyChannels({});
    this.#botId = mine.botUserId;
    const now = new Set<string>();
    for (const c of mine.channels) {
      now.add(c.conversationId);
      const known = this.#channels.get(c.conversationId);
      const mentionsOnly = c.accessLevel === BotAccessLevel.MENTIONS;
      if (known) {
        known.name = c.name;
        known.direct = c.direct;
        if (known.mentionsOnly !== mentionsOnly) known.threads.clear();
        known.mentionsOnly = mentionsOnly;
        continue;
      }
      // On the first start, never answer what was there before: begin at the newest message it may read.
      // A channel added while it runs starts at 0, because the server shows a bot nothing from before it
      // was added (BOT-06, level_from_seq), and the message whose hint brought it here must be read.
      let cursor = this.#dropped.get(c.conversationId) ?? 0n;
      this.#dropped.delete(c.conversationId);
      if (first) {
        const newest = await this.#messages.listHistory({ conversationId: c.conversationId, beforeSeq: 0n, limit: 1 });
        cursor = newest.messages[0]?.seq ?? 0n;
      }
      this.#channels.set(c.conversationId, {
        name: c.name,
        mentionsOnly,
        direct: c.direct,
        threads: new Map(),
        cursor,
        running: null,
        again: false,
      });
    }
    for (const id of [...this.#channels.keys()]) if (!now.has(id)) this.#drop(id);
    if (first) this.#log(`Signed in, in ${this.#channels.size} channel(s).`);
  }

  #connect(): void {
    if (this.#stopped) return;
    const url = wsUrl(this.options.apiUrl);
    const headers = { authorization: `Bearer ${this.#token}` };
    const socket = this.options.openSocket
      ? this.options.openSocket(url, headers)
      : (new WebSocket(url, { headers }) as unknown as BotSocket);
    this.#socket = socket;
    socket.on('open', () => {
      this.#attempt = 0;
      this.#log('Connected.');
      // Whatever came while it was away: the channel list may have changed, then each catches up.
      void this.#refreshChannels(false)
        .then(() => Promise.all([...this.#channels.keys()].map((id) => this.#sync(id))))
        .catch(() => this.#log('Catching up failed; waiting for the next message.'));
    });
    socket.on('message', (data) => this.#onFrame(data));
    socket.on('error', () => {});
    socket.on('close', (code) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      if (this.#stopped) return;
      this.#log(code === 1008 ? 'The server refused the token; trying again later.' : 'Disconnected.');
      this.#reconnectLater();
    });
  }

  #reconnectLater(): void {
    const { minMs, maxMs } = this.options.backoff ?? { minMs: 1_000, maxMs: 300_000 };
    const cap = Math.min(maxMs, minMs * 2 ** this.#attempt++);
    const delay = Math.round(Math.random() * cap);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#connect();
    }, delay);
  }

  #onFrame(data: Uint8Array): void {
    let frame;
    try {
      frame = fromBinary(ServerFrameSchema, data).frame;
    } catch {
      return;
    }
    if (frame.case !== 'messageAppended') return;
    const id = frame.value.conversationId;
    if (this.#channels.has(id)) {
      void this.#sync(id);
      return;
    }
    // A channel added since the last look: learn it, then read it.
    void this.#refreshChannels(false)
      .then(() => this.#sync(id))
      .catch(() => {});
  }

  /** Reads the channel from its cursor to the end, one sync at a time per channel. */
  #sync(conversationId: string): Promise<void> {
    const ch = this.#channels.get(conversationId);
    if (!ch) return Promise.resolve();
    if (ch.running) {
      ch.again = true;
      return ch.running;
    }
    ch.running = (async () => {
      try {
        do {
          ch.again = false;
          await this.#readAll(conversationId, ch);
        } while (ch.again && !this.#stopped);
      } catch (err) {
        // NotFound: the bot was removed from the channel, or it was archived.
        if (err instanceof ConnectError && err.code === Code.NotFound) this.#drop(conversationId);
        else this.#log('Reading a channel failed; it is read again with the next message.');
      } finally {
        ch.running = null;
      }
    })();
    return ch.running;
  }

  #drop(conversationId: string): void {
    const ch = this.#channels.get(conversationId);
    if (!ch) return;
    this.#dropped.set(conversationId, ch.cursor);
    this.#channels.delete(conversationId);
  }

  async #readAll(conversationId: string, ch: Channel): Promise<void> {
    for (;;) {
      const from = ch.cursor;
      const page = await this.#messages.syncMessages({ conversationId, afterSeq: from });
      const bots = new Set(page.authors.filter((a) => a.bot).map((a) => a.userId));
      const names = new Map(page.authors.map((a) => [a.userId, a.displayName]));
      for (const m of page.messages) {
        if (m.seq > ch.cursor) ch.cursor = m.seq;
        if (m.kind !== MessageKind.APP || m.deleted || m.content.case !== 'body') continue;
        const root = m.threadRootSeq ?? null;
        const mentionsMe = m.content.value.includes(`<@${this.#botId}>`);
        // Asked before a mention or its own message marks the thread, so that one message never counts
        // itself as a follow-up.
        const inMyThread = root !== null && (await this.#inMyThread(conversationId, ch, root, m.seq));
        // A thread starts with its own message or a mention of it, and opens with its own answer or a
        // mention in a reply.
        if (m.authorUserId === this.#botId || mentionsMe) remember(ch, root ?? m.seq, true);
        // Never its own message, and never another bot's (the server sends none; this holds anyway).
        if (m.authorUserId === this.#botId || bots.has(m.authorUserId)) continue;
        const message: BotMessage = {
          conversationId,
          channelName: ch.name,
          seq: m.seq,
          threadRootSeq: root,
          authorId: m.authorUserId,
          authorName: names.get(m.authorUserId) ?? '',
          text: m.content.value,
          mentionsMe,
          inMyThread,
          direct: ch.direct,
        };
        let answer: string | null | undefined | void;
        try {
          answer = await this.options.onMessage(message);
        } catch {
          this.#log('The handler failed for one message; going on with the next.');
          continue;
        }
        if (!answer || !answer.trim()) continue;
        // A failed answer is dropped, not retried, and never taken for the bot leaving the channel. In a
        // channel it goes in the message's thread; in a person's chat with the bot it stays where the
        // message is, at the top level as a rule (D114 point 4: one running conversation).
        try {
          const where = ch.direct ? message.threadRootSeq : (message.threadRootSeq ?? message.seq);
          await this.post(conversationId, answer, where);
        } catch {
          this.#log('Posting an answer failed; going on with the next message.');
        }
      }
      // A page that does not move the cursor would be asked for again forever.
      if (!page.hasMore || ch.cursor === from) return;
    }
  }
}

/** Notes a thread's standing, keeping at most MAX_THREADS per channel; once it takes part, it stays so. */
function remember(ch: Channel, rootSeq: bigint, mine: boolean): void {
  const was = ch.threads.get(rootSeq);
  ch.threads.delete(rootSeq);
  ch.threads.set(rootSeq, mine || was === true);
  if (ch.threads.size > MAX_THREADS) ch.threads.delete(ch.threads.keys().next().value!);
}

/** `/ws` beside the API: https://host/api becomes wss://host/ws, as Caddy serves it. */
export function wsUrl(apiUrl: string): string {
  const u = new URL(apiUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = u.pathname.replace(/\/api\/?$/, '').replace(/\/$/, '') + '/ws';
  u.search = '';
  return u.toString();
}

/** The token goes in a header on every call, so never over plain http, except to this machine (tests). */
function assertSafeUrl(apiUrl: string): void {
  const u = new URL(apiUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('The API address must start with https://.');
  }
}

/** The wait a ResourceExhausted answer asks for, or null for any other error. */
function retryAfterMs(err: unknown): number | null {
  if (!(err instanceof ConnectError) || err.code !== Code.ResourceExhausted) return null;
  const seconds = Number(err.metadata.get('retry-after') ?? '5');
  return Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds : 5, 120) * 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
