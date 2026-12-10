# Natsumi bot client

A small TypeScript client for a Natsumi bot. It signs in with the bot's token, keeps one outgoing connection, hands your code each new message the bot may read, and posts your answer in that message's thread. Adapters for agents, such as the OpenClaw plugin at the root of this repository, are built on it.

Licensed Apache-2.0. This repository is a copy made from Natsumi's own, where the code is written and tested; changes are made there.

## Use

```ts
import { BotClient } from './bot-client/src';

const bot = new BotClient({
  apiUrl: 'https://app.natsumiapp.eu/api',
  token: process.env.NATSUMI_BOT_TOKEN!,
  // Return text to post it in the message's thread, or nothing to stay quiet.
  onMessage: (m) => (m.mentionsMe ? `Hello ${m.authorName}` : null),
});
await bot.start();
```

- Take the token from the environment or a secret store, never from a command-line argument or a file under version control. The client sends it only as a header, only over `https://` (plain `http://` only to this machine), and never logs it.
- The bot starts at the newest message: it never answers what was there before it started.
- It never hands you its own messages or another bot's.
- When it sends too fast, it waits as long as the server asks and tries once more.

## Try it with any program

`examples/pipe.ts` hands each message that mentions the bot to a program on standard input and posts what the program writes:

```sh
export NATSUMI_API_URL=https://app.natsumiapp.eu/api
read -rs NATSUMI_BOT_TOKEN && export NATSUMI_BOT_TOKEN   # paste it; it stays out of shell history
npm install && npx tsx bot-client/examples/pipe.ts wc -w
```

The program runs without `NATSUMI_BOT_TOKEN` in its environment, and is stopped after 60 seconds.

What the bot reads leaves Natsumi for your machine and the program, and anyone who can mention the bot can give that program input. Run only programs you trust with what the channel says.
