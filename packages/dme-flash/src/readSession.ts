/**
 * Everything this app asks a DME without changing it: identification, login, the DME's own checksums,
 * and memory.
 *
 * Three parts, each with one job. Time, order and repeats are Mate's link (`packages/mate`). The
 * telegrams, what counts as an answer, and the login are `packages/ds2-next`. What this app wants to
 * read, how patient it is, and what must never be sent, is here and in `dmeReads.ts`.
 *
 * It cannot write. The gate below lets four commands out, and the link is built without write runs.
 * Erasing, writing, changing the speed and the loader stages stay in `session.ts`, with the reads in
 * between their steps.
 */
import {
    Link, LinkError, readAhead,
    type CableObserver, type CablePort, type Gate, type LinkErrorCode, type LinkEvent, type Peer, type Talk, type Timing,
} from '../../mate/src/index.ts';
import { ask } from '../../ds2-next/src/ds2/read.ts';
import { request } from '../../ds2-next/src/ds2/requests.ts';
import { MSS54_SLOW_MS, MSS54_TIMING, mss54Peer } from '../../ds2-next/src/mss54/peer.ts';
import { DmeReads, SessionError, describe, type MemoryPiece } from './dmeReads';
import { classifyEchoMismatch, describeDs2Status, toHex } from './ds2';
import { decodeEncodingChecksum, type EncodingChecksumReport } from './telegrams';
import { Ds2LinkError, EchoMismatchError, type ByteTransport } from './transport';
import { DS2_LINE } from './webUsbFtdiTransport';
import { takeWire } from './wireInUse';

/** Commands that change nothing in the DME, so asking twice does no harm. All else is refused. */
const READS: ReadonlySet<number> = new Set([
    0x00, // identification
    0x06, // memory
    0x0a, // checksums
    0x90, // login
]);
export const readsOnly: Gate = (_peer, body) =>
    READS.has(body[0]!) ? 'read' : { refused: `command 0x${(body[0] ?? 0).toString(16)} is not a read` };

/**
 * The number this app has always sent in the login challenge. The key is made from it, so keeping it
 * keeps the login telegrams the ones a car has accepted.
 */
const LOGIN_NUMBER = 5;

const REAL: Timing = {
    ...MSS54_TIMING,
    // 500 ms is documented. An answer after that is still taken, up to the 2 s this app always waited.
    lateMs: 1500,
    // 50 ms is documented as the longest silence inside an answer. A phone can hold bytes for longer.
    betweenBytesCeilingMs: 400,
    // No source says how long a DME may stay busy.
    busy: { everyMs: 150, forMs: 2000 },
};
/** A simulated DME needs no rest. */
const SIMULATED: Timing = { ...REAL, restMs: 0, shownRest: undefined, busy: undefined };
/** The rest was recorded with memory reads. The login gets the documented one. */
const LOGIN_REST_MS = MSS54_TIMING.restMs;

/** Sent twice by the link at once, then once more after each of these silences: five times in all. */
const QUICK_TRIES = 2;
/**
 * After a disturbance the line needs silence more than it needs repeats. Four seconds in all is what
 * made reads on a car recover by themselves.
 */
const SILENCES_MS = [800, 1200, 2000] as const;
const WORTH_REPEATING: ReadonlySet<LinkErrorCode> =
    new Set<LinkErrorCode>(['no-answer', 'cut-short', 'broken-answer', 'not-returned', 'line-disturbed']);

/**
 * How long the FTDI chip holds the end of an answer: 16 ms is its default, and every exchange pays most
 * of it. Shorter wakes the phone more often, so it is set only while memory is being read.
 */
const CHIP_HOLDS_MS = { reading: 4, otherwise: 16 } as const;
/** The chip's default, and an allowance for the browser to hand the bytes on. */
const DELIVERY_MS = CHIP_HOLDS_MS.otherwise + 4;

export interface ReadSessionOptions {
    /** Injected so tests do not actually wait. */
    readonly delay?: (ms: number) => Promise<void>;
    /** What the link had to deal with: a repeat, a longer rest, a lost cable. */
    readonly onEvent?: (event: LinkEvent) => void;
}

export class ReadSession extends DmeReads {
    private readonly transport: ByteTransport;
    private readonly cable: EchoKeepingCable;
    private readonly link: Link;
    private readonly peer: Peer;
    private readonly delay: (ms: number) => Promise<void>;

    constructor(transport: ByteTransport, options: ReadSessionOptions = {}) {
        super();
        if (!transport.cable) throw new Error('this transport offers no cable to read through');
        this.transport = transport;
        this.cable = new EchoKeepingCable(transport.cable);
        this.delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        const simulated = transport.simulated === true;
        this.peer = mss54Peer({ login: false, timing: simulated ? SIMULATED : REAL });
        this.link = new Link({
            cable: this.cable,
            wire: { line: DS2_LINE, returnsOwnBytes: true, deliveryMs: simulated ? 0 : DELIVERY_MS },
            gate: readsOnly,
            readTries: QUICK_TRIES,
            onEvent: options.onEvent,
        });
    }

    /** Fails what is still waiting. The cable belongs to whoever opened it. */
    close(): void {
        this.link.close();
    }

    ident(): Promise<string> {
        return this.alone(async () => {
            const data = await this.asking('IDENT', () => ask(this.talk, request.identity()));
            return String.fromCharCode(...data).trim();
        });
    }

    login(): Promise<void> {
        return this.alone(async () => {
            const rest = { ms: this.peer.timing.restMs === 0 ? 0 : LOGIN_REST_MS };
            let step = 'login seed request';
            const talk: Talk = {
                read: (body, options) => {
                    const answer = this.talk.read(body, { ...options, rest });
                    return answer.then((got) => {
                        step = 'login key';
                        return got;
                    });
                },
            };
            const peer = mss54Peer({ login: true, loginNumber: () => LOGIN_NUMBER });
            try {
                await peer.prepare!(talk);
            } catch (error) {
                throw this.explain(step, error);
            }
        });
    }

    encodingChecksum(): Promise<EncodingChecksumReport> {
        return this.alone(async () => {
            const data = await this.asking('encoding checksum',
                () => ask(this.talk, request.checksums(), { answerMs: MSS54_SLOW_MS }));
            return decodeEncodingChecksum(data[0] ?? 0);
        });
    }

    protected async *pieces(wanted: readonly MemoryPiece[]): AsyncGenerator<Uint8Array, void, void> {
        const release = this.take();
        await this.chipHolds(CHIP_HOLDS_MS.reading);
        try {
            const bodies = wanted.map((p) => request.memory(p.segment, p.address, p.count));
            const what = (i: number): string => `read ${wanted[i]!.count} bytes at 0x${wanted[i]!.address.toString(16)}`;
            let done = 0;
            while (done < wanted.length) {
                try {
                    // The next question waits behind the one on the wire, so no time passes between them.
                    // That an answer has the length asked for is part of what makes it one (`judge`).
                    for await (const answer of readAhead(this.plainTalk, bodies.slice(done))) {
                        done++;
                        yield answer.slice(1);
                    }
                } catch (error) {
                    if (!worthRepeating(error)) throw this.explain(what(done), error);
                    const answer = await this.afterSilence(what(done), error, () => this.plainTalk.read(bodies[done]!, { tries: 1 }));
                    done++;
                    yield answer.slice(1);
                }
            }
        } finally {
            await this.chipHolds(CHIP_HOLDS_MS.otherwise);
            release();
        }
    }

    private get plainTalk(): Talk {
        return this.link.talkTo(this.peer);
    }

    /** As `plainTalk`, with the silences between repeats, except where the caller says how often to send. */
    private readonly talk: Talk = {
        read: async (body, options = {}) => {
            try {
                return await this.plainTalk.read(body, options);
            } catch (error) {
                if (options.tries !== undefined || !worthRepeating(error)) throw error;
                return this.afterSilence(null, error, () => this.plainTalk.read(body, { ...options, tries: 1 }));
            }
        },
    };

    private async afterSilence(what: string | null, first: unknown, again: () => Promise<Uint8Array>): Promise<Uint8Array> {
        let last = first;
        for (const ms of SILENCES_MS) {
            await this.delay(ms);
            try {
                return await again();
            } catch (error) {
                last = error;
                if (!worthRepeating(error)) break;
            }
        }
        throw what === null ? last : this.explain(what, last);
    }

    private async asking<T>(what: string, work: () => Promise<T>): Promise<T> {
        try {
            return await work();
        } catch (error) {
            throw this.explain(what, error);
        }
    }

    private async alone<T>(work: () => Promise<T>): Promise<T> {
        const release = this.take();
        try {
            return await work();
        } finally {
            release();
        }
    }

    private take(): () => void {
        const release = takeWire(this.transport, this);
        if (!release) {
            throw new Ds2LinkError('concurrent-exchange',
                'another DS2 exchange is already on the wire; the K-line carries one at a time');
        }
        return release;
    }

    /** A chip that refuses this reads slower. That is no reason to fail a read. */
    private async chipHolds(ms: number): Promise<void> {
        await this.cable.setLatency?.(ms).catch(() => {});
    }

    /** The link's codes in the words this app has always shown. */
    private explain(what: string, error: unknown): Error {
        if (!(error instanceof LinkError)) return new SessionError(`${what}: ${describe(error)}`);
        const silence = (part: string): Error => new Ds2LinkError('timeout',
            `${part}: no reply within 2000 ms (ignition on? correct ECU address? interface in K-line mode?)`);
        switch (error.code) {
            case 'declined':
                return new SessionError(`${what}: DME answered ${describeDs2Status(error.reply?.[0] ?? -1)}`);
            case 'no-answer':
                return silence('response header');
            case 'cut-short':
                return silence('response body');
            case 'not-returned': {
                const echo = this.cable.damagedEcho();
                if (!echo) return silence('echo');
                const analysis = classifyEchoMismatch(echo.sent, echo.got);
                return new EchoMismatchError(analysis, 'K-line echo does not match what was sent.'
                    + `\n  sent: ${toHex(echo.sent)}\n  echo: ${toHex(echo.got)}\n  ${analysis.verdict}`);
            }
            case 'lost': {
                const gone = new SessionError(
                    'the USB device disconnected - unplug and replug the cable, then reconnect');
                gone.name = 'NetworkError';
                return gone;
            }
            default:
                return new SessionError(`${what}: ${error.message}`);
        }
    }
}

const worthRepeating = (error: unknown): boolean => error instanceof LinkError && WORTH_REPEATING.has(error.code);

/**
 * The cable, and a note of what the wire gave back for the last request. When that differs, the link
 * says only that it does; the bytes tell a pulled-down line from one that is out of step.
 */
class EchoKeepingCable implements CablePort {
    readonly kind: CablePort['kind'];
    readonly keepsLineOnBaudChange: boolean;
    readonly setLatency?: (ms: number) => Promise<void>;
    private readonly inner: CablePort;
    private sent: Uint8Array = new Uint8Array(0);
    private back: number[] = [];

    constructor(inner: CablePort) {
        this.inner = inner;
        this.kind = inner.kind;
        this.keepsLineOnBaudChange = inner.keepsLineOnBaudChange;
        if (inner.setLatency) this.setLatency = (ms) => inner.setLatency!(ms);
    }

    damagedEcho(): { sent: Uint8Array; got: Uint8Array } | null {
        if (this.back.length < this.sent.length || this.sent.every((b, i) => b === this.back[i])) return null;
        return { sent: this.sent, got: Uint8Array.from(this.back) };
    }

    connect(): Promise<void> { return this.inner.connect(); }
    disconnect(): Promise<void> { return this.inner.disconnect(); }

    send(bytes: Uint8Array): Promise<void> {
        this.sent = bytes.slice();
        this.back = [];
        return this.inner.send(bytes);
    }

    async take(count: number, timeoutMs: number): Promise<Uint8Array> {
        const bytes = await this.inner.take(count, timeoutMs);
        if (this.back.length < this.sent.length) this.back.push(...bytes);
        return bytes;
    }

    get queued(): number { return this.inner.queued; }
    discard(): void { this.inner.discard(); }
    get fault(): Error | null { return this.inner.fault; }
    resume(quietMs?: number): Promise<void> { return this.inner.resume(quietMs); }
    changeBaudRate(baudRate: number): Promise<void> { return this.inner.changeBaudRate(baudRate); }
    observe(observer: CableObserver | null): void { this.inner.observe(observer); }
}
