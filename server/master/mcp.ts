import { resolve } from 'node:path';
import { hostAbsent } from '../ipc/client.js';
import { serveToolBridge, type ToolBridge } from '../mcp/stdio.js';
import { MasterClient } from './client.js';
import { HEARTBEAT_TOOLS } from './heartbeat-tools.js';
import { MASTER_TOOLS } from './tools.js';
import { ISSUE_INSTANCE } from './paths.js';

/** The name the master session knows these tools by. */
export const MASTER_TOOLS_SERVER = 'tower_master';

/** Whose tools: a heartbeat run's two, with its credential; an issue master's (`todo:<taskId>`); the main master's. */
export interface MasterToolScope { heartbeat?: string; instance?: string }

/**
 * The master session's page tools. Each call goes to the running master host, which calls Tower like a page; nothing here
 * starts or replaces a host. An issue master's calls name it, so the host answers them as that master's, with the main
 * master's powers.
 */
export function masterBridge(client: Pick<MasterClient, 'call'>, { heartbeat, instance }: MasterToolScope = {}): ToolBridge {
  return { name: MASTER_TOOLS_SERVER, listTools: async () => heartbeat ? HEARTBEAT_TOOLS : MASTER_TOOLS,
    callTool: async (name, args) => {
      try {
        return await client.call(heartbeat ? 'heartbeatTool' : 'tool', { name, arguments: args, ...(heartbeat ? { capability: heartbeat } : {}), ...(instance ? { instance } : {}) });
      } catch (error) {
        if (hostAbsent(error)) throw new Error('The master host is not running. Open the master in Tower, then try again.');
        throw error;
      }
    } };
}

/** `--master-mcp <stateDir> [--heartbeat | --instance todo:<taskId>]`; the heartbeat's credential is in the environment. */
export async function runMasterMcp(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [stateDir, mode, id] = args;
  const plain = args.length === 1, heartbeat = args.length === 2 && mode === '--heartbeat', issue = args.length === 3 && mode === '--instance';
  if (!stateDir || (!plain && !heartbeat && !issue)) throw new Error('The master tools require a state directory.');
  if (heartbeat && !env.TOWER_HEARTBEAT_CAPABILITY) throw new Error('Heartbeat tools require a run capability.');
  if (issue && !ISSUE_INSTANCE.test(id)) throw new Error('Issue master tools require their todo.');
  const client = new MasterClient({ stateDir: resolve(stateDir), credentials: () => undefined, attachOnly: true });
  await serveToolBridge(masterBridge(client, { heartbeat: heartbeat ? env.TOWER_HEARTBEAT_CAPABILITY : undefined, instance: issue ? id : undefined }));
}
