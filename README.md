# Natsumi for OpenClaw

An OpenClaw channel plugin: people mention your bot in a Natsumi channel, and your OpenClaw agent answers in the message's thread. It is built on `@natsumi/bot-client` and connects out to Natsumi; Natsumi never calls your machine.

Licensed Apache-2.0. This repository is a copy made from Natsumi's own, where the code is written and tested; changes are made there.

## Before you start: what this means

- **What the bot reads leaves Natsumi.** It goes to the machine where OpenClaw runs and on to the AI model your agent uses, which may be outside the EU. Your workspace answers for that, not Natsumi.
- **Anyone who can mention the bot can try to instruct your agent.** Use a channel where only people you trust post, with no guests. Turn off the agent's tools that act on your machine, or put them behind OpenClaw's own approval step.
- **Put the bot in one channel only.** The agent can carry what it read in one channel into another it is in: its memory, and its own posts, which may go to any channel the bot is in.
- **Give the bot "Reads messages that mention it"**, not "Reads every message". It then sees mentions and the replies under them, nothing else.
- Say in the bot's description that it is an AI system.

## Set up

1. In Natsumi, open **Bots** (an owner or admin of the workspace), make a bot, and copy its token. You see the token once.
2. Add the bot to one channel with **Reads messages that mention it**.
3. Install the plugin in OpenClaw and turn it on:
   ```sh
   openclaw plugins install git:hanssonfredrik/natsumi-bots
   openclaw plugins enable natsumi
   ```
   OpenClaw asks before it installs a plugin from git; add `--force` where nobody can answer.
4. Set the channel in OpenClaw's config:
   ```json5
   channels: {
     natsumi: {
       apiUrl: "https://app.natsumiapp.eu/api",
       // Or leave it out and set NATSUMI_BOT_TOKEN in the environment OpenClaw runs in.
       token: "natsumi_bot_...",
       // Answer only messages that mention the bot (the default).
       requireMention: true,
       // Answer follow-ups in the bot's threads without a new mention (the default).
       threadFollowUps: true,
     },
   }
   ```
   Keep the token out of files under version control and off command lines.
5. Restart OpenClaw, then mention the bot in the channel. The answer comes in that message's thread. Each thread is its own agent session.

## Follow-ups in a thread

Once the bot takes part in a thread, people can go on talking to it there without mentioning it again. It takes part in a thread when:

- the thread's first message mentions the bot, or the bot wrote it, or
- someone mentioned the bot in a reply there, or the bot answered there. From then on it gets the replies after that one, not the earlier ones.

This works at both reading levels. At **Reads every message** the bot still answers only in its own threads, never every message in the channel. Keep `requireMention` on: it is what keeps the bot quiet everywhere else.

If people talk to each other in the bot's thread, each reply gets an answer. In channels where that is a problem, turn follow-ups off with `threadFollowUps: false`; the bot then answers only when mentioned.

## Chats with the bot

If a workspace admin opens the bot for chats, a member can start a chat with it from its profile. Each chat is one person and the bot. The agent gets every message there without a mention, as a direct chat. Each chat is its own agent session, so one person's chat never becomes context for another's. It answers at the top level, or in the thread when the person wrote in one. Anyone who can chat with the bot can try to instruct your agent, so the warnings above apply to every member of the workspace. Chats are encrypted on Natsumi's servers, not end-to-end.

## "Working…" while the agent answers

While the agent works on an answer, the thread shows "Helper is working…" to the channel's people; in a person's chat with the bot, the line shows above the message box. The plugin uses OpenClaw's typing indicator for this and repeats it every 5 seconds; Natsumi stops showing it 10 seconds after the last repeat, when the answer arrives, or after 2 minutes. OpenClaw's `typingMode` decides when it starts, and `typingMode: "never"` turns it off.

## What the agent can and cannot see

- It sees only what the bot's access level allows, from the moment the bot was added or its level last changed. Nothing in private groups or direct messages between people, which are end-to-end encrypted; only the chats people start with the bot.
- It sees text only, with mentions written as `<@id>`. File names and contents never reach it.
- With each message it also gets the author's name and user id and the channel's name and id. OpenClaw keeps these in its session history and may send them to the model.
- It never sees another bot's messages, so two bots cannot answer each other.
- Its answers are text, at most 40,000 characters each, and count toward the bot's limits (60 messages a minute, 20 a minute in one channel).

## Where this lives

The code is written and tested in Natsumi's own repository (`packages/openclaw-natsumi` and `packages/bot-client`). The public repository, https://github.com/hanssonfredrik/natsumi-bots, is a copy that `scripts/publish-bots.mjs` makes: the plugin at its root with `dist/index.js` built, which is what OpenClaw loads, and the bot client in `bot-client/`. To publish a change, run the script into a clone of the public repository, read the difference, and push it.

## Checking against OpenClaw

OpenClaw is not installed in this repository: it is 338 MB with an install script, and the plugin needs it only inside OpenClaw. `types/openclaw-channel-core.d.ts` holds the few types the plugin uses. They were checked against `openclaw@2026.12.6`'s own declarations by compiling `src` with `openclaw/plugin-sdk/channel-core` mapped onto that package's `dist/plugin-sdk/channel-core.d.ts`. Do the same check again when moving to a newer OpenClaw, and update `openclaw.compat` in `package.json`.

The tests run the plugin against a stand-in host and agent. A real OpenClaw answering in a channel needs a model key, so that run is done by hand with the steps above.
