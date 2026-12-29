/**
 * The DS2 link: frames on and off a K-line, with the two things that make that line different
 * from a normal serial port.
 *
 * **It is half duplex and everything you send comes back.** A K+DCAN interface echoes each byte
 * you transmit. Code that does not consume the echo reads its own request as if it were the
 * ECU's reply, and then every subsequent exchange is off by one frame - which looks exactly like
 * a flaky cable. The reference tuner consumes and *verifies* the echo; the diagnosis PWA does
 * not, and that is the one place its transport cannot be reused as-is.
 *
 * **A response's length is in its second byte.** So a reader knows when to stop rather than
 * waiting for a timeout. That is what keeps a slow-but-healthy link from being mistaken for a
 * dead one - and on this ECU a healthy link really is slow: a sector erase can take a minute.
 *
 * One exchange - the echo, the waiting, the start of an answer, and keeping a late answer from being
 * taken for the next one - is carried by Mate's link (`packages/mate`), by what `dmePeer.ts` says about
 * this DME. What stays here is this tool's own: how often a read is asked and how long the line rests in
 * between, that a write goes out once, and the gate in front of every telegram.
 *
 * The whole stack runs against a simulated DME (`ByteTransport`) in tests and against Mate's USB cable
 * (`dmeCable.ts`) on a car, without either side knowing the difference.
 */
import {
    CableError, Link, LinkError, permitWrite, type CablePort, type OwnSteps, type Steps,
} from '../../mate/index';
import {
    DME_DS2_ADDRESS, buildDs2Frame, parseDs2Frame, toHex, type Ds2Response,
} from './ported/ds2-tool/ds2';
import { asCable, isUnplugged, type DmeCable } from './dmeCable';
import { DS2_FRAMING, dmeAt, isOwnRequest, markerFor } from './dmePeer';
import { classifyEchoMismatch, type EchoMismatchAnalysis } from './echoMismatch';
import { assertHardwareWriteUnlocked, tierForAddress, type WriteTier } from './writeLock';
import { Command, writeNibbleAllowed, eraseNibbleAllowed } from './telegrams';
import { Segment } from './ported/ds2-tool/programming';
import { resolveFlashAddress, WRITE_CHUNK_MAX } from './regionMap';

/** Bytes in, bytes out: what a simulated DME offers. `asCable` hands it to the link. */
export interface ByteTransport {
    write(bytes: Uint8Array): Promise<void>;
    /** Read exactly `count` bytes, or reject when `timeoutMs` elapses first. */
    read(count: number, timeoutMs: number): Promise<Uint8Array>;
    /**
     * Discard anything buffered, on both sides. Cheap, and deliberately NOT a repair.
     *
     * This clears a stale tail - the previous response still trickling in - and nothing else. A
     * transport whose reader has latched a line fault is not fixed by it, which is why
     * `recoverRead` exists separately and why `Ds2Link.resync` chooses between them. The reference
     * tuner keeps exactly this split (`purge` vs `recoverRead`, chosen by `resyncTransport`); this
     * port collapsed the two into one method, and the collapse is what let a single parity glitch
     * leave the cable deaf for a whole session.
     */
    drain?(): Promise<void>;
    /**
     * Whether the read path has latched a line fault that only `recoverRead` can clear.
     *
     * The link needs this to make two decisions it cannot otherwise make: whether a retry should
     * repair the reader or merely drop a stale tail, and how long to let the line settle first. A
     * transport that does not implement it is treated as never faulted, which is correct for a
     * simulator and the reason this is optional.
     */
    hasReadError?(): boolean;
    /**
     * The latched fault WITHOUT clearing it.
     *
     * Non-consuming by contract, and that is the whole point. If reading the fault cleared it,
     * `hasReadError` would answer false immediately afterwards and the link would drop a stale
     * tail where it needed to restart a dead reader - strictly worse than never looking. Only
     * `recoverRead`, `open` and `setBaudRate` may clear it.
     */
    peekReadError?(): Error | null;
    /**
     * Repair the read path: tear the reader down, let the line settle, flush, and start it again.
     *
     * Expensive and rarely needed, which is why it is not what an ordinary retry calls. A latched
     * break or overrun stops the reader, and no amount of buffer clearing brings it back.
     */
    recoverRead?(): Promise<void>;
    /** Change line speed. Only 9600 / 38400 / 125000 are implemented by this ECU. */
    setBaudRate?(rate: number): Promise<void>;
    /**
     * Set only by a transport with no ECU behind it.
     *
     * This is the key to the hardware write gate: a transport declares its own nature, and one
     * that drives a cable never sets this. No flag, argument or scope in the layers above can make
     * a real transport claim it, which is what keeps destructive telegrams off a car while
     * `HARDWARE_WRITE_ENABLED` is false - see `writeLock.ts`.
     */
    readonly simulated?: true;
}

export type Ds2ErrorKind =
    | 'timeout' | 'echo-mismatch' | 'checksum' | 'malformed' | 'refused-by-write-lock'
    | 'concurrent-exchange'
    /** The cable left the USB bus. Nothing is repeated: only a person can put it back. */
    | 'unplugged';

export class Ds2LinkError extends Error {
    constructor(readonly kind: Ds2ErrorKind, message: string) {
        super(message);
        this.name = 'Ds2LinkError';
    }
}

/**
 * An echo mismatch, carrying the diagnosis as data rather than only as prose.
 *
 * Still a `Ds2LinkError` of kind `echo-mismatch`, so every existing catch and every test that
 * matches on the kind keeps working. What it adds is `analysis`, which lets a caller offer the
 * physical checklist for an electrical fault instead of the "clear it and retry" advice that
 * cannot work when something is pulling the line down.
 */
export class EchoMismatchError extends Ds2LinkError {
    constructor(readonly analysis: EchoMismatchAnalysis, message: string) {
        super('echo-mismatch', message);
        this.name = 'EchoMismatchError';
    }
}

/**
 * Timeouts, taken from the reference implementation's measurements on a real car rather than
 * from a specification.
 *
 * The erase timeout is not a mistake: a 32 KiB sector erase genuinely takes tens of seconds, and
 * a shorter timeout would abandon a healthy ECU in the middle of one.
 */
export const TIMEOUTS = {
    /** An ordinary read or status request. */
    response: 2000,
    /** A write telegram, which the DME acknowledges only after programming the bytes. */
    write: 15000,
    /** A sector erase. */
    erase: 65000,
    /** The echo of our own request - it comes straight back, so this is generous. */
    echo: 2000,
} as const;

/** Read retries, matching the reference tuner's `CHUNK_RETRY_ATTEMPTS`. */
export const READ_RETRY_ATTEMPTS = 5;

/** Maximum attempts, with two read-backs proving an erased target before each replay. */
export const WRITE_RETRY_ATTEMPTS = 3;

/** Base backoff between attempts, escalated by attempt number. */
const RETRY_BACKOFF_MS = 300;

/**
 * Base backoff after a LATCHED LINE FAULT, escalated the same way. Longer, and deliberately.
 *
 * Re-acquiring the reader does not repair a disturbed line - only silence does. At 300 ms a
 * failing chunk got about 1.2 s of total settling across all its attempts; at 400 ms it gets 4 s,
 * which is what the reference's `Ds2MemoryReader` gives (1 s x 4) and what made automatic retries
 * start succeeding where a manual retry seconds later already did.
 */
const BREAK_SETTLE_MS = 400;

export interface Ds2LinkOptions {
    readonly address?: number;
    /** Injected so tests do not actually wait. */
    readonly delay?: (ms: number) => Promise<void>;
    /** Called with every frame in each direction, for logging a session. */
    readonly onTraffic?: (direction: 'tx' | 'rx', bytes: Uint8Array) => void;
}

/** The pause inside the cable after its reader was started again. Sized to a break on the wire. */
const RESUME_MS = 100;

const SOURCE = 'The values above, as the reference tuner measured them on a car. Chosen on a simulated DME: asking the marker again';

/** Mate's own way of repeating and clearing is not used: every try is one question to it. These are its fallbacks. */
const STEPS: Steps = {
    againAfterMs: RETRY_BACKOFF_MS, faultRestMs: BREAK_SETTLE_MS, faultRounds: 1, settleMs: 0,
    quietMs: 0, quietRounds: 0, resumeMs: RESUME_MS, source: SOURCE,
};
const asking = (clear: OwnSteps['clear']): OwnSteps => ({
    clear, settle: 'never', afterFault: 'started-again', clearAtEnd: false, markAgainAfterMs: RETRY_BACKOFF_MS, source: SOURCE,
});
/** What waits on the line is dropped first. On a clean line this does nothing. */
const WHEN_WAITING = asking('when-waiting');
/** After a failure: the chip is emptied too, which may still hold bytes nobody has seen. */
const CLEARED = asking('every-try');
/** A write goes out onto the line as it is. */
const AS_IT_IS = asking('after-a-failure');

const UNPLUGGED = 'the USB device disconnected - unplug and replug the cable, then reconnect';

/** Everything that may go out and changes nothing. What is in neither list is refused. */
const READS: ReadonlySet<number> = new Set([
    Command.Ident, Command.ReadMemory, Command.EncodingChecksum, Command.Login, Command.BaudRate,
    Command.KeepAlive, Command.EndDiagnostics,
]);
const changesTheDme = (data: Uint8Array): boolean => data[0] === Command.ProgramControl || data[0] === Command.Jump;

const defaultDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * When to stop asking a marker. A line that was silent and then says something wrong has just come back: what
 * piled up arrives first. That failure is let off, once, or a line that stood still for as long as the tries
 * last would be given up on in the moment it works again.
 */
class Patience {
    private failed = 0;
    private silent = false;
    private letOff = false;

    /** Takes in a failure. True when it was the last of so many tries. */
    over(error: unknown, tries: number): boolean {
        const silent = error instanceof Ds2LinkError && error.kind === 'timeout';
        if (this.silent && !silent && !this.letOff) this.letOff = true;
        else this.failed++;
        this.silent = silent;
        return this.failed >= tries;
    }

    heard(): void { this.failed = 0; }
}

export class Ds2Link {
    private readonly address: number;
    private readonly delay: (ms: number) => Promise<void>;
    private readonly cable: DmeCable;
    private readonly dme: ReturnType<typeof dmeAt>;
    private readonly link: Link;

    /**
     * Whether a frame is on the wire right now. One at a time, and it is enforced rather than
     * assumed.
     *
     * The K-line is half duplex and every exchange is write-echo-header-body. Two overlapping
     * exchanges do not produce two conversations, they produce one stream of interleaved bytes in
     * which each side reads the other's echo - and the symptom is an echo mismatch that looks
     * exactly like a failing cable. Mate's link would put the second one in a queue. Here it is
     * refused: a caller that overlaps has a sequencing bug, and a queue would hide it.
     *
     * Scope is deliberately one exchange, not one operation. Sequencing whole operations - not
     * interleaving a read into the middle of an erase-then-write - is the caller's job, and the
     * gate cannot do it: it would deadlock the first operation that legitimately makes several
     * exchanges. What this stops is the corruption that has no other guard.
     */
    private exchanging = false;

    /** An exchange failed and the line was not cleared since. */
    private unclear = false;
    /** Something may be on its way that Mate's books do not hold. Only the answer to a marker ends that. */
    private doubtful = false;
    /**
     * What went out without coming back as an echo, newest last. Mostly it was never sent. Where the cable or
     * the computer stood still, it did reach the DME: its echo and its answer come later, and would be taken
     * for those of the next telegram. Mate keeps such a request aside too, and puts one marker
     * in front of a write. Here the next telegram has one in front in any case, tried as
     * often as a read: a stall may last longer than that telegram's own tries, and an echo that was cleared
     * out of the cable's chip shows nothing.
     */
    private unreturned: Uint8Array[] = [];
    /** The last read that failed never went out: the marker in front of it had no answer. */
    private heldBack = false;

    constructor(link: DmeCable | ByteTransport, options: Ds2LinkOptions = {}) {
        this.address = options.address ?? DME_DS2_ADDRESS;
        this.delay = options.delay ?? defaultDelay;
        this.cable = asCable(link);
        this.dme = dmeAt(this.address);
        this.link = new Link({
            cable: watched(this.cable, options.onTraffic), baudRate: 9600, returnsOwnBytes: true, steps: STEPS, readTries: 1,
            // Asked by Mate right before every send, its own markers included.
            gate: (_, body) => {
                if (READS.has(body[0]!)) return 'read';
                try {
                    this.guardWriteLock(body);
                } catch (error) {
                    return { refused: error instanceof Error ? error.message : String(error) };
                }
                return changesTheDme(body) ? 'write' : { refused: `command 0x${(body[0] ?? 0).toString(16)} is not one this tool sends` };
            },
        });
    }

    /**
     * Wait, sending nothing, on the same clock the retries use.
     *
     * A caller that has to keep the line silent for a known time - a DME running a staged loader -
     * waits here rather than on a timer of its own, so a test that replaces the clock replaces
     * this wait with it.
     */
    pause(ms: number): Promise<void> {
        return this.delay(ms);
    }

    /**
     * Send one telegram and read its reply.
     *
     * `data` starts with the command byte. The frame, the echo and the reply are all handled
     * here; callers deal in telegram payloads and parsed responses.
     */
    async transceive(data: Uint8Array, timeoutMs: number = TIMEOUTS.response): Promise<Ds2Response> {
        data = data.slice();
        this.guardWriteLock(data);
        return this.alone(() => (changesTheDme(data) ? this.sendOnce(data, timeoutMs) : this.ask(data, timeoutMs, false)));
    }

    private async alone<T>(work: () => Promise<T>): Promise<T> {
        if (this.exchanging) {
            // Refused rather than queued. A caller that reaches here has a sequencing bug, and
            // queueing would hide it behind an intermittent one - the frames would come out in
            // whatever order the microtasks resolved, which is not an order anyone chose.
            throw new Ds2LinkError('concurrent-exchange',
                'another DS2 exchange is already on the wire; the K-line carries one at a time');
        }
        this.exchanging = true;
        try {
            return await work();
        } finally {
            this.exchanging = false;
        }
    }

    /**
     * One request that changes nothing, asked once. With `marked`, a small read of another length goes out
     * first while an earlier request may still be answered; what arrives before its answer is thrown away.
     */
    private async ask(data: Uint8Array, timeoutMs: number, marked: boolean): Promise<Ds2Response> {
        const steps = this.unclear ? CLEARED : WHEN_WAITING;
        this.unclear = false;
        try {
            return this.response(await this.link.read(marked ? this.dme.marked : this.dme.plain, data, { tries: 1, steps, answerMs: timeoutMs }));
        } catch (error) {
            this.heldBack = marked && error instanceof LinkError && error.outcome === 'not-sent';
            return this.answerIn(error, data, timeoutMs);
        }
    }

    /**
     * One telegram that changes the DME, sent once. While an earlier answer may still come, small reads go
     * out first: that answer would otherwise be read as the DME's word on this telegram. Only they are
     * repeated, and each has a read's time, not this telegram's. The telegram has not left while that goes on.
     */
    private async sendOnce(data: Uint8Array, timeoutMs: number): Promise<Ds2Response> {
        const patience = new Patience();
        for (let attempt = 1; this.doubtful || this.link.openRequests(this.dme.marked) > 0; attempt++) {
            try {
                await this.askMarker(data, TIMEOUTS.response);
            } catch (error) {
                const over = !(error instanceof Ds2LinkError) || error.kind === 'unplugged' || error.kind === 'refused-by-write-lock';
                if (over || patience.over(error, READ_RETRY_ATTEMPTS)) throw error;
                await this.delay(this.settleFor(Math.min(attempt, READ_RETRY_ATTEMPTS - 1)));
                await this.resync();
            }
        }
        try {
            const permit = permitWrite(this.dme.marked, data, timeoutMs);
            return this.response(await this.link.write(this.dme.marked, data, permit, { steps: AS_IT_IS, answerMs: timeoutMs }));
        } catch (error) {
            return this.answerIn(error, data, timeoutMs);
        }
    }

    private response(body: Uint8Array): Ds2Response {
        return parseDs2Frame(buildDs2Frame(this.address, body));
    }

    /** What the DME said after all, or the failure in this tool's words. */
    private answerIn(error: unknown, data: Uint8Array, timeoutMs: number): Ds2Response {
        if (!(error instanceof LinkError)) throw error;
        if (error.code === 'not-returned' && error.returned === 'nothing' && error.outcome !== 'not-sent') {
            this.doubtful = true;
            this.unreturned = [...this.unreturned.slice(-7), data];
        }
        // A refusal is an answer, and so is an intact one that does not fit: the caller says what is wrong.
        if (error.code === 'declined') return this.response(error.reply!);
        const received = error.received ?? new Uint8Array();
        const came = error.code === 'broken-answer' ? DS2_FRAMING.examine(received, this.address) : null;
        if (came?.kind === 'frame' && !isOwnRequest(came.frame.body)) return this.response(came.frame.body);

        if (isUnplugged(this.cable)) throw new Ds2LinkError('unplugged', UNPLUGGED);
        if (came?.kind === 'frame') throw new Ds2LinkError('malformed', 'an echo of this tool\'s own request came late, in place of an answer');
        if (came?.kind === 'broken') throw new Ds2LinkError(came.reason.includes('checksum') ? 'checksum' : 'malformed', came.reason);
        if (error.code === 'gate-closed' || error.code === 'no-permit') throw new Ds2LinkError('refused-by-write-lock', error.message);
        if (error.returned === 'other' && error.outcome !== 'not-sent') {
            // Say WHICH of the two failures this is rather than leaving it to be guessed. A desync
            // is repaired by clearing the buffer; an electrical fault is not repaired by retrying
            // at all, and its operator needs to be under the dashboard rather than tapping retry.
            // The analysis rides along on the error so a caller can act on the verdict as data.
            const frame = buildDs2Frame(this.address, data);
            const a = classifyEchoMismatch(frame, received);
            const latched = this.cable.fault;
            throw new EchoMismatchError(a,
                `K-line echo does not match what was sent.\n  sent: ${toHex(frame)}\n  echo: ${toHex(received)}`
                + `\n  ${a.verdict}`
                + `\n  [lag +${a.lag}, ${a.flips1to0} bit(s) 1->0, ${a.flips0to1} bit(s) 0->1,`
                + ` ${a.trailingZeroRun}-byte zero tail`
                + `${latched ? `, latched ${latched.name}` : ''}]`);
        }
        const [what, ms] = error.returned ? ['echo', Math.min(timeoutMs, TIMEOUTS.echo)]
            : [error.code === 'cut-short' ? 'response body' : 'response header', timeoutMs];
        // A disturbed line and a failed transfer are named. "Is the ignition on?" would send someone the wrong way.
        const cause = error.code === 'line-disturbed' || error.code === 'lost' ? this.cable.fault ?? error : null;
        throw new Ds2LinkError('timeout', `${what}: ` + (cause
            ? `no usable reply (${cause.name === 'Error' || cause === error ? '' : `${cause.name}: `}${cause.message})`
            : `no reply within ${ms} ms (ignition on? correct ECU address? interface in K-line mode?)`));
    }

    /**
     * Ready the read side for a fresh attempt, choosing the repair that fits the damage.
     *
     * A latched break or overrun has STOPPED the reader, and no amount of buffer clearing brings
     * it back; a plain stale tail only needs the buffer dropped, and tearing the reader down for
     * one would cost a settle period on every ordinary retry. The reference tuner makes exactly
     * this choice in `resyncTransport`.
     *
     * Dropping the tail is left to the exchange that follows, which reads what it drops: an answer that
     * came too late to be taken closes its request there.
     */
    private async resync(): Promise<void> {
        this.unclear = this.cable.fault === null;
        if (this.unclear) return;
        try {
            await this.cable.resume(RESUME_MS);
        } catch (error) {
            // The chip no longer takes a request: the cable went without the browser having said so yet.
            throw new Ds2LinkError('unplugged', error instanceof CableError || isUnplugged(this.cable) ? UNPLUGGED : String(error));
        }
    }

    /**
     * How long to let the line settle before the next attempt.
     *
     * Escalating, and longer after a latched fault. A flat delay is what made every automatic
     * retry burn in almost no time once the line had glitched, while a manual retry seconds later
     * worked - the retries were not giving the wire the one thing it needed, which is silence.
     */
    private settleFor(attempt: number): number {
        const base = this.cable.fault ? BREAK_SETTLE_MS : RETRY_BACKOFF_MS;
        return base * attempt;
    }

    /**
     * Send a telegram that is safe to repeat, retrying on a link fault.
     *
     * Only for reads and status requests. A write goes through `transceiveWrite`, which retries a
     * strictly narrower thing.
     *
     * `accept` is for a memory read, whose answer does not say which address it is for: it throws when an
     * intact answer is not the one asked for, which is then asked for again. Only such a read is told from
     * late answers by a marker, in front of every repeat too: a repeat can go out while the answer to the
     * try before is still coming, and that answer would meet its echo.
     */
    async transceiveIdempotent(
        data: Uint8Array,
        timeoutMs: number = TIMEOUTS.response,
        attempts = READ_RETRY_ATTEMPTS,
        accept?: (response: Ds2Response) => void,
    ): Promise<Ds2Response> {
        data = data.slice();
        if (changesTheDme(data)) {
            throw new Ds2LinkError('malformed', 'programming control must not use the read retry path');
        }
        let asked = 0;
        const patience = new Patience();
        for (let attempt = 1; ; attempt++) {
            this.heldBack = false;
            try {
                if (accept && this.doubtful) {
                    await this.alone(() => this.askMarker(data, timeoutMs)).catch((error: unknown) => {
                        this.heldBack = true;
                        throw error;
                    });
                }
                const response = await this.alone(() => this.ask(data, timeoutMs, accept !== undefined));
                if (!accept) return response;
                this.doubtful = true;
                accept(response);
                this.doubtful = false;
                return response;
            } catch (error) {
                if (error instanceof Ds2LinkError && (error.kind === 'refused-by-write-lock'
                    || error.kind === 'concurrent-exchange' || error.kind === 'unplugged')) throw error;
                // A try whose marker failed did not ask for the data. It counts against the tries only while
                // nothing gets through: a DME that says nothing is given up on after as many as ever.
                if (this.heldBack) {
                    if (patience.over(error, asked > 0 ? attempts - 1 : attempts)) throw error;
                } else {
                    patience.heard();
                    if (++asked === attempts) throw error;
                }
                // Delay FIRST, then resync. The other order clears the buffer while the DME's late
                // response is still arriving, so those bytes land in the freshly emptied buffer and
                // desync the very attempt the clear was meant to protect.
                await this.delay(this.settleFor(Math.min(attempt, attempts - 1)));
                await this.resync();
            }
        }
    }

    /** The marker as a question of its own. Its answer says that everything asked before it is over. */
    private async askMarker(next: Uint8Array, timeoutMs: number): Promise<void> {
        const marker = markerFor([next, ...this.unreturned])!;
        const response = await this.ask(marker, timeoutMs, true);
        if (response.data?.length !== marker[5]! + 1) throw new Ds2LinkError('malformed', 'the DME kept answering earlier requests');
        this.doubtful = false;
        this.unreturned = [];
    }

    /** One WRITE attempt. Only the session can reconcile an ambiguous result by reading flash. */
    async transceiveWrite(
        data: Uint8Array,
        timeoutMs: number = TIMEOUTS.write,
    ): Promise<Ds2Response> {
        if (data[0] !== Command.ProgramControl || data[1] !== Segment.Write) {
            throw new Ds2LinkError('malformed', 'write retries accept only a programming WRITE telegram');
        }
        return this.transceive(data, timeoutMs);
    }

    /** Settle before draining a late ACK, then let the caller read the affected flash twice. */
    async recoverAfterWriteFault(attempt: number): Promise<void> {
        if (isUnplugged(this.cable)) throw new Ds2LinkError('unplugged', UNPLUGGED);
        if (this.exchanging) throw new Ds2LinkError('concurrent-exchange', 'cannot resync an active exchange');
        await this.delay(this.settleFor(attempt));
        if (this.exchanging) throw new Ds2LinkError('concurrent-exchange', 'cannot resync an active exchange');
        await this.resync();
    }

    /**
     * The gate that actually protects an ECU.
     *
     * `telegrams.ts` refuses to *build* a destructive telegram; this refuses to *send* one, so a
     * byte sequence obtained some other way - a literal, a log, a test fixture, a simulation that
     * built it legitimately - still cannot reach a car.
     *
     * The decision reads `this.cable.simulated`, which only a transport with no ECU behind it
     * sets. That is deliberate and it is the whole design: practice mode needs to send these
     * telegrams, and the way it is allowed to is by there being nothing on the other end - not by
     * anyone up the stack passing a flag.
     */
    private guardWriteLock(data: Uint8Array): void {
        const command = data[0];
        if (command !== Command.ProgramControl && command !== Command.Jump) return;

        /**
         * The tier comes out of the telegram, not out of an argument.
         *
         * A ProgramControl telegram is `07 <segment> <addr hi mid lo> ...`, and those three bytes
         * are the whole reason one of these is recoverable and another is not. Reading them here
         * means this gate cannot be widened by any caller, any scope or any mislabelled plan up
         * the stack - the bytes about to go out on the cable say which tier they are.
         *
         * Command 0x34 carries no flash address: it is the staged-loader transfer, which exists
         * only to arm. It is never reversible.
         *
         * Neither is anything too short to carry an address. Reading a missing byte as zero would
         * have made a truncated `07 ..` telegram look like DS2 0x000000 - the master Free
         * Identifiers sector, the most permissive answer there is. A gate that resolves missing
         * data in the direction of "allowed" is the wrong gate, whatever it is guarding.
         */
        const address = (data[2]! << 16) | (data[3]! << 8) | data[4]!;
        const segment = data[1];
        const service = (address >= 0 && address < 0x2000)
            || (address >= 0x800000 && address < 0x802000);
        let valid = command === Command.Jump && data.length === 1;
        if (command === Command.ProgramControl && data.length >= 6) {
            const controlShape = data.length === 6 && data[5] === 0;
            if (segment === Segment.Write) {
                const length = data.length - 6;
                const resolved = resolveFlashAddress(Segment.Write, address, length);
                valid = data[5] === length && length > 0 && length <= WRITE_CHUNK_MAX && length % 2 === 0
                    && address % 2 === 0 && (service || writeNibbleAllowed(address))
                    && resolved.accepted && resolved.maxLength >= length;
            } else if (segment === Segment.Erase) {
                valid = controlShape && (service || eraseNibbleAllowed(address))
                    && resolveFlashAddress(Segment.Erase, address).accepted;
            } else if (segment === Segment.Recycling) {
                valid = controlShape && resolveFlashAddress(Segment.Recycling, address).accepted;
            } else if (segment === Segment.Finish) {
                valid = controlShape && resolveFlashAddress(Segment.Finish, address).accepted;
            }
        }
        const tier: WriteTier = command === Command.Jump || !valid
            ? 'irreversible' : tierForAddress(address);

        try {
            assertHardwareWriteUnlocked(
                `command 0x${(command ?? 0).toString(16)} (${tier})`,
                this.cable.simulated === true, tier);
        } catch (error) {
            throw new Ds2LinkError('refused-by-write-lock',
                error instanceof Error ? error.message : String(error));
        }
        if (!valid) throw new Ds2LinkError('malformed', 'invalid or out-of-window programming telegram');
    }
}

/**
 * The cable as Mate's link sees it. The echo of our own request comes straight back, so it has its own time,
 * and not the minute an erase has: without this a request that never reached the line is noticed that late.
 */
function watched(cable: DmeCable, onTraffic: Ds2LinkOptions['onTraffic']): CablePort {
    let echo = false;
    let head: Uint8Array | null = null;
    return new Proxy<CablePort>(cable, {
        get(target, name) {
            if (name === 'send') return async (bytes: Uint8Array): Promise<void> => {
                echo = true;
                head = null;
                onTraffic?.('tx', bytes.slice());
                await target.send(bytes);
            };
            if (name === 'take') return async (count: number, timeoutMs: number): Promise<Uint8Array> => {
                const isEcho = echo;
                echo = false;
                const start = head;
                head = null;
                const bytes = await target.take(count, isEcho ? Math.min(timeoutMs, TIMEOUTS.echo) : timeoutMs);
                if (!isEcho && start) onTraffic?.('rx', Uint8Array.of(...start, ...bytes));
                else if (!isEcho) head = bytes.slice();
                return bytes;
            };
            const value: unknown = Reflect.get(target, name, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}
