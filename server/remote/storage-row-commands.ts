import type { StorageDomainSchema } from '../storage/contract.js';
import type { DomainReadContext } from '../storage/domain.js';
import { refuse, requireCurrent, rowDomain, type RowStore } from '../storage/row-commands.js';
import { object } from '../storage/rows.js';
import { externalFormat, type ExternalCodec, type ExternalRow } from './storage-rows.js';

const WORKFLOW_CHANNELS = ['slack', 'github'];
const CHANNEL_BYTES = 10_000_000;
const CAPACITY: Record<string, number> = { request: 20_000, job: 100, workflow: 10_000, rule: 100 };

/** Fixed code and SQL in the one storage thread; a codec comes from its owner's module, never from a payload. */
export function externalDomain(schema: StorageDomainSchema, codec: ExternalCodec) {
  const t = codec.table;
  /** One channel's size as the JSON document it once was. */
  const channelBytes = (context: DomainReadContext, channel: string): number => {
    const groups = context.prepare(`SELECT kind,count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM ${t}_rows WHERE channel = ? GROUP BY kind`).all(channel) as { kind: string; n: number; bytes: number }[];
    const wrapper = groups.find(group => group.kind === 'settings')?.bytes ?? 2;
    return groups.reduce((sum, group) => sum + group.bytes + (group.kind === 'settings' ? 0 : Math.max(0, group.n - 1)), 0) - 2 + Buffer.byteLength('{"rules":[],"workflows":[]}') + (wrapper > 2 ? 1 : 0);
  };
  const unfinished = `(status IN ('received','matching','dispatching','running','composing','sending','reply-uncertain','admission-uncertain')
    OR EXISTS (SELECT 1 FROM ${t}_links l WHERE l.channel = ${t}_rows.channel AND l.kind = ${t}_rows.kind AND l.id = ${t}_rows.id AND l.status IN ('sending','uncertain','pending','delivering')))`;
  const store: RowStore<ExternalRow> = {
    ...externalFormat(codec.scope), schema, prefix: t, rowTable: `${t}_rows`, modes: ['update'],
    columns(row) {
      const { status = null, created = null, scheduled = null, controller = null, operation = null, request = null, fingerprint = null, issued = null, received = null, account = null } = codec.validate(row);
      return { bytes: Buffer.byteLength(row.json), status, created, scheduled, controller, operation, request, fingerprint, issued, received, account };
    },
    write(context, { mode }, apply) {
      const before = codec.scope === 'automation-workflows' ? WORKFLOW_CHANNELS.map(channel => ({ channel, bytes: channelBytes(context, channel) })) : [];
      apply(row => {
        if (row.remove) return;
        context.prepare(`DELETE FROM ${t}_links WHERE channel = ? AND kind = ? AND id = ?`).run(row.channel, row.kind, row.id);
        for (const link of codec.validate(row).links ?? []) context.prepare(`INSERT OR REPLACE INTO ${t}_links (channel,kind,id,relation,target,status) VALUES (?,?,?,?,?,?)`).run(row.channel, row.kind, row.id, link.kind, link.id, link.status ?? null);
      });
      const groups = context.prepare(`SELECT channel,kind,count(*) AS n,count(DISTINCT ordinal) AS ordinals FROM ${t}_rows GROUP BY channel,kind`).all() as { channel: string; kind: string; n: number; ordinals: number }[];
      if (groups.some(group => group.n !== group.ordinals || group.n > (CAPACITY[group.kind] ?? 1))) refuse('External row capacity/order exceeded.');
      const bytes = (context.prepare(`SELECT coalesce(sum(bytes),0) AS n FROM ${t}_rows`).get() as { n: number }).n;
      if (mode === 'import') {
        codec.validateCollection(context.prepare(`SELECT channel,kind,id,ordinal,json FROM ${t}_rows ORDER BY channel,kind,ordinal`).all() as unknown as ExternalRow[]);
        if (before.some(({ channel }) => !groups.some(group => group.channel === channel && group.kind === 'settings'))) refuse('Missing workflow channel wrapper.');
      } else {
        for (const { channel, bytes: old } of before) { const now = channelBytes(context, channel); if (now > CHANNEL_BYTES && now > old) refuse('Slack 저장 용량이 가득 찼습니다.'); }
        if (bytes > codec.maxBytes && bytes > (context.prepare(`SELECT bytes FROM ${t}_state WHERE singleton = 1`).get() as { bytes: number }).bytes) refuse('External domain capacity exceeded.');
      }
      return { state: { bytes } };
    },
    commands: {
      capacity: { kind: 'read', run(context, payload) {
        const input = object(payload); requireCurrent(context, store, input);
        return { bytes: channelBytes(context, String(input.channel)) };
      } },
      unfinished: { kind: 'read', run(context, payload) {
        const input = object(payload); requireCurrent(context, store, input);
        return !!context.prepare(`SELECT 1 FROM ${t}_rows WHERE channel = ? AND ${unfinished} LIMIT 1`).get(String(input.channel));
      } },
      foreignUnfinished: { kind: 'read', run(context, payload) {
        const input = object(payload); requireCurrent(context, store, input);
        return !!context.prepare(`SELECT 1 FROM ${t}_rows WHERE channel = ? AND kind = 'workflow' AND account <> ? AND ${unfinished} LIMIT 1`).get(String(input.channel), String(input.account));
      } },
    },
  };
  return rowDomain(store);
}
