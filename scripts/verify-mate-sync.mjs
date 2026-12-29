#!/usr/bin/env node
/**
 * packages/mate is a copy of another repository. This fails the build when the copy was edited here,
 * because the edit would be lost at the next update and missing in the other apps.
 *
 *   node scripts/verify-mate-sync.mjs                    compare with packages/mate.vendor.json
 *   node scripts/verify-mate-sync.mjs --update <clone>   copy again from a clean checkout
 *
 * The comparison needs no checkout of the other repository, so it also runs in the cloud.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = 'https://github.com/mushitaro/mate-tsunagi';
const copy = fileURLToPath(new URL('../packages/mate/', import.meta.url));
const manifest = fileURLToPath(new URL('../packages/mate.vendor.json', import.meta.url));

function hashes() {
    const files = readdirSync(copy, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(copy.length).replaceAll('\\', '/'))
        .sort();
    // Line endings are evened out: Git may check the same file out with CRLF on Windows.
    return Object.fromEntries(files.map((file) => [
        file,
        createHash('sha256').update(readFileSync(join(copy, file), 'utf8').replaceAll('\r\n', '\n')).digest('hex'),
    ]));
}

const [flag, clone] = process.argv.slice(2);
if (flag === '--update') {
    if (!existsSync(join(clone, 'src/webSerialCable.ts'))) throw new Error(`${clone} is not a checkout of ${repository}`);
    const git = (...args) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' }).trim();
    if (git('status', '--porcelain')) throw new Error(`${clone} has uncommitted changes, so no commit describes the copy`);
    rmSync(copy, { recursive: true, force: true });
    // What an app needs. The tests stay there.
    cpSync(join(clone, 'src'), copy, { recursive: true, filter: (path) => !path.endsWith('.test.ts') });
    for (const file of ['LICENSE', 'PROVENANCE.md']) cpSync(join(clone, file), join(copy, file));
    writeFileSync(manifest, `${JSON.stringify({
        '//': 'Written by scripts/verify-mate-sync.mjs --update. Change the other repository, not the copy.',
        repository, commit: git('rev-parse', 'HEAD'), files: hashes(),
    }, null, 2)}\n`);
}

const expected = JSON.parse(readFileSync(manifest, 'utf8')).files;
const actual = hashes();
const wrong = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter((f) => expected[f] !== actual[f]);
if (wrong.length > 0) {
    console.error(`packages/mate differs from packages/mate.vendor.json:\n  ${wrong.join('\n  ')}`);
    process.exit(1);
}
console.log(`packages/mate: ${Object.keys(actual).length} files match packages/mate.vendor.json.`);
