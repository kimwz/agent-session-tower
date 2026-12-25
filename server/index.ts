// First: Tower's processes never carry the identity of an agent turn that started them.
import './sessions/launch-env.js';
import { resolve } from 'node:path';
import { APP_TITLE, APP_VERSION, STATE_DIR_NAME } from '../shared/app-identity.js';
import { parseRunOptions } from './cli-options.js';
import { defaultStateDir } from './state-dir.js';

const HELP = `${APP_TITLE} ${APP_VERSION}

Usage: agent-session-tower [run] [options]

  run                  Start the local session monitor (default)
  doctor               Check local CLI availability
  join <code>          Let another Tower control this computer (the code comes from its Remote computers panel)
  service <action>     install | uninstall | status: keep Tower running in the background (macOS)
  models <command>     list | get <role> | args <role>: the models Tower's roles use (models --help)
  mcp                  Tower's tools over stdio for your own agents on this computer, with your rights
                       e.g. claude mcp add tower-local -- agent-session-tower mcp
  --port <number>      Listening port (default: 8000)
  --host <IPv4>        Bind address (default: 127.0.0.1; 0.0.0.0 for remote access)
  --public-url <url>   Also accept requests for this origin from a reverse proxy or tunnel (repeatable)
  --no-open            Do not open the browser automatically
  --state-dir <path>   Managed task state (default: ~/${STATE_DIR_NAME})
  --help               Show this help
  --version            Print version

Direct localhost access requires no login. Set a remote account in local Account management.
Remote access requires login; 5 failed attempts permanently block that IP until locally unblocked.
Only salted password hashes are stored in <state-dir>/auth.json.
Uses existing Claude Code and Codex sign-ins.
Native histories are read directly; tasks use the existing Codex app server or CLI.
`;

/**
 * Every process of Tower starts here, and loads only the part it runs: several of them stay for as long as Tower does,
 * and one that loaded the whole server would hold about 50 MB more for nothing. So nothing but this choice is imported above.
 */
async function main(args: string[]): Promise<unknown> {
  const [part, first] = args;
  switch (part) {
    case '--sessions-mcp':
      if (args.length !== 2) throw new Error('The session tools require a state directory.');
      return (await import('./api/session-tools.js')).startSessionsMcp(resolve(first));
    case '--todos-mcp':
      if (args.length !== 2) throw new Error('The todo tools require a state directory.');
      return (await import('./todo/agent-mcp.js')).startTodosMcp(resolve(first));
    // A turn's own tools are served by the worker (see api/turn-tools.ts). A worker of 1.190 or earlier, still in service after
    // an update replaced its files, starts these four from the new ones; they go once no such worker is left to serve.
    case '--tower-mcp':
      if (args.length !== 2) throw new Error('Tower MCP requires a state directory.');
      return (await import('./slack/mcp-bridge.js')).startTowerMcp(resolve(first));
    case '--secrets-mcp':
      if (args.length !== 2 || !first) throw new Error('Secrets MCP requires a state directory.');
      return (await import('./secrets/runtime.js')).startSecretsMcp(resolve(first));
    case '--slack-mcp':
      if (args.length !== 3) throw new Error('Slack MCP requires a state directory and workflow ID.');
      return (await import('./slack/mcp-bridge.js')).startSlackMcp(resolve(first), args[2]);
    case '--master-mcp':
      return (await import('./master/mcp.js')).runMasterMcp(args.slice(1));
    case 'secrets':
      return (await import('./secrets/cli.js')).runSecretsCommand(args.slice(1));
    case '--runner-worker':
      if (args.length !== 2 || !first) throw new Error('Runner worker requires a state directory.');
      return (await import('./runs/worker.js')).runRunnerWorker(resolve(first));
    case '--update-helper': {
      if (args.length !== 4 && !(args.length === 5 && args[4] === '--resume')) throw new Error('The update helper requires a state directory, a version and a port.');
      const { runUpdateHelper, serviceSteps } = await import('./link/update.js');
      return runUpdateHelper(resolve(first), args[2], serviceSteps(resolve(first), Number(args[3])), args[4] === '--resume');
    }
    case 'models':
      return (await import('./models/cli.js')).runModelsCommand(args.slice(1));
    case 'mcp':
      if (!(args.length === 1 || (args.length === 3 && first === '--state-dir' && args[2]))) throw new Error('Usage: agent-session-tower mcp [--state-dir <path>]');
      await (await import('./owner-mcp/tools.js')).startOwnerMcp(args.length === 3 ? resolve(args[2]) : defaultStateDir());
      process.exit(0);
    case 'join': case 'service': case 'storage':
      return (await import('./link/cli.js')).runLinkCommand(args);
    case '--terminal-host':
      if (args.length !== 2 || !first) throw new Error('Terminal host requires a state directory.');
      return (await import('./terminals/host.js')).runTerminalHost(resolve(first));
    case '--turn-host':
      if (args.length !== 3 || !first) throw new Error('Turn host requires a state directory and a revision.');
      return (await import('./turns/host.js')).runTurnHost(resolve(first), args[2]);
    case '--master-query':
      return (await import('./master/query-process.js')).runMasterQuery();
    case '--review-files-mcp':
      if (args.length !== 2 || !first) throw new Error('The review file tools require a scope file.');
      return (await import('./permissions/inspect.js')).startReviewFilesMcp(resolve(first));
    case '--master-host':
      if (args.length !== 2 || !first) throw new Error('Master host requires a state directory.');
      return (await import('./master/host.js')).runMasterHost(resolve(first));
  }
  const parsed = parseRunOptions(args, defaultStateDir());
  if (parsed.kind === 'help') return console.log(HELP);
  if (parsed.kind === 'version') {
    // An update, and `service install`, ask a new version for this to know that it starts, before they stop the one that
    // runs. The helper that asks is the older version's, so the answer itself says that all that will stay running loads.
    await Promise.all([import('./web.js'), import('./runs/worker.js'), import('./terminals/host.js'), import('./master/host.js'), import('./turns/host.js')]);
    return console.log(APP_VERSION);
  }
  return (await import('./web.js')).runWeb(parsed);
}

main(process.argv.slice(2)).catch(error => {
  console.error(`Agent Session Tower: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
