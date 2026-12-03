import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory


parser = argparse.ArgumentParser(description='Verify and install pinned Meteor build packages.')
parser.add_argument('warehouse', type=Path)
parser.add_argument('receipt', type=Path)
parser.add_argument('--download-dir', type=Path, help='Fetch any missing package archives into this directory.')
options = parser.parse_args()
warehouse, receipt_path = options.warehouse, options.receipt
assert (warehouse / 'meteor').is_file()


def fetch(filename, record):
    assert record['url'].startswith('https://warehouse.meteor.com/builds/')
    filename.parent.mkdir(parents=True, exist_ok=True)
    partial = filename.with_suffix('.part')
    subprocess.run([
        'curl', '--fail', '--silent', '--show-error', '--location', '--connect-timeout', '10', '--max-time', '45',
        '--retry', '2', '--output', partial, record['url'],
    ], check=True)
    with partial.open('rb') as archive:
        assert hashlib.file_digest(archive, 'sha256').hexdigest() == record['sha256']
    partial.replace(filename)


def inspect(directory, record):
    metadata = json.loads((directory / 'isopack.json').read_text())['isopack-2']
    assert metadata['name'] == record['name'] and metadata['version'] == record['version']
    arches = [build['arch'] for build in metadata['builds']]
    assert set(arches) == set(record['arches'].split('+'))
    assert all(re.fullmatch(r'[a-zA-Z0-9_.-]+', arch) for arch in arches)
    return '+'.join(arches)


for record in json.loads(receipt_path.read_text()):
    name = record['name'].replace(':', '_')
    version = record['version']
    assert re.fullmatch(r'[a-z0-9_-]+', name) and re.fullmatch(r'\d+\.\d+\.\d+', version)
    archives = options.download_dir or receipt_path.parent
    filename = archives / record['file']
    assert filename.parent == archives
    if not filename.is_file() and options.download_dir:
        fetch(filename, record)
    with filename.open('rb') as archive:
        assert hashlib.file_digest(archive, 'sha256').hexdigest() == record['sha256']
    packages = warehouse / 'packages' / name
    packages.mkdir(exist_ok=True)
    installed = packages / version
    if not installed.exists():
        with TemporaryDirectory(prefix='.recover-', dir=packages) as scratch:
            staging = Path(scratch)
            with tarfile.open(filename) as archive:
                archive.extractall(staging, filter='data')
            directory, = staging.iterdir()
            arches = inspect(directory, record)
            target = packages / f'.{version}.{record["sha256"][:12]}++{arches}'
            if target.exists():
                inspect(target, record)
            else:
                directory.rename(target)
            installed.symlink_to(target.name)
    print(f'{record["name"]}@{version} installed for {inspect(installed, record)}', flush=True)
