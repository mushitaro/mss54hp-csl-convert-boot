/**
 * What an app gets when it reaches a cable: a way to send bytes, and a way to take back an exact
 * number of them.
 *
 * Nothing here knows what the bytes mean. The protocol, its retries and the decision
 * whether something may be sent to a car all belong to the app that holds the port.
 */
export interface CablePort {
    readonly kind: CableKind;

    /** Opens the cable. Call it from a click: the browser shows its chooser only then. */
    connect(): Promise<void>;
    /** Closes the cable. Safe to call when it is already closed. */
    disconnect(): Promise<void>;

    send(bytes: Uint8Array): Promise<void>;
    /**
     * Resolves with exactly `count` bytes, or rejects with a `CableError` after `timeoutMs`.
     * Bytes that arrive beyond `count` stay queued for the next call. One call at a time.
     */
    take(count: number, timeoutMs: number): Promise<Uint8Array>;

    /**
     * Ends the `take` that is waiting now, as if its time were over: it rejects with `timeout`, and
     * what has arrived stays queued. The link uses it to let go of a wait of its own when something
     * must go first. Absent on a port that cannot; such a wait is then seen to its end.
     */
    endWait?(): void;

    /** Bytes that have arrived and nobody has taken yet. */
    readonly queued: number;
    /**
     * Throws the queued bytes away. `queued` is 0 as soon as this returns. A cable that can says
     * what it threw away: the link reads it for answers that came too late to be taken, so that it
     * knows those requests are over.
     */
    discard(): Uint8Array | void;

    /** Why receiving stopped, or null while it runs. Reading it does not clear it. */
    readonly fault: Error | null;
    /** Clears `fault` and starts receiving again, after leaving the line quiet for `quietMs`. */
    resume(quietMs?: number): Promise<void>;

    /**
     * Opens the cable the person chose before, after it went away. It never shows a chooser, so it
     * needs no click; it rejects when the browser no longer offers that cable. Absent on a port that
     * cannot do this.
     */
    reopen?(): Promise<void>;

    /** Changes the baud rate. See `keepsLineOnBaudChange` before doing this mid-conversation. */
    changeBaudRate(baudRate: number): Promise<void>;
    /**
     * Whether a baud change leaves the cable open. Web Serial can only close and open again, which
     * may move DTR and RTS; the FTDI chip takes a new divisor while it stays open.
     */
    readonly keepsLineOnBaudChange: boolean;

    /**
     * Changes how long the cable holds a short answer, until the next `connect`. Absent where the
     * browser offers no such setting, which is every serial port.
     */
    setLatency?(ms: number): Promise<void>;

    /** Attaches something that wants to know when bytes moved. Null detaches it. */
    observe(observer: CableObserver | null): void;
}

/** The cables this package brings. */
export type BuiltInCableKind = 'web-serial' | 'webusb-ftdi';
/**
 * A cable an app makes for itself, over a radio for example, says its own kind. The link asks no
 * cable what kind it is: whatever has the shape of `CablePort` is carried the same way.
 */
export type CableKind = BuiltInCableKind | (string & {});

/** How the wire is set. There is no default: the app knows its protocol, this package does not. */
export interface LineSettings {
    readonly baudRate: number;
    readonly dataBits: 7 | 8;
    readonly parity: 'none' | 'even' | 'odd';
    readonly stopBits: 1 | 2;
    /** Level of the two output lines while the cable is open. Some cables switch on them. */
    readonly dtr: boolean;
    readonly rts: boolean;
}

/** Times are `performance.now()` milliseconds. Every member is optional; none may throw. */
export interface CableObserver {
    arrived?(at: number, count: number): void;
    sendStarted?(at: number): void;
    sendFinished?(at: number): void;
    /** `take` had to wait: the bytes were not here yet. */
    waitStarted?(at: number): void;
    waitFinished?(at: number): void;
}

/** The names both cables give to a receiver that stopped on a disturbed line: a break, a framing or parity error, an overrun. */
const LINE_FAULTS: ReadonlySet<string> = new Set(['BreakError', 'FramingError', 'ParityError', 'BufferOverrunError']);

/** Whether receiving stopped because of the line. Any other fault means that the cable is gone. */
export function isLineFault(fault: Error | null): boolean {
    return fault !== null && LINE_FAULTS.has(fault.name);
}

export type CableErrorCode =
    /** This browser has no way to reach the cable. */
    | 'unsupported-browser'
    /** The browser can, but this cable cannot be driven. */
    | 'unsupported-cable'
    | 'not-connected'
    | 'timeout'
    | 'receive-failed'
    | 'send-failed';

export class CableError extends Error {
    readonly code: CableErrorCode;

    constructor(code: CableErrorCode, message: string, cause?: unknown) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = 'CableError';
        this.code = code;
    }
}
