/**
 * The cable, over WebUSB: Mate's FTDI cable behind the contract the link calls.
 *
 * ## Why WebUSB, and only WebUSB
 *
 * Chrome for Android exposes `navigator.serial`, but it lists Bluetooth ports only: a USB K+DCAN cable
 * never appears in its picker. On Windows the reverse holds and this must never be used there - the
 * cable is bound to `ftdibus.sys`, and rebinding it removes the COM port and breaks INPA / Tool32 /
 * ISTA. This app is Android only, and `platform.ts` refuses to open a cable anywhere else.
 *
 * The baud rate changes in place: one control transfer on the open handle, and DTR/RTS never move. The
 * 125000 boost is only reachable from inside a programming session, with something on the ECU already
 * erased, and that is where closing and opening a port is least affordable.
 *
 * ## What is where
 *
 * `packages/mate` is a copy of mushitaro/mate-tsunagi and drives the chip: its control requests, the
 * two status bytes on every packet, the read loop. It does not know what a DME is. What this tool asks
 * of a cable beyond that is kept here:
 *
 *  - only the rates the ECU implements, although the chip can make others;
 *  - a line fault outranks bytes that are already buffered. Past a parity or overrun error they are of
 *    unknown provenance, and the link's retry is the right place to decide what to do about that;
 *  - `drain` drops a stale tail and `recoverRead` restarts the receiver. The link picks between them by
 *    asking `hasReadError`, so nothing but a repair may clear a fault. When one method did both jobs, a
 *    single parity glitch in a 62-minute read left the cable deaf for the rest of the session.
 *
 * No DOM global is named here: the caller obtains the device and hands it in, and a fake one drives
 * this in tests.
 */
import type { UsbDeviceLike } from '../../mate/src/browserUsb.ts';
import { FTDI_VENDOR_ID } from '../../mate/src/ftdiChip.ts';
import type { LineSettings } from '../../mate/src/port.ts';
import { WebUsbFtdiCable } from '../../mate/src/webUsbFtdiCable.ts';
import type { ByteTransport } from './transport';

export { FTDI_VENDOR_ID, type UsbDeviceLike };

/**
 * 8E1 is mandatory. DS2 on the MSS54 is even-parity; an 8N1 receiver faults on every byte with even
 * popcount, and both `0x12` and `0xA0` qualify, so nothing would ever be received. DTR and RTS are low:
 * some K+DCAN cables gate the K-line transceiver with them.
 */
export const DS2_LINE: LineSettings = {
    baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1, dtr: false, rts: false,
};

/** The rates the ECU implements. All three are exact on the FTDI chip, 125000 included. */
export const FTDI_BAUD_RATES = [9600, 38400, 125000] as const;

/** Sized to the break / idle condition on the wire, not to anything about the host. */
const RECOVERY_QUIET_MS = 100;

/** A fault of the line or the cable. `name` is the Web Serial spelling: ParityError, NetworkError. */
export class FtdiLineError extends Error {
    constructor(name: string, message: string) {
        super(message);
        this.name = name;
    }
}

export class WebUsbFtdiTransport implements ByteTransport {
    /** Also what `ReadSession` reads through. Opening, closing and the speed stay with this class. */
    readonly cable: WebUsbFtdiCable;
    private isOpen = false;
    private deviceGone = false;
    private baud = DS2_LINE.baudRate;

    constructor(device: UsbDeviceLike) {
        this.cable = new WebUsbFtdiCable(DS2_LINE, {
            // The chooser has already been answered, in `usb.ts`.
            usb: { getDevices: async () => [device], requestDevice: async () => device },
        });
    }

    /** The rate the chip is currently clocked at. Reported by the UI, so it must be the truth. */
    get baudRate(): number {
        return this.baud;
    }

    /**
     * Call from the caller's `navigator.usb` `disconnect` listener.
     *
     * A pending transfer on a yanked cable can reject with anything; this is what turns that into an
     * honest "the cable was unplugged".
     */
    markDeviceGone(): void {
        this.deviceGone = true;
    }

    async open(): Promise<void> {
        await this.cable.connect();
        this.deviceGone = false;
        this.baud = DS2_LINE.baudRate;
        this.isOpen = true;
    }

    async close(): Promise<void> {
        this.isOpen = false;
        await this.cable.disconnect();
    }

    write(bytes: Uint8Array): Promise<void> {
        return this.cable.send(bytes);
    }

    /** Read exactly `count` bytes, or reject once `timeoutMs` has passed. */
    async read(count: number, timeoutMs: number): Promise<Uint8Array> {
        this.assertReceiving();
        try {
            const bytes = await this.cable.take(count, timeoutMs);
            this.assertReceiving();
            return bytes;
        } catch (error) {
            // The reason receiving ended says more than what the wait ran into.
            this.assertReceiving();
            throw error;
        }
    }

    private assertReceiving(): void {
        if (!this.isOpen) throw new Error('transport closed while waiting for data');
        const fault = this.peekReadError();
        if (fault) throw fault;
    }

    /** Whether a line fault has stopped the reader. The link's repair decision turns on this. */
    hasReadError(): boolean {
        return this.peekReadError() !== null;
    }

    /** The latched fault, left in place. */
    peekReadError(): Error | null {
        if (this.deviceGone) return new FtdiLineError('NetworkError', 'The device was disconnected');
        const fault = this.cable.fault;
        return fault && new FtdiLineError(fault.name, fault.message);
    }

    /** Drop a stale tail: the chip's FIFO and what has arrived, nothing else. The next write waits for it. */
    async drain(): Promise<void> {
        this.cable.discard();
    }

    /** Restart the receiver after a line fault. */
    async recoverRead(): Promise<void> {
        try {
            await this.cable.resume(RECOVERY_QUIET_MS);
        } catch (error) {
            // The receiver runs again even when the chip would not be emptied. What may be left in it is
            // a stale tail, which the link's retry already deals with.
            if (!this.deviceGone && this.cable.fault === null) return;
            if (!this.deviceGone) throw error;
        }
        if (this.deviceGone) {
            throw new FtdiLineError('NetworkError',
                'the USB device disconnected - unplug and replug the cable, then reconnect');
        }
    }

    async setBaudRate(rate: number): Promise<void> {
        if (!(FTDI_BAUD_RATES as readonly number[]).includes(rate)) {
            throw new Error(
                `Unsupported baud rate ${rate} for the FTDI transport (supported: ${FTDI_BAUD_RATES.join(', ')})`);
        }
        await this.cable.changeBaudRate(rate);
        this.baud = rate;
    }
}
