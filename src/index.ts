// The entry OpenClaw loads (package.json "openclaw.extensions").
import { defineChannelPluginEntry, type PluginRuntime } from 'openclaw/plugin-sdk/channel-core';
import { createNatsumiPlugin } from './channel';

let runtime: PluginRuntime | undefined;

export const natsumiPlugin = createNatsumiPlugin(() => runtime);

export default defineChannelPluginEntry({
  id: 'natsumi',
  name: 'Natsumi',
  description: "Natsumi as a channel: the agent answers mentions in Natsumi channels, in the message's thread.",
  plugin: natsumiPlugin,
  setRuntime: (rt) => {
    runtime = rt;
  },
});

export {
  createNatsumiPlugin,
  resolveAccount,
  resolveToken,
  textForAgent,
  CHANNEL_ID,
  type NatsumiAccount,
} from './channel';
