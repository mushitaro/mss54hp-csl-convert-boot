#!/usr/bin/env node
/**
 * packages/mate and packages/ds2-next are copies out of other repositories. packages/VENDOR.json
 * says which commit each one is; to change the version, run --update and nothing else.
 *
 *   node scripts/vendor.mjs                           compare the copies with packages/VENDOR.json
 *   node scripts/vendor.mjs --update <name> <clone>   copy again from a clean checkout
 *
 * A copy that was edited here fails the build: the edit would be lost at the next update and
 * missing in the other apps. The comparison needs no checkout, so it also runs in the cloud.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../packages/', import.meta.url));
const manifestPath = join(packages, 'VENDOR.json');
/** `taken` is what this app needs, and the record of where it comes from. */
const SOURCES = {
    mate: {
        repository: 'private, the same author',
        folder: '.',
        taken: ['LICENSE', 'PROVENANCE.md', 'src'],
    },
    // Only what the DME needs. Its tests, tools and records stay where they are.
    'ds2-next': {
        repository: 'private, the same author',
        folder: 'ds2-next',
        taken: [
            'src/peer.ts',
            'src/failure.ts',
            'src/ds2/framing.ts',
            'src/ds2/login.ts',
            'src/ds2/peer.ts',
            'src/ds2/read.ts',
            'src/ds2/requests.ts',
            'src/ds2/bytes.ts',
            'src/ds2/user-info.ts',
            'src/mss54',
        ],
    },
};

function hashes(name) {
    const copy = join(packages, name);
    const files = readdirSync(copy, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(copy.length + 1).replaceAll('\\', '/'))
        .sort();
    // Line endings are evened out: Git may check the same file out with CRLF on Windows.
    return Object.fromEntries(files.map((file) => [
        file,
        createHash('sha256').update(readFileSync(join(copy, file), 'utf8').replaceAll('\r\n', '\n')).digest('hex'),
    ]));
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

const [flag, name, clone] = process.argv.slice(2);
if (flag === '--update') {
    const source = SOURCES[name];
    if (!source || !clone) throw new Error(`usage: --update <${Object.keys(SOURCES).join(' | ')}> <clone>`);
    const git = (...args) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' }).trim();
    if (git('status', '--porcelain')) throw new Error(`${clone} has uncommitted changes, so no commit describes the copy`);
    const copy = join(packages, name);
    const from = join(clone, source.folder);
    const missing = source.taken.filter((item) => !existsSync(join(from, item)));
    if (missing.length > 0) throw new Error(`${from} has no ${missing.join(', ')}`);
    rmSync(copy, { recursive: true, force: true });
    for (const item of source.taken) cpSync(join(from, item), join(copy, item), { recursive: true });
    manifest['//'] = 'Written by scripts/vendor.mjs --update. Change the other repository, not the copy.';
    manifest[name] = { repository: source.repository, folder: source.folder, commit: git('rev-parse', 'HEAD'), files: hashes(name) };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

let failed = false;
for (const each of Object.keys(SOURCES)) {
    const expected = manifest[each]?.files ?? {};
    const actual = hashes(each);
    const wrong = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter((f) => expected[f] !== actual[f]);
    if (!manifest[each] || wrong.length > 0) {
        failed = true;
        console.error(`[vendor] ${each} differs from packages/VENDOR.json:\n  ${wrong.join('\n  ')}`);
    } else {
        console.log(`[vendor] ${each}: ${Object.keys(actual).length} files match commit ${manifest[each].commit.slice(0, 7)}.`);
    }
}
if (failed) process.exit(1);
