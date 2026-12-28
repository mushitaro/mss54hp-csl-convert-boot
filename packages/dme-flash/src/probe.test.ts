/**
 * The probe stage, end to end over DS2 against a simulated ECU.
 *
 * `emulator/probeLoader.test.ts` proves the probe does the right thing once the CPU is executing
 * it. This proves the other half: the telegrams that get it there, the plan that refuses to let it
 * carry a bootloader, and the result the operator is shown afterwards.
 *
 * The property the whole probe exists for is narrow. The magic is checked by the reset handler
 * before the SIM, the stack or the K-line come up, so arming is irreversible over OBD and **the
 * first arming is the first execution** - there is no rehearsal. What the probe buys is that the
 * first thing ever armed is the smallest program that can prove the machine setup works, and that
 * it never touches SA0 while doing it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { Ds2Session } from './session';
import { runBlReplace, LoaderOutcomeUnknownError, LoaderStillArmedError } from './blExecute';
import { planProbe, planBlReplace, validateBlReplace, assertBlReplaceable } from './blReplace';
import {
    buildProbeSector, buildStagedSector, carriesNoBootloaderImage,
    STAGING_DS2_ADDRESS, MAGIC_OFFSET, BOOTLOADER_IMAGE_OFFSET, STAGED_MAGIC, MAGIC_CLEARED,
    STAGED_SECTOR_LENGTH, PROBE_PROGRESS_OFFSET, PROBE_PASSES, LOADER_QUIET_MS,
} from './blLoader';
import { practiceEcuImage, practiceProgrammingTransport, practiceSa0, type PracticeDme } from './practiceEcu';
import { patchToCsl, SA0_LENGTH } from './bootloaderImage';
import { withSimulatedEcu } from './writeLock';
import { inspectProgrammingCounter, requireProgrammingCounter } from './programmingState';
import { assemble } from './emulator/asm68k';
import type { Processor } from './imageLayout';

const probe = assemble(readFileSync('tools/loader/probe.s', 'utf8'));
const replace = assemble(readFileSync('tools/loader/replace.s', 'utf8'));

/** What happened on the line and on the clock, in order. */
type Moment = { kind: 'tx' } | { kind: 'wait'; ms: number } | { kind: 'power-cycle' };

/** A probe run against a simulated ECU, with the ignition cycled for real by `PracticeDme`. */
async function runProbe(processor: Processor, fault: PracticeDme['loaderFault'] = null) {
    const image = practiceEcuImage();
    const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
    dme.loaderFault = fault;
    const timeline: Moment[] = [];
    const session = new Ds2Session(transport, {
        delay: async (ms) => { timeline.push({ kind: 'wait', ms }); },
        onTraffic: (direction) => { if (direction === 'tx') timeline.push({ kind: 'tx' }); },
    });
    const events: string[] = [];
    const countdown: number[] = [];

    // What SA0 already is. For a probe this is also what it must still be afterwards - the same
    // comparison the replacement uses, meaning the opposite thing.
    const before = practiceSa0(processor);

    return withSimulatedEcu(async () => {
        const sector = buildProbeSector(processor, probe.bytes);
        const plan = planProbe(sector);
        const outcome = await runBlReplace(session, plan, before, {
            onEvent: (line) => events.push(line),
            onQuiet: (remaining) => countdown.push(remaining),
            // The simulated ECU runs its own reset handler; nothing is applied by hand here.
            onPowerCycle: async () => { timeline.push({ kind: 'power-cycle' }); dme.powerCycle(); },
        });
        return { outcome, events, image, dme, plan, before, timeline, countdown };
    });
}

describe('the probe sector', () => {
    it('carries the loader and the magic, and no bootloader image at all', async () => {
        await withSimulatedEcu(async () => {
            const sector = buildProbeSector('slave', probe.bytes);
            expect(sector.purpose).toBe('probe');
            expect(carriesNoBootloaderImage(sector.bytes)).toBe(true);
            // Erased, not zeroed: this region is never programmed, so it stays as the erase left it.
            expect(sector.bytes[BOOTLOADER_IMAGE_OFFSET]).toBe(0xff);
            expect(sector.bytes.slice(0, probe.bytes.length)).toEqual(probe.bytes);
        });
    });

    it('still refuses a first byte the processor will not run', async () => {
        // Both the reset path and cmd 0x34 test the top byte of the longword at 0x8000 and refuse
        // the value a genuine calibration starts with. A probe is not exempt from that.
        await withSimulatedEcu(async () => {
            expect(() => buildProbeSector('master', Uint8Array.from([0x01, 0x00, 0x4e, 0x71])))
                .toThrow(/refuses/);
            expect(() => buildProbeSector('slave', Uint8Array.from([0x02, 0x00, 0x4e, 0x71])))
                .toThrow(/refuses/);
        });
    });

    it('is gated by the write lock exactly like a replacement sector', () => {
        // Not a telegram, but it exists only to become one, and building it is where a mistake
        // turns into bytes.
        expect(() => buildProbeSector('slave', probe.bytes)).toThrow();
    });
});

describe('a probe plan', () => {
    it('arms the ECU the same way a replacement does, and says so', async () => {
        await withSimulatedEcu(async () => {
            const plan = planProbe(buildProbeSector('slave', probe.bytes));
            expect(validateBlReplace(plan)).toEqual([]);
            // The point of no return is not softened by the probe being small. Arming is arming.
            expect(plan.pointOfNoReturn).toBeGreaterThanOrEqual(0);
            expect(plan.steps[plan.pointOfNoReturn]?.armsTheEcu).toBe(true);
            expect(plan.steps.some((s) => s.kind === 'power-cycle')).toBe(true);
        });
    });

    it('never names a bootloader address', async () => {
        await withSimulatedEcu(async () => {
            const plan = planProbe(buildProbeSector('master', probe.bytes));
            const base = STAGING_DS2_ADDRESS.master;
            for (const step of plan.steps) {
                if (step.ds2Address === undefined || step.ds2Address === 0) continue;
                expect(step.ds2Address).toBeGreaterThanOrEqual(base);
                expect(step.ds2Address).toBeLessThan(base + STAGED_SECTOR_LENGTH);
            }
        });
    });

    /**
     * The mislabelling this validator exists for.
     *
     * A probe carrying a bootloader image would arm an SA0 rewrite behind a screen that promises
     * the bootloader will not be touched - the operator would consent to a different operation
     * from the one that ran. So the purpose is re-derived from the bytes that would go out, not
     * read off the label.
     */
    it('is rejected if it would carry a bootloader image after all', async () => {
        await withSimulatedEcu(async () => {
            const honest = buildProbeSector('slave', probe.bytes);
            const smuggled = Uint8Array.from(honest.bytes);
            smuggled.set(patchToCsl(practiceSa0('slave'), 'slave').sa0, BOOTLOADER_IMAGE_OFFSET);

            const plan = planBlReplace({ ...honest, bytes: smuggled });
            expect(plan.purpose).toBe('probe');
            expect(validateBlReplace(plan).map((v) => v.message).join('\n'))
                .toMatch(/labelled a probe but its staged sector carries a bootloader image/);
            expect(() => assertBlReplaceable(plan)).toThrow();
        });
    });

    it('is rejected the other way too: a replacement with nothing to install', async () => {
        // This one would program 16 KiB of erased flash over SA0 while its screen said a bootloader
        // was being installed.
        await withSimulatedEcu(async () => {
            const real = buildStagedSector('slave', replace.bytes,
                patchToCsl(practiceSa0('slave'), 'slave').sa0);
            const hollow = Uint8Array.from(real.bytes);
            hollow.fill(0xff, BOOTLOADER_IMAGE_OFFSET, BOOTLOADER_IMAGE_OFFSET + SA0_LENGTH);

            const plan = planBlReplace({ ...real, bytes: hollow });
            expect(validateBlReplace(plan).map((v) => v.message).join('\n'))
                .toMatch(/carries no bootloader image/);
        });
    });

    it('refuses to be built from a replacement sector', async () => {
        await withSimulatedEcu(async () => {
            const real = buildStagedSector('slave', replace.bytes,
                patchToCsl(practiceSa0('slave'), 'slave').sa0);
            expect(() => planProbe(real)).toThrow(/bootloader replacement/);
        });
    });
});

describe('a probe run, against a simulated DME', () => {
    it('clears its own magic and leaves SA0 exactly as it was', async () => {
        const { outcome, image, before } = await runProbe('slave');

        expect(outcome.purpose).toBe('probe');
        expect(outcome.magicCleared).toBe(true);
        expect(outcome.magicAfter).toBe(MAGIC_CLEARED);
        // The same comparison a replacement makes, meaning the opposite thing: SA0 is what it was.
        expect(outcome.matchesIntended).toBe(true);
        expect(outcome.differingOffsets).toEqual([]);

        const sa0AfterInImage = image.subarray(0x80000, 0x80000 + SA0_LENGTH);
        expect(Array.from(sa0AfterInImage)).toEqual(Array.from(before));
    });

    it('does it on the master too', async () => {
        const { outcome } = await runProbe('master');
        expect(outcome.magicCleared).toBe(true);
        expect(outcome.matchesIntended).toBe(true);
    });

    it('does not take an answer over DS2 as evidence of anything', async () => {
        // It used to: "a DME that answers has already cleared its magic". That stopped being true
        // when the loaders learned to hand over to the bootloader instead of looping, and it never
        // was true of the slave. The log says what the answer is worth, and the magic is read.
        const { events } = await runProbe('slave');
        expect(events.join('\n')).toMatch(/DS2 ANSWERS.*says nothing about the magic/);
        expect(events.join('\n')).toMatch(/MAGIC cleared by the loader/);
    });

    it('verifies the staged sector before the magic completes', async () => {
        const { events } = await runProbe('slave');
        const joined = events.join('\n');
        expect(joined.indexOf('STAGED sector verified')).toBeGreaterThanOrEqual(0);
        expect(joined.indexOf('STAGED sector verified')).toBeLessThan(joined.indexOf('ARMED'));
    });

    /**
     * The simulated ECU must model the probe loader, not "a loader".
     *
     * Copying the bootloader-image region over SA0 unconditionally - which is what the practice
     * ECU used to do - would let a probe program 16 KiB of erased flash over SA0 and report it as
     * a bootloader replacement, on the one screen built to say the bootloader is not touched.
     */
    it('leaves the practice ECU bootable, not holding an erased SA0', async () => {
        const { image } = await runProbe('slave');
        const sa0 = image.subarray(0x80000, 0x80000 + SA0_LENGTH);
        expect(sa0.every((b) => b === 0xff), 'SA0 must not have been erased by the probe').toBe(false);
    });

    it('leaves the loader in the calibration sector, for the program stage to overwrite', async () => {
        const { image } = await runProbe('slave');
        const sector = 0x80000 + 0x8000;
        expect(image[sector]).toBe(probe.bytes[0]);
        // Disarmed: the four bytes the loader programmed over its own magic.
        expect(Array.from(image.subarray(sector + MAGIC_OFFSET, sector + MAGIC_OFFSET + 4)))
            .toEqual([0, 0, 0, 0]);
        expect(STAGED_MAGIC).not.toBe(MAGIC_CLEARED);
    });
});

describe('after the ignition comes back, the host keeps off the line', () => {
    it.each(['slave', 'master'] as const)('%s: nothing is sent until the loader has had its time', async (processor) => {
        const { timeline } = await runProbe(processor);
        const cycled = timeline.findIndex((m) => m.kind === 'power-cycle');
        expect(cycled).toBeGreaterThan(0);

        let waited = 0;
        let i = cycled + 1;
        for (; i < timeline.length && timeline[i]!.kind === 'wait'; i++) waited += (timeline[i] as { ms: number }).ms;
        // The first telegram after the power cycle comes after the whole quiet period...
        expect(timeline[i]?.kind).toBe('tx');
        expect(waited).toBeGreaterThanOrEqual(LOADER_QUIET_MS);
        // ...and that period is long against what the loaders need: about fifteen seconds for
        // the probe and five for a replacement, at the reset clock.
        expect(LOADER_QUIET_MS).toBeGreaterThanOrEqual(45_000);
    });

    it('counts the wait down for whoever is watching, to zero', async () => {
        const { countdown } = await runProbe('slave');
        expect(countdown[0]).toBe(LOADER_QUIET_MS);
        expect(countdown.at(-1)).toBe(0);
        expect(countdown.length).toBe(LOADER_QUIET_MS / 1000 + 1);
    });
});

describe('the rehearsal: did anything reset the processor while it sat in the loader', () => {
    it.each(['slave', 'master'] as const)('%s: a full set of marks is a complete rehearsal', async (processor) => {
        const { outcome, image } = await runProbe(processor);
        expect(outcome.rehearsalPasses).toBe(PROBE_PASSES);
        expect(outcome.rehearsalComplete).toBe(true);
        const marks = (processor === 'master' ? 0 : 0x80000) + 0x8000 + PROBE_PROGRESS_OFFSET;
        expect(Array.from(image.subarray(marks, marks + 2 * PROBE_PASSES))).toEqual(new Array(2 * PROBE_PASSES).fill(0));
    });

    it.each([0, 1, 9, 15])('a processor reset after %i passes is reported as exactly that', async (afterPasses) => {
        const { outcome, events } = await runProbe('slave', { kind: 'reset-in-loader', afterPasses });
        // Disarmed and untouched - by every older measure this probe passed.
        expect(outcome.magicCleared).toBe(true);
        expect(outcome.matchesIntended).toBe(true);
        // And it must not count as one.
        expect(outcome.rehearsalPasses).toBe(afterPasses);
        expect(outcome.rehearsalComplete).toBe(false);
        expect(events.join('\n')).toMatch(/was reset while it was in the loader/);
    });

    it('keeps its marks clear of the magic, the image and the image CRC', () => {
        expect(PROBE_PROGRESS_OFFSET + 2 * PROBE_PASSES).toBeLessThanOrEqual(MAGIC_OFFSET);
        expect(PROBE_PROGRESS_OFFSET).toBeGreaterThanOrEqual(BOOTLOADER_IMAGE_OFFSET + SA0_LENGTH + 4);
    });
});

describe('a loader that could not clear its magic', () => {
    it.each(['slave', 'master'] as const)('%s: is found by reading, and disarmed by an ordinary erase', async (processor) => {
        const { outcome, events, image, before } = await runProbe(processor, { kind: 'cannot-write' });
        const base = processor === 'master' ? 0 : 0x80000;

        // The ECU answered, and SA0 is intact. Neither says the ECU is safe to leave.
        expect(outcome.matchesIntended).toBe(true);
        expect(outcome.magicCleared).toBe(false);
        expect(outcome.magicAfter).toBe(STAGED_MAGIC);
        expect(outcome.rehearsalPasses).toBeUndefined();

        // The host took the magic out the only way OBD can: erasing the sector it is in.
        expect(outcome.disarmedByHost).toBe(true);
        const sector = image.subarray(base + 0x8000, base + 0x10000);
        expect(sector.every((b) => b === 0xff)).toBe(true);
        expect(Array.from(image.subarray(base, base + SA0_LENGTH))).toEqual(Array.from(before));
        expect(events.join('\n')).toMatch(/ARMED and answering/);
        expect(events.join('\n')).toMatch(/DISARMED over DS2/);
    });

    it('leaves the other processor as it was', async () => {
        const reference = practiceEcuImage();
        const { image } = await runProbe('slave', { kind: 'cannot-write' });
        expect(Array.from(image.subarray(0x8000, 0x10000))).toEqual(Array.from(reference.subarray(0x8000, 0x10000)));
        expect(Array.from(image.subarray(0x10000, 0x80000))).toEqual(Array.from(reference.subarray(0x10000, 0x80000)));
    });

    it('is not reported as disarmed on the strength of an acknowledged erase', async () => {
        // An erase the DME acknowledges and does not perform. The acknowledgement is not the
        // evidence; the four bytes are, and they still hold the magic.
        const image = practiceEcuImage();
        const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
        dme.loaderFault = { kind: 'cannot-write' };
        const session = new Ds2Session(transport, { delay: async () => {} });
        const erase = session.eraseWindow.bind(session);
        let cycled = false;
        session.eraseWindow = async (address) => { if (!cycled) await erase(address); };
        await withSimulatedEcu(async () => {
            const plan = planProbe(buildProbeSector('slave', probe.bytes));
            await expect(runBlReplace(session, plan, practiceSa0('slave'), {
                onPowerCycle: async () => { cycled = true; dme.powerCycle(); },
            })).rejects.toThrow(/Treat the ECU as ARMED/);
        });
        const magicAt = 0x80000 + 0x8000 + MAGIC_OFFSET;
        expect(Array.from(image.subarray(magicAt, magicAt + 4))).toEqual([0x5a, 0xa5, 0x56, 0xc9]);
    });

    it('and an erase that fails outright ends in "armed", not in the erase\'s own error', async () => {
        // The erase telegram gets no usable answer. What the operator is told must lead with the
        // state of the ECU, whatever the step that failed calls itself.
        const image = practiceEcuImage();
        const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
        dme.loaderFault = { kind: 'cannot-write' };
        const session = new Ds2Session(transport, { delay: async () => {} });
        const erase = session.eraseWindow.bind(session);
        let cycled = false;
        session.eraseWindow = async (address) => {
            if (cycled) throw new Error('erase at 0xa00000: no response');
            await erase(address);
        };
        const events: string[] = [];
        await withSimulatedEcu(async () => {
            const plan = planProbe(buildProbeSector('slave', probe.bytes));
            const run = runBlReplace(session, plan, practiceSa0('slave'), {
                onEvent: (line) => events.push(line),
                onPowerCycle: async () => { cycled = true; dme.powerCycle(); },
            });
            await expect(run).rejects.toBeInstanceOf(LoaderStillArmedError);
            await expect(run).rejects.toThrow(/Treat the ECU as ARMED.*Leave the ignition ON/s);
            await expect(run).rejects.toThrow(/no response/);
        });
        expect(events.join('\n')).toMatch(/NOT DISARMED/);
        expect(events.join('\n')).not.toMatch(/DISARMED over DS2/);
        const magicAt = 0x80000 + 0x8000 + MAGIC_OFFSET;
        expect(Array.from(image.subarray(magicAt, magicAt + 4))).toEqual([0x5a, 0xa5, 0x56, 0xc9]);
    });

    it('and a power-up after that reaches no loader', async () => {
        const { dme } = await runProbe('slave', { kind: 'cannot-write' });
        dme.loaderFault = null;
        expect(dme.powerCycle()).toEqual([]);
    });
});

describe('a DME that cannot be read after the power cycle', () => {
    /**
     * The one failure whose instruction is "do nothing".
     *
     * Every other failed run ends in "reconnect and look", and to somebody standing at a car
     * "reconnect" is a short step from "switch it off and on again". A processor that does not
     * answer may be one that is still writing its bootloader. So this gets its own error, which
     * the app turns into its own screen, and the test is that it is this error and not the
     * transport's timeout that comes out.
     */
    it('is reported as an unknown outcome that says to leave the ignition alone', async () => {
        const run = runProbe('master', { kind: 'still-running' });
        await expect(run).rejects.toBeInstanceOf(LoaderOutcomeUnknownError);
        await expect(run).rejects.toThrow(/Leave the ignition ON/);
    });

    it('waits a second quiet period before the one further try, and sends nothing in either', async () => {
        const image = practiceEcuImage();
        const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
        dme.loaderFault = { kind: 'still-running' };
        const timeline: Moment[] = [];
        const session = new Ds2Session(transport, {
            delay: async (ms) => { timeline.push({ kind: 'wait', ms }); },
            onTraffic: (direction) => { if (direction === 'tx') timeline.push({ kind: 'tx' }); },
        });
        await withSimulatedEcu(async () => {
            const plan = planProbe(buildProbeSector('master', probe.bytes));
            await expect(runBlReplace(session, plan, practiceSa0('master'), {
                onPowerCycle: async () => { timeline.push({ kind: 'power-cycle' }); dme.powerCycle(); },
            })).rejects.toBeInstanceOf(LoaderOutcomeUnknownError);
        });
        const after = timeline.slice(timeline.findIndex((m) => m.kind === 'power-cycle') + 1);
        // Whole seconds of silence, in two blocks of the full period, each before any telegram.
        const quiet = (from: number): { waited: number; next: number } => {
            let waited = 0; let i = from;
            for (; i < after.length && after[i]!.kind === 'wait' && (after[i] as { ms: number }).ms === 1000; i++) waited += 1000;
            return { waited, next: i };
        };
        const first = quiet(0);
        expect(first.waited).toBe(LOADER_QUIET_MS);
        expect(after[first.next]?.kind).toBe('tx');
        const secondStart = after.findIndex((m, i) => i > first.next && m.kind === 'wait' && (m as { ms: number }).ms === 1000);
        expect(quiet(secondStart).waited).toBe(LOADER_QUIET_MS);
    });

    it('a slave that does not answer while the master does is the same unknown', async () => {
        // DS2 is the master's. Its answers say nothing about a slave that is still in a loader.
        const image = practiceEcuImage();
        const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
        const session = new Ds2Session(transport, { delay: async () => {} });
        const original = session.readBootloader.bind(session);
        let cycled = false;
        session.readBootloader = async (processor) => {
            if (cycled && processor === 'slave') throw new Error('no response from the slave');
            return original(processor);
        };
        await withSimulatedEcu(async () => {
            const plan = planProbe(buildProbeSector('slave', probe.bytes));
            await expect(runBlReplace(session, plan, practiceSa0('slave'), {
                onPowerCycle: async () => { cycled = true; dme.powerCycle(); },
            })).rejects.toBeInstanceOf(LoaderOutcomeUnknownError);
        });
    });
});

describe('the programming counter across the four loader stages', () => {
    /**
     * A DME has 64 counter words per processor and the firmware stops accepting an erase when they
     * run out. If that happened between stages the car would be left with a blank calibration
     * that nothing over OBD could write again. Each stage checks the counter for itself; what is
     * tested here is the chain - that the least the FIRST stage accepts is enough for every stage
     * after it, with two probes in the sequence and with a host disarm in it.
     *
     * The practice ECU's counter follows the resident code: a mode change takes a word, an erase
     * in the mode the DME is already in does not (`emulator/residentWorkflow.test.ts` measures
     * both on the real firmware, the second across a power-up).
     */
    const LEAST_ACCEPTED = 10;

    const withCounter = (remaining: number) => {
        const image = practiceEcuImage();
        for (const base of [0, 0x80000]) {
            image.fill(0xff, base + 0x4800, base + 0x4880);
            image.fill(0x00, base + 0x4800, base + 0x4800 + 2 * (64 - remaining));
        }
        return image;
    };
    const counters = (image: Uint8Array) => [0, 0x80000].map((base) =>
        inspectProgrammingCounter(image.slice(base + 0x4800, base + 0x4880)));

    const stages = async (image: Uint8Array, firstFault: PracticeDme['loaderFault'] = null) => {
        const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
        const session = new Ds2Session(transport, { delay: async () => {} });
        const cycle = { onPowerCycle: async () => { dme.powerCycle(); } };
        const trail: number[][] = [];
        await withSimulatedEcu(async () => {
            for (const processor of ['slave', 'master'] as const) {
                dme.loaderFault = processor === 'slave' ? firstFault : null;
                const outcome = await runBlReplace(session,
                    planProbe(buildProbeSector(processor, probe.bytes)), practiceSa0(processor), cycle);
                trail.push(counters(image).map((c) => c.remaining));
                if (firstFault && processor === 'slave') {
                    // The host took the magic out. The stage is run again, as the operator would.
                    expect(outcome.disarmedByHost).toBe(true);
                    dme.loaderFault = null;
                    const again = await runBlReplace(session,
                        planProbe(buildProbeSector(processor, probe.bytes)), practiceSa0(processor), cycle);
                    expect(again.rehearsalComplete).toBe(true);
                    trail.push(counters(image).map((c) => c.remaining));
                } else {
                    expect(outcome.rehearsalComplete).toBe(true);
                }
            }
            for (const processor of ['slave', 'master'] as const) {
                const intended = patchToCsl(practiceSa0(processor), processor).sa0;
                const outcome = await runBlReplace(session,
                    planBlReplace(buildStagedSector(processor, replace.bytes, intended)), intended, cycle);
                expect(outcome.matchesIntended).toBe(true);
                trail.push(counters(image).map((c) => c.remaining));
            }
        });
        return trail;
    };

    it('the least the first stage accepts carries all four stages, and leaves the program stage its share', async () => {
        const image = withCounter(LEAST_ACCEPTED);
        const trail = await stages(image);

        // The first calibration erase takes one word on each processor. The three stages after it
        // erase in the mode the DME is already in; only the master's replacement loader, which
        // records the hand-over to program mode, takes another.
        expect(trail).toEqual([[9, 9], [9, 9], [9, 9], [8, 9]]);

        // What the program stage will ask of each processor before it erases anything.
        for (const base of [0, 0x80000]) {
            expect(() => requireProgrammingCounter(image.slice(base + 0x4800, base + 0x4880), 'program', base === 0))
                .not.toThrow();
        }
    });

    it('one word fewer is refused by the first stage, before anything is erased', async () => {
        const image = withCounter(LEAST_ACCEPTED - 1);
        const reference = image.slice();
        await expect(stages(image)).rejects.toThrow(/insufficient programming counter capacity; nothing erased/);
        expect(Array.from(image)).toEqual(Array.from(reference));
    });

    it('a host disarm and the repeat of that stage cost no further word', async () => {
        const image = withCounter(LEAST_ACCEPTED);
        const trail = await stages(image, { kind: 'cannot-write' });
        expect(trail).toEqual([[9, 9], [9, 9], [9, 9], [9, 9], [8, 9]]);
    });

    /**
     * FAST ENTRY ends in Finish, and part-way through a conversion that is the wrong telegram.
     *
     * What the resident master does with a Finish depends on what its calibration holds
     * (`emulator/calibrationRestore.test.ts` runs the real one). With the master's own calibration
     * still there it takes a counter word and returns the DME to normal mode, which the next stage
     * pays to leave again - on a DME admitted with the least the first stage accepts, that left the
     * next stage refused. With a staged loader's leavings there it refuses, verify 15. From program
     * mode it also spends two words on the way to calibration mode. The last two failed AFTER the
     * Free Identifiers sector had been erased and put back, and the second left a counter the
     * recovery could not match: the operator was told the VIN might be gone, at the program stage,
     * on a DME whose bootloaders had just been replaced. So FAST ENTRY is declined in every
     * programming mode, before it changes a byte.
     */
    const theStages = [
        ['slave', 'probe'], ['master', 'probe'], ['slave', 'replace'], ['master', 'replace'],
    ] as const;

    const fastEntryAfter = async (stagesRun: number, remaining: number) => {
        const image = withCounter(remaining);
        const backup = { image: image.slice(), verified: true as const };
        const { transport, dme } = practiceProgrammingTransport(image, { batchMs: 0 });
        const session = new Ds2Session(transport, { delay: async () => {} });
        const cycle = { onPowerCycle: async () => { dme.powerCycle(); } };
        const lines: string[] = [];
        const stage = async ([processor, kind]: (typeof theStages)[number]) => {
            if (kind === 'probe') {
                return (await runBlReplace(session, planProbe(buildProbeSector(processor, probe.bytes)),
                    practiceSa0(processor), cycle)).rehearsalComplete;
            }
            const intended = patchToCsl(practiceSa0(processor), processor).sa0;
            return (await runBlReplace(session,
                planBlReplace(buildStagedSector(processor, replace.bytes, intended)), intended, cycle)).matchesIntended;
        };
        return withSimulatedEcu(async () => {
            for (const each of theStages.slice(0, stagesRun)) expect(await stage(each)).toBe(true);
            const before = image.slice();
            const boosted = await session.enterFastRead(backup, (line) => lines.push(line));
            const after = image.slice();
            const next = theStages[stagesRun];
            return {
                boosted, lines: lines.join('\n'), before, after, counters: counters(after),
                nextRan: next ? await stage(next) : null,
            };
        });
    };

    it.each([
        [1, 'calibration'], [2, 'calibration'], [3, 'calibration'], [4, 'program'],
    ] as const)('FAST ENTRY is declined after %i stage(s) of a conversion, before it changes anything', async (stagesRun, mode) => {
        // Plenty of counter room, so the room is not what declines it.
        const { boosted, lines, before, after, nextRan } = await fastEntryAfter(stagesRun, 40);
        expect(boosted).toBe(false);
        expect(lines).toMatch(new RegExp(`FAST ENTRY skipped: the master is in ${mode} mode`));
        expect(lines).not.toMatch(/erased|marker written/);
        expect(Array.from(after)).toEqual(Array.from(before));
        // And the conversion goes on from where it was.
        if (stagesRun < theStages.length) expect(nextRan).toBe(true);
    });

    it.each([LEAST_ACCEPTED, LEAST_ACCEPTED + 1])(
        'before a conversion it is declined at %i words, and the first stage still runs', async (remaining) => {
            const { boosted, lines, before, after, nextRan } = await fastEntryAfter(0, remaining);
            expect(boosted).toBe(false);
            expect(lines).toMatch(/FAST ENTRY skipped: the master programming counter has \d+ word\(s\) left/);
            expect(lines).not.toMatch(/erased|marker written/);
            expect(Array.from(after)).toEqual(Array.from(before));
            expect(nextRan).toBe(true);
        });

    it('and is taken where there is room for it and for the stage after it', async () => {
        const { lines, counters: left, nextRan } = await fastEntryAfter(0, LEAST_ACCEPTED + 2);
        expect(lines).toMatch(/FAST ENTRY restore verified/);
        // From normal mode the simulated DME charges nothing for it. What the real one charges
        // has not been measured, which is what the two words of margin are for.
        expect(left).toEqual([
            { used: 52, remaining: 12, mode: 'normal' }, { used: 52, remaining: 12, mode: 'normal' }]);
        expect(nextRan).toBe(true);
    });
});
