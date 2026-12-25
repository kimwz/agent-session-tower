import { isAbsolute } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { callWorkerTools, serveToolBridge } from '../mcp/stdio.js';
import { SLACK_SESSION_TOOLS } from './channel.js';

/** Slack conversation tools, served for one coordinator conversation with the capability the worker gave it. */
export async function startSlackMcp(stateDir: string, workflowId: string, input: Readable = process.stdin, output: Writable = process.stdout,
  call = (name: string, args: unknown) => callWorkerTools(stateDir, process.env.TOWER_MCP_CAPABILITY, { method: 'tools/call', name, arguments: args })): Promise<void> {
  if (!isAbsolute(stateDir) || !/^[a-f\d-]{36}$/i.test(workflowId)) throw new Error('Invalid Slack session tool binding.');
  await serveToolBridge({ name: 'tower-slack-session', listTools: async () => SLACK_SESSION_TOOLS,
    callTool: async (name, args) => {
      if (!SLACK_SESSION_TOOLS.some(tool => tool.name === name)) throw new Error('Unknown Slack session tool.');
      return call(name, args);
    } }, input, output);
}

/** Tower operations for an agent in a turn the owner started from Tower. The worker decides which tools exist. */
export async function startTowerMcp(stateDir: string, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  if (!isAbsolute(stateDir)) throw new Error('Invalid Tower tool binding.');
  const capability = process.env.TOWER_MCP_CAPABILITY;
  await serveToolBridge({ name: 'tower',
    listTools: async () => ((await callWorkerTools(stateDir, capability, { method: 'tools/list' })) as { tools: unknown[] }).tools,
    callTool: (name, args) => callWorkerTools(stateDir, capability, { method: 'tools/call', name, arguments: args }) }, input, output);
}
