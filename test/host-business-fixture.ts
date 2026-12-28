import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {artifacts,sha256} from '../scripts/lib/artifacts.mjs';
import {partDigest} from '../scripts/lib/release-combination.mjs';

export async function stage(root: string, id: number, source: string) {
  const commit = String(id).repeat(40), directory = join(root, commit + '-host');
  const entry = 'dist/src/host/business.js';
  await mkdir(join(directory, 'dist/src/host'), {recursive: true});
  await writeFile(join(directory, entry), source);
  const manifest = {formatVersion: 1, role: 'host', sourceCommit: commit, version: '2.0.' + id,
    runtime: await artifacts(join(directory, 'dist')), dependencies: {}};
  const bytes = JSON.stringify(manifest);
  await writeFile(join(directory, 'release.json'), bytes);
  return {directory, commit, manifestSha256: sha256(bytes), digest: partDigest(manifest, [entry])};
}
