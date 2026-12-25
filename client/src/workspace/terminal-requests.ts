import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { api, ApiError } from '../common/lib';
import { nodeHeaders, nodePath } from '../remote/scope';

/** A tab's requests, for this computer or the joined computer `node`, with the page's request token. A server makes a new token whenever it starts. */
export class TerminalRequests {
  constructor(private readonly node: string | undefined, public token: string) {}

  /** Takes the token the server has now. */
  async renew(): Promise<void> { this.token = (await api<{ token: string }>('/api/bootstrap')).token; }

  /** `once` is the ID of a request another computer must run only once, even when it is sent again later. */
  async post<T>(path: string, body: object, once?: string): Promise<T> {
    // Another computer runs a request once per request ID, including when it is sent again below.
    const extra = this.extra(once);
    const used = this.token;
    try { return await this.send(path, body, extra); }
    catch (error) {
      // A 403 is refused before anything was done. Never retry a lost response.
      if (!(error instanceof ApiError) || error.status !== 403) throw error;
      await this.renew();
      if (this.token === used) throw error;
      return this.send(path, body, extra);
    }
  }

  /**
   * Asks something of shell `id`. A key is sent only once, whatever the answer: by the time a new token is there, its
   * connection may have ended and the page may have said that the key did not arrive. The reconnect brings the token.
   */
  shell(id: string, action: 'input' | 'resize' | 'close', body: object): Promise<unknown> {
    const path = `/api/workspace/terminals/${encodeURIComponent(id)}/${action}`;
    return action === 'input' ? this.send(path, body, this.extra()) : this.post(path, body);
  }

  private extra(once?: string): Record<string, string> { return once ? { 'X-Tower-Request-Id': once } : nodeHeaders(this.node, {}); }

  private send<T>(path: string, body: object, extra: Record<string, string>): Promise<T> {
    return api<T>(nodePath(this.node, path), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: this.token, ...extra }, body: JSON.stringify(body) });
  }
}
