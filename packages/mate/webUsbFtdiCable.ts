import { browserUsb, type UsbDeviceLike, type UsbLike } from './browserUsb.ts';
import {
    baudDivisor,
    dataFormat,
    FTDI_PORT,
    FTDI_VENDOR_ID,
    FtdiRequest,
    FtdiReset,
    lineFault,
    modemControl,
    usesThreeMegahertzClock,
} from './ftdiChip.ts';
import { asError, Inbox, quiet } from './inbox.ts';
import { CableError, type CableObserver, type CablePort, type LineSettings } from './port.ts';

export interface WebUsbFtdiCableOptions {
    /** Defaults to `navigator.usb`. A simulator passes its own. */
    readonly usb?: UsbLike;
    /**
     * How long the chip holds a short answer before it sends it, in milliseconds. It also sends an
     * empty packet each time this passes, and the page wakes up for every one of them. 16 is the
     * chip's own default. Every `connect` sets it again; `setLatency` changes it in between.
     */
    readonly latencyMs?: number;
}

const PACKETS_PER_TRANSFER = 8;

/** A USB cable with an FTDI chip, driven without a serial driver. This is how Android reaches one. */
export class WebUsbFtdiCable implements CablePort {
    readonly kind = 'webusb-ftdi';
    readonly keepsLineOnBaudChange = true;

    private readonly inbox = new Inbox();
    private readonly options: WebUsbFtdiCableOptions;
    private line: LineSettings;
    private device: UsbDeviceLike | null = null;
    private route = { interfaceNumber: 0, input: 0, output: 0, packetSize: 64 };
    /** The running receive loop. A new object means a new loop; an old one stops when it notices. */
    private loop: { finished: Promise<void>; alive: boolean } | null = null;
    /**
     * The first status after the chip was emptied can describe the line as it was before: before
     * this app opened it, or at the speed it had a moment ago. That one status is not taken for a fault.
     */
    private statusIsOld = false;
    /** What the chip's latency timer was last set to, so that asking for the same again costs no request. */
    private latencyMs = NaN;
    /** Where the browser's word that a device left is listened for, while a device is open. */
    private bus: UsbLike | null = null;
    /**
     * The browser says that the cable left the bus. Receiving stops with that as its cause at once,
     * and does not wait for the transfer in flight to fail; the name is the one a serial port gives
     * to a cable that is gone.
     */
    private readonly left = (event: { device: UsbDeviceLike }): void => {
        if (event.device !== this.device) return;
        const gone = new Error('The cable was unplugged');
        gone.name = 'NetworkError';
        this.inbox.fail(gone);
    };

    constructor(line: LineSettings, options: WebUsbFtdiCableOptions = {}) {
        this.line = line;
        this.options = options;
    }

    async connect(): Promise<void> {
        const usb = this.options.usb ?? browserUsb();
        if (!usb) {
            throw new CableError(
                'unsupported-browser',
                'This browser has no WebUSB. On a phone, use Chrome for Android. iOS supports neither WebUSB nor Web Serial.',
            );
        }
        // Before anything opens, so that a rate the chip cannot make never leaves it half set up.
        requireDivisor(this.line.baudRate);

        const known = (await usb.getDevices()).find((d) => d.vendorId === FTDI_VENDOR_ID);
        // Closing the chooser rejects with NotFoundError. It passes through: the app says "cancelled".
        const device = known ?? (await usb.requestDevice({ filters: [{ vendorId: FTDI_VENDOR_ID }] }));

        await this.openDevice(device);
        this.listen(usb);
    }

    async reopen(): Promise<void> {
        const usb = this.options.usb ?? browserUsb();
        if (!this.device || !usb) throw new CableError('not-connected', 'The cable is not connected.');
        const old = this.device;
        await this.stopReceiving();
        await old.releaseInterface(this.route.interfaceNumber).catch(() => {});
        await old.close().catch(() => {});
        // A cable that was plugged in again is a new device to the browser. It lists only those the
        // person allowed before.
        const device = (await usb.getDevices()).find((d) => d.vendorId === FTDI_VENDOR_ID);
        if (!device) throw new CableError('not-connected', 'The browser does not offer the cable.');
        try {
            await this.openDevice(device);
        } catch (e) {
            // Still "connected" in the sense that `reopen` may be tried again.
            this.device = old;
            throw e;
        }
    }

    private async openDevice(device: UsbDeviceLike): Promise<void> {
        if (!usesThreeMegahertzClock(device.deviceVersionMajor)) {
            throw new CableError(
                'unsupported-cable',
                `Unsupported FTDI chip (version ${device.deviceVersionMajor}). Cables with an FT232R or FT232BM work.`,
            );
        }
        if (!device.opened) await device.open();
        try {
            if (!device.configuration) await device.selectConfiguration(1);
            this.route = findRoute(device);
            await device.claimInterface(this.route.interfaceNumber);
            this.device = device;
            await this.setUpChip();
        } catch (e) {
            this.device = null;
            await device.close().catch(() => {});
            throw e;
        }
        this.startReceiving();
    }

    async disconnect(): Promise<void> {
        const device = this.device;
        this.device = null;
        this.listen(null);
        await this.stopReceiving();
        this.inbox.reset();
        if (!device) return;
        // Both fail when the cable was pulled out, and then there is nothing left to release.
        await device.releaseInterface(this.route.interfaceNumber).catch(() => {});
        await device.close().catch(() => {});
    }

    async send(bytes: Uint8Array): Promise<void> {
        const device = this.connected();
        this.inbox.observer?.sendStarted?.(performance.now());
        let status;
        try {
            // Not held back for an earlier `discard`: its request to empty the chip was handed over
            // before these bytes, and waiting for the chip's word that it is done would add one
            // USB round trip to every exchange.
            ({ status } = await device.transferOut(this.route.output, bytes));
        } catch (e) {
            throw new CableError('send-failed', `Sending failed: ${asError(e).message}`, e);
        }
        if (status !== 'ok') throw new CableError('send-failed', `Sending failed: USB ${status}`);
        this.inbox.observer?.sendFinished?.(performance.now());
    }

    take(count: number, timeoutMs: number): Promise<Uint8Array> {
        return this.inbox.take(count, timeoutMs);
    }

    endWait(): void {
        this.inbox.endWait();
    }

    get queued(): number {
        return this.inbox.queued;
    }

    /**
     * Also empties the chip. The request is handed to the chip here, before anything that is sent
     * afterwards, and nothing waits for the chip to say it is done.
     */
    discard(): Uint8Array {
        const dropped = this.inbox.discard();
        if (this.device) void this.emptyChip().catch(() => {});
        return dropped;
    }

    get fault(): Error | null {
        return this.inbox.fault;
    }

    async resume(quietMs = 100): Promise<void> {
        this.connected();
        await this.stopReceiving();
        await quiet(quietMs);
        try {
            await this.emptyChip();
        } finally {
            this.startReceiving();
        }
    }

    /**
     * One request to the chip, while it stays open and goes on receiving: the loop is not stopped
     * and started for it, which would cost up to one latency period at every change of speed.
     */
    async changeBaudRate(baudRate: number): Promise<void> {
        this.connected();
        const divisor = requireDivisor(baudRate);
        try {
            await this.control(FtdiRequest.BAUD_RATE, divisor.value, divisor.index);
            this.line = { ...this.line, baudRate };
            await this.emptyChip();
        } finally {
            // Also when the chip refused: the app still has the old rate to talk at.
            if (this.loop?.alive && this.inbox.fault === null) {
                // What came at the old speed is not for anybody.
                this.inbox.discard();
                this.statusIsOld = true;
            } else {
                await this.stopReceiving();
                this.startReceiving();
            }
        }
    }

    async setLatency(ms: number): Promise<void> {
        if (ms === this.latencyMs) return;
        await this.control(FtdiRequest.LATENCY_TIMER, ms);
        this.latencyMs = ms;
    }

    observe(observer: CableObserver | null): void {
        this.inbox.observer = observer;
    }

    private listen(usb: UsbLike | null): void {
        if (this.bus === usb) return;
        this.bus?.removeEventListener?.('disconnect', this.left);
        this.bus = usb;
        usb?.addEventListener?.('disconnect', this.left);
    }

    private connected(): UsbDeviceLike {
        if (!this.device) throw new CableError('not-connected', 'The cable is not connected.');
        return this.device;
    }

    private async setUpChip(): Promise<void> {
        const divisor = requireDivisor(this.line.baudRate);
        // The reset also resets DTR and RTS, so they are set after it.
        await this.control(FtdiRequest.RESET, FtdiReset.CHIP);
        await this.control(FtdiRequest.BAUD_RATE, divisor.value, divisor.index);
        await this.control(FtdiRequest.DATA_FORMAT, dataFormat(this.line));
        await this.control(FtdiRequest.FLOW_CONTROL, 0);
        this.latencyMs = NaN;
        await this.control(FtdiRequest.LATENCY_TIMER, this.options.latencyMs ?? 16);
        this.latencyMs = this.options.latencyMs ?? 16;
        await this.control(FtdiRequest.MODEM_CONTROL, modemControl(this.line));
        await this.emptyChip();
    }

    private emptyChip(): Promise<void> {
        return this.control(FtdiRequest.RESET, FtdiReset.RECEIVED);
    }

    private async control(request: number, value: number, index: number = FTDI_PORT): Promise<void> {
        const { status } = await this.connected().controlTransferOut({
            requestType: 'vendor',
            recipient: 'device',
            request,
            value,
            index,
        });
        if (status !== 'ok') {
            throw new CableError('unsupported-cable', `The cable refused request ${request}: USB ${status}`);
        }
    }

    private startReceiving(): void {
        const device = this.device;
        // Disconnected while the caller waited for the chip.
        if (!device) return;
        this.inbox.reset();
        this.statusIsOld = true;
        const loop = { finished: Promise.resolve(), alive: true };
        this.loop = loop;
        loop.finished = this.receive(device, () => this.loop === loop)
            .catch((e: unknown) => {
                if (this.loop === loop) this.inbox.fail(asError(e));
            })
            .finally(() => (loop.alive = false));
    }

    /**
     * Ends the loop and waits for it. The transfer in flight needs no cancelling: the chip answers
     * at least once per latency period, even when the line is silent.
     */
    private async stopReceiving(): Promise<void> {
        const loop = this.loop;
        this.loop = null;
        this.inbox.fail(new Error('Receiving was stopped'));
        await loop?.finished;
    }

    /** One transfer at a time, so that the order of the bytes never depends on the browser. */
    private async receive(device: UsbDeviceLike, active: () => boolean): Promise<void> {
        const { input, packetSize } = this.route;
        while (active()) {
            const { data, status } = await device.transferIn(input, PACKETS_PER_TRANSFER * packetSize);
            if (!active()) return;
            if (status === 'stall') {
                await device.clearHalt('in', input);
                continue;
            }
            if (status === 'babble') throw new Error('The cable sent more than was asked for');
            if (!data) continue;

            const { bytes, fault } = unpack(data, packetSize, this.statusIsOld);
            this.statusIsOld = false;
            // What arrived before the fault is good, and it comes first.
            this.inbox.push(bytes);
            if (fault) throw fault;
        }
    }
}

/**
 * Takes the two status bytes off every packet. A transfer holds several packets, so they also sit in
 * the middle of it: removing only the first pair leaves two wrong bytes per packet, and no error.
 */
function unpack(data: DataView, packetSize: number, ignoreFault: boolean): { bytes: Uint8Array; fault: Error | null } {
    const bytes = new Uint8Array(data.byteLength);
    let length = 0;
    for (let start = 0; start + 2 <= data.byteLength; start += packetSize) {
        const fault = ignoreFault ? null : lineFault(data.getUint8(start + 1));
        if (fault) return { bytes: bytes.slice(0, length), fault };
        const end = Math.min(start + packetSize, data.byteLength);
        for (let i = start + 2; i < end; i++) bytes[length++] = data.getUint8(i);
    }
    return { bytes: bytes.slice(0, length), fault: null };
}

function requireDivisor(baudRate: number): { value: number; index: number } {
    const divisor = baudDivisor(baudRate);
    if (!divisor) {
        throw new CableError('unsupported-cable', `Unsupported baud rate ${baudRate}: the FTDI chip cannot make it exactly.`);
    }
    return divisor;
}

function findRoute(device: UsbDeviceLike) {
    for (const { interfaceNumber, alternate } of device.configuration?.interfaces ?? []) {
        const bulk = alternate.endpoints.filter((e) => e.type === 'bulk');
        const input = bulk.find((e) => e.direction === 'in');
        const output = bulk.find((e) => e.direction === 'out');
        if (input && output) {
            return {
                interfaceNumber,
                input: input.endpointNumber,
                output: output.endpointNumber,
                packetSize: input.packetSize || 64,
            };
        }
    }
    throw new CableError('unsupported-cable', 'This USB device has no pair of data endpoints.');
}
