import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultStateDir, isDefaultStateDir } from '../../server/state-dir.js';
import { serviceLabel } from '../../server/link/service.js';

test('the account\'s own state folder is known under any name that leads to it, and no other folder is', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tower-state-dir-')));
  const home = process.env.HOME;
  t.after(async () => { process.env.HOME = home; await rm(root, { recursive: true, force: true }); });
  // As on a computer whose home folder moved: the service still names the old folder, and the new home links to it.
  const old = join(root, 'old-home', '.agent-monitor');
  await mkdir(old, { recursive: true });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'elsewhere'));
  process.env.HOME = join(root, 'home');
  assert.ok(isDefaultStateDir(defaultStateDir()), 'also before the folder is there');
  assert.ok(!isDefaultStateDir(old));
  await symlink(old, defaultStateDir());
  assert.ok(isDefaultStateDir(defaultStateDir()) && isDefaultStateDir(old) && isDefaultStateDir(`${old}/`));
  assert.ok(!isDefaultStateDir(join(root, 'elsewhere')) && !isDefaultStateDir(join(root, 'missing')));
  // The installed service keeps the name it was installed under.
  assert.notEqual(serviceLabel(old), serviceLabel(defaultStateDir()));
});
