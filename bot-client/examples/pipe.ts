// Hands each message that mentions the bot to any program over standard input, and posts what it writes
// to standard output in the message's thread (BOT-11): proof that the client is tied to no one agent.
//
//   export NATSUMI_API_URL=https://app.natsumiapp.eu/api
//   read -rs NATSUMI_BOT_TOKEN && export NATSUMI_BOT_TOKEN   # pasted, so it stays out of shell history
//   pnpm --filter @natsumi/bot-client pipe -- wc -w
//
// The program runs without NATSUMI_BOT_TOKEN in its environment.
//
// What the bot reads leaves Natsumi for this machine and the program, and anyone who can mention the bot
// can give that program input. Run only programs you trust with what the channel says.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { BotClient, type BotMessage } from '../src/index';

/** The program gets this long to answer, and its answer is cut at the size of one message. */
const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 40_000;

/** The program's environment: this one's, without the bot's token, so that text in a message can never
 * talk the program into reading it. */
export function programEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rest = { ...env };
  delete rest.NATSUMI_BOT_TOKEN;
  return rest;
}

/** Runs the program once with the message's text on standard input; its standard output is the answer. */
export function runProgram(command: string, args: string[], input: string, timeoutMs = TIMEOUT_MS): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env: programEnv(process.env) });
    let out = '';
    let done = false;
    const finish = (answer: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(answer);
    };
    // Out of time: kill it and answer nothing now, without waiting for its pipes to close.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish('');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length < MAX_OUTPUT) out += chunk;
    });
    // A program that exits without reading its input must not crash this one.
    child.stdin.on('error', () => {});
    child.on('error', () => finish(''));
    child.on('close', () => finish(out.slice(0, MAX_OUTPUT).trim()));
    child.stdin.end(input);
  });
}

/** The text without the bot's own mention, for the program. */
export function withoutMention(m: BotMessage, botId: string): string {
  return m.text.split(`<@${botId}>`).join('').trim();
}

async function main() {
  const at = process.argv.indexOf('--');
  const [command, ...args] = at >= 0 ? process.argv.slice(at + 1) : process.argv.slice(2);
  const apiUrl = process.env.NATSUMI_API_URL;
  const token = process.env.NATSUMI_BOT_TOKEN;
  if (!command || !apiUrl || !token) {
    console.error('Set NATSUMI_API_URL and NATSUMI_BOT_TOKEN, and name a program after --.');
    process.exit(2);
  }
  const bot: BotClient = new BotClient({
    apiUrl,
    token,
    log: (line) => console.error(line),
    // Only when mentioned: a bot that reads every message should not answer every message.
    onMessage: (m) => (m.mentionsMe ? runProgram(command, args, withoutMention(m, bot.botId)) : null),
  });
  await bot.start();
  process.on('SIGINT', () => {
    bot.stop();
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
