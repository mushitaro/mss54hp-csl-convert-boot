/**
 * What is read out of a DME, whoever carries the telegrams.
 *
 * Two sessions fill in how one question is asked. `ReadSession` is for everything that only reads.
 * `Ds2Session` is for the stages that erase and write, and for the reads in between those steps.
 *
 * The capture taken here is the only one that includes SA0, SA1 and SA2: the bootloader, and the
 * car-specific service block holding the VIN, the AIF log, the flash counter and the application entry
 * vector. No distributable image contains those, so this file is the only thing that could ever
 * restore them. Two passes, compared byte for byte, is the difference between a file and a backup.
 */
import type { EncodingChecksumReport } from './telegrams';
import {
    planFullSpaceRead, planWholeDmeRead, processorImageBase, compareReads,
    type RawReadPlan,
} from './fullSpaceRead';
import { READ_CHUNK_MAX } from './backupPlan';
import { FULL_IMAGE_LENGTH, type Processor } from './imageLayout';
import { verifyBootloaderCrc, identifyBootloader, masterProgramNumbers } from './bootloaderImage';
import { FREE_IDENTIFIERS, toDs2Address } from './fastEntry';

export class SessionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SessionError';
    }
}

/** One telegram's worth of memory. */
export interface MemoryPiece {
    readonly segment: number;
    readonly address: number;
    readonly count: number;
}

export interface FullBackupProgress {
    readonly processor: Processor;
    readonly pass: 1 | 2;
    readonly bytesRead: number;
    readonly totalBytes: number;
}

export interface FullBackup {
    /** 1 MiB: master at 0x00000, slave at 0x80000. */
    readonly image: Uint8Array;
    /** True when both passes agreed everywhere outside the censored window. */
    readonly verified: boolean;
    readonly differingOffsets: readonly number[];
}

export interface BootloaderReport {
    readonly processor: Processor;
    readonly flavour: ReturnType<typeof identifyBootloader>;
    readonly crc: ReturnType<typeof verifyBootloaderCrc>;
    /** Master only; the slave bootloader carries no program number. */
    readonly programNumbers?: readonly string[];
}

/**
 * What one risk-free pass over a DME learned.
 *
 * `master` and `slave` are nullable because they depend on something that can fail on its own: the
 * bootloader read uses the linear 24-bit segments, and command 0x06 dispatches those to a branch
 * gated on bit 2 of 0xFFD003 - an access bit command 0x90 grants, answering 0xA2 when it is clear
 * (see `fullSpaceRead.ts`). So a refused login really does cost the bootloader read and the backup,
 * and a record that pretended otherwise would be describing a different ECU.
 *
 * `ident` is not nullable, because command 0x00 is not gated: a DME that answers it is alive,
 * addressed correctly and talking at the right rate. That is worth having on its own when nothing
 * else is possible.
 */
export interface EcuSurvey {
    readonly ident: string;
    readonly master: BootloaderReport | null;
    readonly slave: BootloaderReport | null;
    readonly checksum: EncodingChecksumReport | null;
    /** Whether the seed/key exchange was accepted. Everything below `ident` depends on it. */
    readonly loggedIn: boolean;
    /** Why the login was refused, when it was. */
    readonly loginError?: string;
}

export abstract class DmeReads {
    /** Identification string, and proof the link works at all. */
    abstract ident(): Promise<string>;
    /** The seed/key exchange on command 0x90. */
    abstract login(): Promise<void>;
    /** The DME's own verdict on its flash. A SET bit means that area is FAULTED. */
    abstract encodingChecksum(): Promise<EncodingChecksumReport>;
    /** The pieces in order, each exactly as long as asked for. Every memory read goes through here. */
    protected abstract pieces(wanted: readonly MemoryPiece[]): AsyncIterable<Uint8Array>;

    /**
     * Everything that can be learned about a DME without changing a byte of it.
     *
     * ## What a refused login costs, exactly
     *
     * It costs the bootloader read and the backup, and there is no way around that: command 0x06
     * dispatches the linear 24-bit segments to a branch gated on bit 2 of 0xFFD003, an access bit
     * command 0x90 grants, and answers 0xA2 when it is clear (`fullSpaceRead.ts`). Those segments
     * are the only ones that reach SA0, SA1 and SA2, so without the login there is no capture that
     * includes the bootloader - which is the capture this whole job depends on.
     *
     * It does NOT cost the identification. Command 0x00 is not gated, and it answers before any of
     * this, so a DME that gets that far is alive, correctly addressed and framing at the right rate.
     * That is genuinely useful when nothing else is: it separates "the cable and the ECU are fine
     * and the access is refused" from "nothing is talking", and those need different next steps.
     *
     * So the survey returns what it actually got rather than throwing the identification away with
     * the rest. It stops at the refusal instead of firing eight thousand read telegrams that the
     * firmware will reject one at a time.
     */
    async survey(onStep?: (done: number, total: number) => void): Promise<EcuSurvey> {
        const identText = await this.ident();
        onStep?.(1, 4);

        try {
            await this.login();
        } catch (error) {
            // Reported, not thrown. The caller has an identification worth showing and a reason
            // worth showing next to it.
            return {
                ident: identText, master: null, slave: null, checksum: null,
                loggedIn: false, loginError: describe(error),
            };
        }
        onStep?.(2, 4);

        const master = (await this.readBootloader('master')).report;
        onStep?.(3, 4);
        const slave = (await this.readBootloader('slave')).report;

        // A report, not a gate: not every DME answers it, and a missing answer is not a fault.
        let checksum: EncodingChecksumReport | null = null;
        try { checksum = await this.encodingChecksum(); } catch { /* left null */ }

        onStep?.(4, 4);
        return { ident: identText, master, slave, checksum, loggedIn: true };
    }

    /**
     * Refresh the access level, without making a caller care whether it had lapsed.
     *
     * Idempotent and cheap - two telegrams - so the honest thing is to do it rather than to guess
     * whether enough time has passed. A refusal here is a real failure and is not swallowed: if the
     * DME will not grant access, the read that follows cannot work either.
     */
    async ensureAccess(): Promise<void> {
        await this.login();
    }

    /** Execute one linear-read plan. */
    async runPlan(plan: RawReadPlan, onChunk?: (bytesRead: number) => void): Promise<Uint8Array> {
        const bytes = new Uint8Array(plan.totalBytes).fill(0xff);
        let read = 0;
        for await (const got of this.pieces(plan.chunks)) {
            bytes.set(got, read);
            read += got.length;
            onChunk?.(read);
        }
        return bytes;
    }

    /**
     * Capture both processors' flash, twice, and compare.
     *
     * A single pass is not a backup: a link that drops or duplicates a chunk produces a file that
     * looks entirely plausible. Two passes that agree everywhere outside the window the firmware
     * censors is the cheapest evidence that the read path is faithful, and it costs only time.
     *
     * **This has no fast-entry option, and the absence is the design.** Fast entry reaches 125000
     * by erasing the Free Identifiers sector - the sector this capture exists to preserve, and the
     * only one no distributable image can replace. Taking the backup faster by erasing what the
     * backup is for is circular, so the option is not offered rather than offered and defaulted
     * off: a flag can be set by a caller in a hurry, a missing parameter cannot. Once a verified
     * capture exists, `enterFastRead` restores from it and every later read can be boosted.
     *
     * At 9600 this is about half an hour for the two passes. That is the correct price.
     *
     * ## It logs in first, and that is not belt-and-braces
     *
     * Found on a car: IDENT logged in and read both SA0 sectors fine, and the backup pressed a
     * minute later was refused at its very first chunk with 0xA2. The linear 24-bit segments are
     * gated on an access bit command 0x90 grants, and the DME lets that lapse while nobody is
     * asking it for anything - which is exactly the gap between finishing IDENT and a person
     * deciding to tap BACKUP.
     *
     * The reference tuner opens EVERY bulk operation with its own `login()` - the bulk read, the
     * write, the flash-counter reset and the service-block restore all do it. This port logged in
     * once during identification and never again. Same defect as the write-chunk retry and the
     * fast-entry recovery: the policy was ported and its neighbour was not.
     */
    async fullBackup(
        onProgress?: (p: FullBackupProgress) => void,
        options: { chunkSize?: number; refreshAccess?: boolean } = {},
    ): Promise<FullBackup> {
        const { chunkSize = READ_CHUNK_MAX, refreshAccess = true } = options;

        /**
         * See the note above: the access level lapses while the operator is deciding, and every
         * chunk of this read needs it.
         *
         * `refreshAccess: false` is for the one caller that has just come through `enterFastRead`.
         * Two reasons, and the second is the one that matters. The access level cannot have lapsed
         * - fast entry is minutes of authenticated exchanges that finished a moment ago. And the
         * reference tool logs in BEFORE fast entry and never again: it switches to 125000 and
         * continues the read it was already inside. Sending 0x90 at 125000, in a programming
         * session, to a DME whose service block was erased and restored seconds earlier is an
         * ordering the reference has never performed - and this port has no business inventing one
         * on a path where the sector has already been open.
         */
        if (refreshAccess) await this.login();

        const capture = async (pass: 1 | 2): Promise<Uint8Array> => {
            const image = new Uint8Array(FULL_IMAGE_LENGTH).fill(0xff);
            for (const plan of planWholeDmeRead(chunkSize)) {
                const bytes = await this.runPlan(plan, (bytesRead) => {
                    onProgress?.({ processor: plan.processor, pass, bytesRead, totalBytes: plan.totalBytes });
                });
                image.set(bytes, processorImageBase(plan.processor));
            }
            return image;
        };

        const first = await capture(1);
        const second = await capture(2);
        const comparison = compareReads(first, second);
        return { image: first, verified: comparison.identical, differingOffsets: comparison.differingOffsets };
    }

    /**
     * Read one processor's bootloader sector and report what it is.
     *
     * This is the operation that settles, for any given car, which bootloader it is running -
     * and for anyone with a genuine CSL DME, it is how the community can publish an
     * authoritative SA0 without touching a single cell.
     */
    async readBootloader(processor: Processor): Promise<{ sa0: Uint8Array; report: BootloaderReport }> {
        const plan = planFullSpaceRead(processor, 0, 0x4000);
        const sa0 = await this.runPlan(plan);
        const report: BootloaderReport = {
            processor,
            flavour: identifyBootloader(sa0, processor),
            crc: verifyBootloaderCrc(sa0, processor),
            ...(processor === 'master' ? { programNumbers: masterProgramNumbers(sa0) } : {}),
        };
        return { sa0, report };
    }

    /**
     * Read one processor's whole 8 KiB service block. Non-destructive, and the evidence that a
     * backup is a current copy of THIS ECU.
     */
    async readServiceBlock(processor: Processor): Promise<Uint8Array> {
        return this.readWindow(toDs2Address(processor, FREE_IDENTIFIERS.start), FREE_IDENTIFIERS.length);
    }

    /** Read a window back through the ordinary windowed read, for a byte-for-byte verify. */
    async readWindow(ds2Address: number, length: number): Promise<Uint8Array> {
        const wanted: MemoryPiece[] = [];
        for (let offset = 0; offset < length; offset += READ_CHUNK_MAX) {
            wanted.push({ segment: 0x00, address: ds2Address + offset, count: Math.min(READ_CHUNK_MAX, length - offset) });
        }
        const out = new Uint8Array(length).fill(0xff);
        let read = 0;
        for await (const got of this.pieces(wanted)) {
            out.set(got, read);
            read += got.length;
        }
        return out;
    }
}

export function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
