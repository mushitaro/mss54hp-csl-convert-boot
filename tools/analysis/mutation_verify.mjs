// Run with no concurrent dev/test process using these sources. Every mutation is
// restored in finally; a mutant is killed only by assertion failures, not crashes.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const root = 'packages/dme-flash/src/';
const mutations = [
    ['read-agreement', 'flashExecute.ts', 'verified = readBackAgreed && differingOffsets.length === 0;', 'verified = differingOffsets.length === 0;'],
    ['post-cycle-verdict', 'flashExecute.ts', 'completed = verified && encodingFaulted === false;', 'completed = true;'],
    ['ecu-fault', 'flashExecute.ts', 'if (encodingFaulted) verified = false;', 'if (false) verified = false;'],
    ['peer-armed', 'blExecute.ts', 'if (sectorIsArmed(peerBefore)) {', 'if (false) {'],
    ['partial-peer-erase', 'blExecute.ts', 'if (!peerAfter.every(b => b === 0xff)) {', 'if (false) {'],
    ['staged-readback', 'blExecute.ts', 'if (differing.count > 0) {', 'if (false) {'],
    // After the power cycle: the silence while a loader may be running, the magic that is read
    // rather than inferred from an answer, the erase that removes one a loader left, the count
    // of the probe's marks, and the outcome that is reported as unknown rather than as a timeout.
    ['loader-quiet-period', 'blExecute.ts', 'await session.stayQuiet(LOADER_QUIET_MS, (remaining) => {\n                    report(\'quiet\', `${Math.ceil(remaining / 1000)} s`);\n                    hooks.onQuiet?.(remaining, LOADER_QUIET_MS);\n                });\n                try {', 'try {'],
    ['magic-left-set', 'blExecute.ts', 'if (!magicCleared) {', 'if (false) {'],
    ['disarm-erase', 'blExecute.ts', "await eraseStagedSector('the ECU may still be armed');", ''],
    ['disarm-readback', 'blExecute.ts', 'if (!erased.every((b) => b === 0xff)) {', 'if (false) {'],
    ['disarm-failure-says-armed', 'blExecute.ts', 'throw new LoaderStillArmedError(plan.processor,\n                            error instanceof Error ? error.message : String(error));', 'throw error;'],
    ['rehearsal-count', 'blExecute.ts', 'rehearsalComplete: rehearsalPasses === PROBE_PASSES,', 'rehearsalComplete: true,'],
    ['rehearsal-marks-shape', 'blLoader.ts', "if (marks[i] !== 0xff) throw new Error('the probe marks are not a run of passes followed by erased flash');", ''],
    ['unknown-outcome', 'blExecute.ts', 'throw new LoaderOutcomeUnknownError(plan.processor,\n                        error instanceof Error ? error.message : String(error));\n                }\n                const differing', 'throw error;\n                }\n                const differing'],
    // The least the first stage accepts has to carry every stage after it: one word less here and
    // a DME is stranded between stages with a blank calibration and no erase left to it.
    ['counter-chain', 'programmingState.ts', "const minimum = kind === 'program' ? 8 : state.mode === 'normal' ? 10 : 9;", "const minimum = kind === 'program' ? 8 : 9;"],
    ['fast-entry-counter-room', 'session.ts', 'if (remaining < FAST_ENTRY_COUNTER_MINIMUM) {', 'if (false) {'],
    // FAST ENTRY ends in Finish, which the master refuses or charges for part-way through a
    // conversion; and the simulated DME has to answer that Finish as the real one does.
    ['fast-entry-mode', 'session.ts', "if (counter.mode !== 'normal') {", 'if (false) {'],
    ['practice-finish-reference', 'practiceEcu.ts', "if (segment === Segment.Finish && this.programmingKind === 'calibration'\n                && !this.masterCalibrationHasReference()) {", 'if (false) {'],
    // The calibration restore. What it refuses before the erase, what it reads after the erase
    // and after the writes, and what it will not call complete.
    ['restore-write-lock', 'calibrationRestore.ts', "assertWriteUnlocked('calibration restore');", ''],
    ['restore-source-first-byte', 'calibrationRestore.ts', 'if (sectorIsArmed(half) || half[0] !== CALIBRATION_FIRST_BYTE[processor]) {', 'if (false) {'],
    ['restore-source-checksum', 'calibrationRestore.ts', 'if (!checksum.valid || !checksum.paddingIntact) {', 'if (false) {'],
    ['restore-same-ecu', 'calibrationRestore.ts', "if (!match.same) throw stop('other-ecu', match.reason);", ''],
    ['restore-program-mode', 'calibrationRestore.ts', "if (modes.master?.mode === 'program') {", 'if (false) {'],
    ['restore-counter-room', 'calibrationRestore.ts', "await session.preflightProgramming('calibration');", ''],
    ['restore-program-sample', 'calibrationRestore.ts', 'if (!equal(live, source.subarray(from, from + PROGRAM_SAMPLE_LENGTH))) {', 'if (false) {'],
    ['restore-reads-agree', 'calibrationRestore.ts', "if (!equal(first, second)) throw stop('reads-disagree', `two reads of the ${processor} calibration disagree`);", ''],
    ['restore-counter-reads-agree', 'calibrationRestore.ts', "if (!equal(first, second)) throw stop('reads-disagree', `two reads of ${what} disagree`);", ''],
    ['restore-newer-calibration', 'calibrationRestore.ts', "if (before[processor] === 'other') {", 'if (false) {'],
    ['restore-nothing-to-restore', 'calibrationRestore.ts', "if (PROCESSORS.every((processor) => before[processor] === 'backup')\n            && PROCESSORS.every((processor) => modes[processor]?.mode === 'normal')) {", 'if (false) {'],
    ['restore-erase-magic-read', 'calibrationRestore.ts', 'if (!tail.every((byte) => byte === 0xff)) {', 'if (false) {'],
    ['restore-erase-start-read', 'calibrationRestore.ts', 'if (!head.every((byte) => byte === 0xff)) {', 'if (false) {'],
    ['restore-readback-agrees', 'calibrationRestore.ts', 'if (!equal(first, second)) {', 'if (false) {'],
    ['restore-readback-compare', 'calibrationRestore.ts', 'if (differing > 0) {', 'if (false) {'],
    ['restore-finish-strict', 'calibrationRestore.ts', 'await session.finishProgramming();', 'await session.finishProgramming(true);'],
    ['restore-fault-before-cycle', 'calibrationRestore.ts', 'if (dataFault(check) === true) {', 'if (false) {'],
    ['restore-completion-verdict', 'calibrationRestore.ts', 'const completed = dataFault(check) === false;', 'const completed = true;'],
    // Which loaded capture the restore is offered from: a different slave bootloader is accepted
    // only as "standard before, CSL now, CRC holds", and only with nothing else out of place.
    ['stopped-rest-is-calibration', 'calibrationRestore.ts', "if (outside !== 'calibration-only') return 'elsewhere';", ''],
    ['stopped-slave-was-standard', 'calibrationRestore.ts', "const replaced = identifyBootloader(extractSa0(backup, 'slave'), 'slave') === 'standard-m3'\n        && identifyBootloader(now, 'slave') === 'csl'", "const replaced = identifyBootloader(now, 'slave') === 'csl'"],
    ['stopped-slave-is-csl', 'calibrationRestore.ts', "        && identifyBootloader(now, 'slave') === 'csl'\n", ''],
    ['stopped-slave-crc', 'calibrationRestore.ts', "        && verifyBootloaderCrc(now, 'slave').valid;", '        ;'],
    ['stopped-master-bootloader', 'calibrationRestore.ts', 'const start = SA0_IMAGE_OFFSET.slave;', 'const start = SA0_IMAGE_OFFSET.master;'],
    ['control-verdict', 'session.ts', 'if (telegram[1] !== 0x0e && data[6] !== 1 && !pendingCalibration) {', 'if (false) {'],
    ['write-count', 'telegrams.ts', '...addressBytes(ds2Address), bytes.length, ...bytes', '...addressBytes(ds2Address), ...bytes'],
];
mkdirSync('data/verification', {recursive: true});
const results = [];
for (const [name, file, before, after] of mutations) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(name)) continue;
    const path = root + file, onDisk = readFileSync(path, 'utf8');
    // Compared with LF endings so a target spanning lines matches a CRLF working copy too.
    const crlf = onDisk.includes('\r\n'), original = onDisk.replaceAll('\r\n', '\n');
    assert(original.includes(before), `mutation target missing: ${name}`);
    const report = `data/verification/mutation-${name}.json`;
    try {
        const mutated = original.replaceAll(before, after);
        writeFileSync(path, crlf ? mutated.replaceAll('\n', '\r\n') : mutated);
        const run = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
            root + 'completionSafety.test.ts', root + 'reviewSafety.test.ts',
            root + 'flashExecute.test.ts', root + 'blExecute.test.ts',
            root + 'probe.test.ts', root + 'blLoader.test.ts',
            root + 'controlResponse.test.ts',
            root + 'calibrationRestore.test.ts',
            root + 'emulator/calibrationRestore.test.ts',
            root + 'emulator/residentWorkflow.test.ts',
            '--reporter=json', '--outputFile=' + report], {encoding: 'utf8', timeout: 180000});
        if (run.error) throw run.error;
        const parsed = JSON.parse(readFileSync(report, 'utf8'));
        const killed = run.status === 1 && parsed.numFailedTests > 0
            && parsed.testResults.every(result => result.assertionResults.length > 0);
        results.push({name, killed, failedTests: parsed.numFailedTests});
        console.log(`${name}: ${killed ? 'KILLED' : 'SURVIVED/INVALID'} (${parsed.numFailedTests} failed tests)`);
    } finally { writeFileSync(path, onDisk); }
}
writeFileSync(`data/verification/mutations${process.argv.length > 2 ? '-selected' : ''}.json`, JSON.stringify(results, null, 2));
assert(results.every(r => r.killed), 'every selected guard mutation must be detected');
