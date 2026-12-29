/**
 * The cable, in the one shape the link above it takes: Mate's `CablePort`.
 *
 * The real one is Mate's WebUSB cable (`packages/mate`, a copy of mushitaro/mate-tsunagi) set up for this
 * DME. The simulators keep the smaller `ByteTransport` shape and are handed over by `asCable`.
 *
 * WebUSB is the only route on Android: Chrome's `navigator.serial` lists Bluetooth ports there, never a
 * USB K+DCAN cable. It is also the safer place for the change to 125000, which happens inside a
 * programming session: the chip takes the new rate while it stays open, and DTR and RTS never move.
 */
import {
    CableError, WebUsbFtdiCable, type CableObserver, type CablePort, type LineSettings, type UsbLike,
} from '../../mate/index';
import type { ByteTransport } from './transport';

export interface DmeCable extends CablePort {
    /** See `ByteTransport.simulated`. No cable that reaches a DME says this. */
    readonly simulated?: true;
}

/**
 * 8E1 is mandatory. DS2 is even parity, and an 8N1 receiver faults on every byte with an even number of
 * set bits: the DME's own address 0x12 and its ACK 0xA0 are two of them. DTR and RTS stay low because some
 * K+DCAN cables switch the K-line transceiver with them.
 */
const DS2_LINE: LineSettings = { baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1, dtr: false, rts: false };

/**
 * How long the FTDI chip holds a short answer, ms. 16 is its default, and deliberately not lower: a sweep on
 * a car found nothing in lowering it for bulk reads, and the page wakes up each time it passes.
 */
const LATENCY_MS = 16;

/** The K+DCAN cable on a phone. `connect` takes one this page was granted before, or shows the chooser. */
export class UsbDmeCable extends WebUsbFtdiCable implements DmeCable {
    constructor(usb?: UsbLike) {
        super(DS2_LINE, { latencyMs: LATENCY_MS, ...(usb ? { usb } : {}) });
    }
}

/**
 * Whether the browser has said that the cable left the bus. Any other fault may pass: the line can be
 * disturbed, and a transfer can fail and the next one work.
 */
export function isUnplugged(cable: CablePort): boolean {
    return cable.fault?.name === 'NetworkError' && cable.fault.message === 'The cable was unplugged';
}

/** A cable as it is, or a byte transport in the shape of one. */
export function asCable(link: DmeCable | ByteTransport): DmeCable {
    return 'take' in link ? link : new TransportCable(link);
}

class TransportCable implements DmeCable {
    readonly kind = 'transport';
    private clearing: Promise<void> | undefined;
    /** A transport cannot say how much is waiting. After a wait that ended short there may be something. */
    private leftOver = false;

    constructor(private readonly transport: ByteTransport) {}

    get simulated(): true | undefined {
        return this.transport.simulated;
    }

    get queued(): number {
        return this.leftOver ? 1 : 0;
    }

    get fault(): Error | null {
        if (!this.transport.hasReadError?.()) return null;
        return this.transport.peekReadError?.() ?? new Error('the read path stopped');
    }

    get keepsLineOnBaudChange(): boolean {
        return this.transport.setBaudRate !== undefined;
    }

    async connect(): Promise<void> { /* open already */ }
    async disconnect(): Promise<void> { /* whoever made it ends it */ }

    async send(bytes: Uint8Array): Promise<void> {
        await this.clearing;
        try {
            await this.transport.write(bytes);
        } catch (error) {
            throw new CableError('send-failed', error instanceof Error ? error.message : String(error), error);
        }
    }

    async take(count: number, timeoutMs: number): Promise<Uint8Array> {
        let cause: unknown;
        try {
            const bytes = await this.transport.read(count, timeoutMs);
            if (bytes.length === count) return bytes;
            cause = new Error(`got ${bytes.length} of ${count} bytes before the link went quiet`);
        } catch (error) {
            cause = error;
        }
        this.leftOver = true;
        throw new CableError(this.fault ? 'receive-failed' : 'timeout', cause instanceof Error ? cause.message : String(cause), cause);
    }

    discard(): void {
        this.leftOver = false;
        this.clearing = this.transport.drain?.();
    }

    async resume(): Promise<void> {
        this.leftOver = false;
        await this.transport.recoverRead?.();
    }

    async changeBaudRate(baudRate: number): Promise<void> {
        await this.transport.setBaudRate?.(baudRate);
    }

    observe(_observer: CableObserver | null): void { /* nothing here is timed */ }
}
