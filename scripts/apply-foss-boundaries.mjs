import { copyFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = resolve(process.argv[2]);
const patches = new URL('../patches/', import.meta.url);
const files = {
  'foss-license.ts': 'server/lib/dopameLicense.ts',
  'foss-presence.ts': 'server/services/dopamePresence.ts',
  'foss-app-utilities.ts': 'lib/dopameAppUtilities.ts',
  'foss-federation.ts': 'server/lib/dopameFederation.ts',
  'foss-upload-type.ts': 'server/lib/dopameUploadType.ts',
  'foss-client-license-limits.ts': 'client/hooks/useLicenseLimitsByBehavior.ts',
};
for (const [source, destination] of Object.entries(files)) {
  await copyFile(fileURLToPath(new URL(source, patches)), join(app, destination));
}

const imports = new Map([
  ['@rocket.chat/license', files['foss-license.ts']],
  ['@rocket.chat/federation-matrix', files['foss-federation.ts']],
  ['ee/server/api/v1/middlewares/license', files['foss-license.ts']],
  ['ee/lib/misc/Utilities', files['foss-app-utilities.ts']],
  ['ee/lib/misc/determineFileType', files['foss-upload-type.ts']],
]);

async function rewriteImports(folder) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      await rewriteImports(path);
    }
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const original = await readFile(path, 'utf-8');
    let updated = original.replace(/(\bfrom )'([^'\n]+)'/g, (declaration, prefix, imported) => {
      const destination = imports.get(imported.replace(/^(?:\.\.\/)+(?=ee\/)/, ''));
      if (!destination) return declaration;
      const modulePath = relative(dirname(path), join(app, destination)).slice(0, -3).split(sep).join('/');
      return `${prefix}'${modulePath.startsWith('.') ? modulePath : `./${modulePath}`}'`;
    });
    if (path === join(app, 'server/api/ApiClass.ts')) {
      updated = updated.replace("import { License } from '../lib/dopameLicense';\n", '')
        .replace('license(_options as TypedOptions, License)', 'license(_options as TypedOptions)');
    }
    if (path === join(app, 'app/apps/server/bridges/uploads.ts')) {
      updated = updated.replace('details.type = determineFileType(buffer, details.name);', 'details.type = await determineFileType(buffer);');
    }
    if (updated !== original) await writeFile(path, updated);
  }
}

for (const path of ['server', 'app', 'client', 'lib']) await rewriteImports(join(app, path));

const manifestPath = join(app, 'package.json');
const manifestText = await readFile(manifestPath, 'utf-8');
const manifest = JSON.parse(manifestText);
const excludedWorkspaces = [
  '@rocket.chat/abac', '@rocket.chat/federation-matrix', '@rocket.chat/license', '@rocket.chat/media-calls',
  '@rocket.chat/network-broker', '@rocket.chat/omni-core-ee', '@rocket.chat/omnichannel-services',
  '@rocket.chat/pdf-worker', '@rocket.chat/presence',
];
for (const name of excludedWorkspaces) delete manifest.dependencies[name];
const updatedManifest = `${JSON.stringify(manifest, null, '\t')}\n`;
if (manifestText !== updatedManifest) await writeFile(manifestPath, updatedManifest);
