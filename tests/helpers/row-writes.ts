/** What a save of `scope` commits, as text, when `args` (of StorageClient.write) is that save's one `apply` command. */
export function savedText(args: readonly unknown[], scope = 'runs'): string | undefined {
  return args[0] === scope && args[1] === 'apply' ? Buffer.from((args[2] as { data: string }).data, 'base64').toString('utf8') : undefined;
}
/** The rows of the same save, each with its JSON read back; none for any other command. */
export function savedRows(args: readonly unknown[], scope = 'runs'): { kind: string; id: string; remove?: true; value: any }[] {
  return (savedText(args, scope) ?? '').trim().split('\n').slice(1).map(line => { const row = JSON.parse(line); return { ...row, value: JSON.parse(row.json) }; });
}
