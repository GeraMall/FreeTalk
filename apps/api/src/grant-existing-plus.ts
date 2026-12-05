import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { db } from './db.js';
import {
  applyLifetimeRecipients,
  lifetimeSnapshotSchema,
  snapshotLifetimeRecipients,
} from './lifetime-plus-grant.js';

const [mode, first, second] = process.argv.slice(2);
try {
  if (mode === 'snapshot' && first && second) {
    if (!isAbsolute(second)) throw new Error('Private snapshot output must be an absolute path');
    const snapshot = await snapshotLifetimeRecipients(first);
    const bytes = JSON.stringify(snapshot, null, 2) + '\n';
    await writeFile(second, bytes, { mode: 0o600, flag: 'wx' });
    console.log(
      JSON.stringify({
        mode: 'read-only-snapshot',
        count: snapshot.userIds.length,
        cutoffAt: snapshot.cutoffAt,
        actorId: snapshot.actorId,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        output: second,
      }),
    );
  } else if (mode === 'apply' && first && second) {
    if (!isAbsolute(first)) throw new Error('Snapshot input must be an absolute path');
    const bytes = await readFile(first);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!/^[0-9a-f]{64}$/.test(second) || hash !== second)
      throw new Error('Reviewed snapshot SHA256 does not match');
    const snapshot = lifetimeSnapshotSchema.parse(JSON.parse(bytes.toString('utf8')));
    const result = await applyLifetimeRecipients(
      snapshot,
      hash,
      'Owner-authorized free lifetime Trlka Plus for the reviewed existing-account snapshot',
    );
    console.log(JSON.stringify(result));
  } else {
    throw new Error(
      'Usage: grant-existing-plus.js snapshot <verified-admin-UUID> <absolute-private-output.json> OR apply <absolute-reviewed-snapshot.json> <SHA256>',
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Lifetime grant failed');
  process.exitCode = 1;
} finally {
  await db.end();
}
