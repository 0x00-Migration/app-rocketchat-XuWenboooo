import { readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

const [, , restrictedSourcePath, bundlePath] = process.argv;
if (!restrictedSourcePath || !bundlePath) throw new Error('Supply excluded upstream source and the built Meteor bundle.');
const mitCoreTypingDirectories = [];

async function* packageFiles(root, folder = root, skipDependencies = false) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink() && !skipDependencies) {
      const target = relative(root, await realpath(path));
      if (isAbsolute(await readlink(path)) || target === '..' || target.startsWith(`..${sep}`) || isAbsolute(target)) {
        throw new Error(`Bundle link points outside the package: ${relative(root, path)}`);
      }
    }
    if (entry.isDirectory()) {
      if (skipDependencies && entry.name === 'node_modules') continue;
      const bundleEntry = relative(root, path).split(sep).join('/');
      if (!skipDependencies && entry.name === 'ee') {
        // This workspace originates in upstream packages/core-typings, outside both EE source roots.
        if (!/(?:^|\/)node_modules\/@rocket\.chat\/core-typings\/(?:src|dist)\/ee$/.test(bundleEntry)) {
          throw new Error(`Excluded directory in Meteor bundle: ${bundleEntry}`);
        }
        mitCoreTypingDirectories.push(bundleEntry);
      }
      yield* packageFiles(root, path, skipDependencies);
    }
    if (basename(path) === 'package.json' && entry.isFile()) yield path;
  }
}

const restricted = new Set();
const source = resolve(restrictedSourcePath);
const bundle = resolve(bundlePath);
for await (const path of packageFiles(source, source, true)) {
  const json = JSON.parse(await readFile(path, 'utf-8'));
  if (typeof json.name === 'string') restricted.add(json.name);
}
if (restricted.size === 0) throw new Error('No package names found in excluded upstream source.');

let checked = 0;
let browserModuleManifestsChecked = 0;
for await (const path of packageFiles(bundle)) {
  const name = relative(bundle, path).split(sep).join('/');
  const contents = await readFile(path, 'utf-8');
  const packageNameInPath = name.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/)?.[1];
  if (restricted.has(packageNameInPath)) throw new Error(`Restricted upstream package ${packageNameInPath}: ${name}`);
  if (/^programs\/web\.browser(?:\.legacy)?\/dynamic\//.test(name) && /^function module\(/.test(contents)) {
    const exportedName = contents.match(/\.exports=\{name:("(?:[^"\\]|\\.)*")/)?.[1];
    if (exportedName && restricted.has(JSON.parse(exportedName))) throw new Error(`Restricted browser module: ${name}`);
    browserModuleManifestsChecked++;
    continue;
  }
  let json;
  try {
    json = JSON.parse(contents.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid package manifest ${name}`, { cause: error });
  }
  if (restricted.has(json.name)) throw new Error(`Restricted upstream package ${json.name}: ${name}`);
  checked++;
}
console.log(JSON.stringify({
  excludedPackageNames: [...restricted].sort(),
  bundlePackageRecordsChecked: checked,
  browserModuleManifestsChecked,
  mitCoreTypingDirectories: mitCoreTypingDirectories.sort(),
}, null, 2));
