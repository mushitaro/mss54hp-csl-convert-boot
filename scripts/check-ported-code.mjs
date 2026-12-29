#!/usr/bin/env node
/**
 * Which files still make or carry telegrams the old way, and that it does not spread.
 *
 * Everything that only reads goes through packages/dme-flash/src/readSession.ts: Mate's link
 * (packages/mate) and the telegrams of packages/ds2-next. The older code, carried over from the TUNER,
 * stays for the stages that erase and write until those have been tried on a bench DME.
 * docs/link.md says what has to happen for each part.
 *
 *     node scripts/check-ported-code.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../packages/', import.meta.url));
const DME = 'dme-flash/src/';

/** A file leaves this list when its last old line is gone. */
const OLD = {
    [`${DME}ds2.ts`]: 'frames; the words for a status and for a wrong echo, which reading uses too',
    [`${DME}seedKey.ts`]: 'the login in front of a stage that writes',
    [`${DME}telegrams.ts`]: 'erase, write, recycling, finish, the loader hand-over, the speed; what the checksum bits mean',
    [`${DME}transport.ts`]: 'one exchange, its repeats, and the lock on writing',
    [`${DME}session.ts`]: 'the order of the stages that write, and FAST ENTRY',
    [`${DME}fastEntry.ts`]: 'the erase and the write of the service block',
    [`${DME}fullSpaceRead.ts`]: 'a read telegram for a plan; only its tests still ask for it',
};
/** They answer instead of asking, so they need the frames whoever asks. */
const SIMULATORS = [`${DME}mockDme.ts`, `${DME}practiceEcu.ts`];

/** What makes, reads or sends a telegram the old way. */
const TELEGRAMS = /\b(buildDs2Frame|parseDs2Frame|calculateKey|keyBytes|Ds2Link|build[A-Za-z]*(?:Telegram|Payload))\b/;
const OWN = /^(mate|ds2-next)\//;

/** Every import and re-export of a file: what it takes, and from where. */
const importsOf = (text) => [...text.matchAll(/^(?:import|export)\s+([^;]*?)\s*from\s+['"]([^'"]+)['"]/gm)]
    .map(([, names, from]) => ({ names, from }));

function problemsOf(files) {
    const problems = [];
    for (const [name, text] of Object.entries(files)) {
        for (const { names, from } of importsOf(text)) {
            if (OWN.test(name)) {
                const inside = from.startsWith('.') && new URL(from, `file:///${name}`).pathname.slice(1).startsWith(`${name.split('/')[0]}/`);
                if (!inside) problems.push(`${name} imports ${from}, outside its copy`);
            } else if (TELEGRAMS.test(names) && !(name in OLD) && !SIMULATORS.includes(name)) {
                problems.push(`${name} takes ${TELEGRAMS.exec(names)[0]} from ${from}; reads belong in readSession.ts`);
            }
        }
    }
    for (const name of [...Object.keys(OLD), ...SIMULATORS]) if (!(name in files)) problems.push(`${name} is gone: take it off the list`);
    return problems;
}

const files = Object.fromEntries(readdirSync(packages, { recursive: true, encoding: 'utf8' })
    .map((f) => f.replaceAll('\\', '/'))
    .filter((f) => /^[^/]+\/src\/.*\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => [f, readFileSync(packages + f, 'utf8')]));

// A check that finds nothing because it no longer looks would pass as well.
const planted = {
    [`${DME}x.ts`]: "import {\n    buildDs2Frame,\n} from './ds2';",
    'web/src/x.tsx': "import { Ds2Link } from 'dme-flash';",
    'mate/src/x.ts': "import { a } from '../../dme-flash/src/ds2';",
    'ds2-next/src/mss54/x.ts': "import { a } from '../../../mate/src/link.ts';",
};
const problems = problemsOf(files);
for (const [name, text] of Object.entries(planted)) {
    if (problemsOf({ ...files, [name]: text }).length <= problems.length) problems.push(`the check does not see what is planted in ${name}`);
}

for (const problem of problems) console.error(`  ${problem}`);
if (problems.length === 0) {
    console.log(`Telegrams are made the old way in these ${Object.keys(OLD).length} files and nowhere else:`);
    for (const [name, why] of Object.entries(OLD)) console.log(`  packages/${name} - ${why}`);
}
process.exit(problems.length ? 1 : 0);
