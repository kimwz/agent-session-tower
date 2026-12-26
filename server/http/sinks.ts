import { basename } from 'node:path/posix';
import { pipeline } from 'node:stream/promises';
import type { AttachmentStore } from '../stores/attachments.js';
import { isImageAttachment } from '../../shared/attachments.js';
import type { ServerResponse } from 'node:http';
import { STATUS } from '../../shared/errors.js';
import type { StreamSink } from '../streams/sink.js';
import type { OpenedWorkspaceFile } from '../workspace-files.js';

function sink(res: ServerResponse, head: (length?: number | string) => Record<string, string | number>): StreamSink {
  let opened = false;
  return {
    body: res,
    get opened() { return opened; },
    open(info = {}) { opened = true; res.writeHead(200, head(info.length)); },
    refuse(kind) { res.writeHead(STATUS[kind]).end(); },
    cutOff(graceMs) {
      const socket = res.socket;
      if (!socket || socket.destroyed) { res.destroy(); return; }
      const timer = setTimeout(() => res.destroy(), graceMs);
      socket.once('close', () => clearTimeout(timer));
      socket.end();
    },
  };
}

/** An event stream: never cached, never buffered by a proxy. */
export const sseSink = (res: ServerResponse): StreamSink => sink(res, () => ({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }));

/** Audio read aloud: mp3, never cached; with a length it is a finite file a player can seek in. */
export const audioSink = (res: ServerResponse): StreamSink => sink(res, length => ({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', ...(length !== undefined ? { 'Content-Length': length } : {}) }));

/**
 * Whether an answer already ended (sign-out, disconnect, sharing change). HTTP/1 answers say so themselves; the link's
 * HTTP/2 compatibility answers only through their stream. Piping into an ended HTTP/2 answer never settles, so a file
 * sent into one would stay open.
 */
const ended = (res: ServerResponse) => res.destroyed || Boolean((res as { stream?: { destroyed?: boolean } }).stream?.destroyed);

/** Ends work done only for this answer once nobody waits for it any more. */
export function untilClosed(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (ended(res)) controller.abort(); else res.once('close', () => controller.abort());
  return controller.signal;
}

/** Names a file in an answer, whatever characters its name has. */
const named = (name: string) => `filename="attachment"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;

export async function sendStoredAttachment(res: ServerResponse, store: AttachmentStore, id: string, head: boolean,
  authorize: (sessionId: string) => Promise<void> = async () => {}): Promise<void> {
  const value = await store.openVerified(id);
  try {
    await authorize(value.sessionId);
    if (ended(res)) return;
    const { metadata } = value;
    const inline = isImageAttachment(metadata.mimeType);
    res.writeHead(200, { 'Content-Type': inline ? metadata.mimeType : 'application/octet-stream', 'Content-Length': metadata.size, 'Cache-Control': 'no-store',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; ${named(metadata.name)}`,
      'Content-Security-Policy': "sandbox; default-src 'none'; base-uri 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' });
    if (head) res.end();
    else await pipeline(value.file.createReadStream({ start: 0, autoClose: false }), res);
  } finally { await value.file.close(); }
}

/**
 * The single byte range a player asks for, as inclusive offsets; `undefined` means the whole file (no header, one the
 * server may ignore, or several ranges) and `null` a range that lies past the end.
 */
export function byteRange(header: string | string[] | undefined, size: number): { start: number; end: number } | null | undefined {
  // An empty file has no bytes to range over; players asking for `bytes=0-` get it whole.
  if (typeof header !== 'string' || size === 0) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix)) return undefined;
    if (suffix === 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : Infinity;
  if (!Number.isSafeInteger(start) || (match[2] && !Number.isSafeInteger(last)) || last < start) return undefined;
  if (start >= size) return null;
  return { start, end: Math.min(last, size - 1) };
}

/**
 * Sends an opened workspace file, or the range of it a player asks for, and closes it: media to be shown or played, any
 * other file as a download. The headers keep any file, whatever its bytes really are, from running as a page in Tower's
 * origin.
 */
export async function sendWorkspaceFile(res: ServerResponse, file: OpenedWorkspaceFile, range: string | string[] | undefined, head: boolean): Promise<void> {
  try {
    if (ended(res)) return;
    const headers = { 'Content-Type': file.type ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
      'Content-Disposition': file.type ? 'inline' : `attachment; ${named(basename(file.path))}`,
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'" };
    const wanted = byteRange(range, file.size);
    if (wanted === null) {
      res.writeHead(416, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Range': `bytes */${file.size}`, 'Cache-Control': 'no-store' });
      res.end(head ? undefined : JSON.stringify({ error: 'Requested range is outside the file.' }));
      return;
    }
    const { start, end } = wanted ?? { start: 0, end: file.size - 1 };
    res.writeHead(wanted ? 206 : 200, { ...headers, 'Content-Length': end - start + 1,
      ...(wanted ? { 'Content-Range': `bytes ${start}-${end}/${file.size}` } : {}) });
    if (head || end < start) { res.end(); return; }
    await pipeline(file.handle.createReadStream({ start, end, autoClose: false }), res);
  } finally { await file.handle.close(); }
}
