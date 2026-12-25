import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { delimiter } from 'node:path';
import { stdioClient, type AppServerClient } from '../../providers/codex-app-server.js';
import { providerDirectories } from '../../providers/discovery.js';

export interface NativeThreadMetadata { id: string; path: string | null }
export interface CodexMaintenance {
  metadata(id: string): Promise<NativeThreadMetadata>;
  archive(id: string): Promise<void>;
  unarchive(id: string): Promise<void>;
  close(): Promise<void>;
}

/** This server never loads a thread. Archive cannot terminate somebody else's turn. */
export class CodexMaintenanceClient implements CodexMaintenance {
  private child: ChildProcessWithoutNullStreams;
  private codex: AppServerClient;
  private closed: Promise<void>;
  private ready: Promise<void>;
  constructor(executable: string, home: string, timeoutMs = 15_000, environment: NodeJS.ProcessEnv = process.env) {
    this.child = spawn(executable, ['app-server', '--stdio'], { env: { ...environment, PATH: providerDirectories(environment).join(delimiter), CODEX_HOME: home }, stdio: 'pipe', shell: false });
    // Native diagnostics can contain account details. They are never forwarded, nor is what an unreadable response said.
    this.child.stderr.resume();
    this.closed = new Promise(resolve => this.child.once('close', () => resolve()));
    this.codex = stdioClient(this.child, { maxLine: 4_000_000, timeoutMs, explain: ({ kind, method, message }) => kind === 'timeout' ? `Native maintenance ${method} timed out.`
      : kind === 'invalid' ? 'Invalid native maintenance response.' : `Native maintenance server failed: ${message}` });
    this.ready = this.codex.initialize({ name: 'tower_retention', version: '1' }).then(async () => {
      const result = await this.codex.request<{ data?: unknown[] }>('thread/loaded/list', { limit: 1 });
      if (!Array.isArray(result.data) || result.data.length) throw new Error('Maintenance server must have no loaded threads.');
    });
    // best-effort: this observer only prevents an unhandled startup rejection; every operation awaits the original ready promise and propagates its error, and lease release closes this owned server.
    void this.ready.catch(() => undefined);
  }
  /** One operation without an answer does not give up the others. */
  private async request<T>(method: string, params: object): Promise<T> { await this.ready; return this.codex.request<T>(method, params, false); }
  async metadata(id: string): Promise<NativeThreadMetadata> {
    const result = await this.request<{ thread?: { id?: string; path?: string | null } }>('thread/read', { threadId: id, includeTurns: false });
    if (result.thread?.id !== id || (result.thread.path !== null && typeof result.thread.path !== 'string')) throw new Error('Invalid native thread metadata.');
    return { id, path: result.thread.path };
  }
  async archive(id: string): Promise<void> { await this.request('thread/archive', { threadId: id }); }
  async unarchive(id: string): Promise<void> { await this.request('thread/unarchive', { threadId: id }); }
  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 1000);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 3000);
    try { await this.closed; } finally { clearTimeout(terminate); clearTimeout(kill); }
  }
}
