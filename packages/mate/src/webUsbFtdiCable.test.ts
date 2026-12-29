import { expect, it } from 'vitest';
import type { UsbDeviceLike, UsbLike, UsbStatus } from './browserUsb.ts';
import { baudDivisor } from './ftdiChip.ts';
import type { LineSettings } from './port.ts';
import { WebUsbFtdiCable } from './webUsbFtdiCable.ts';

const LINE: LineSettings = { baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1, dtr: false, rts: false };
/** Far smaller than the real 64, so that a short answer already spans several packets. */
const PACKET = 8;

class FakeChip implements UsbDeviceLike {
    readonly vendorId = 0x0403;
    deviceVersionMajor = 6;
    opened = false;
    configuration: UsbDeviceLike['configuration'] = null;
    readonly requests: [request: number, value: number, index: number][] = [];
    readonly sent: number[] = [];
    status = 0;
    unplugged = false;
    emptyingMs = 0;
    /** A request number the chip answers with a stall. */
    refuses = -1;
    /** Bytes the line returns for what was sent, as a K-line does. */
    returnsSent = false;
    private waiting: number[] = [];

    async open() { this.opened = true; }
    async close() { this.opened = false; }
    async claimInterface() {}
    async releaseInterface() {}
    async clearHalt() {}
    async selectConfiguration() {
        const end = (endpointNumber: number, direction: 'in' | 'out') =>
            ({ endpointNumber, direction, type: 'bulk', packetSize: PACKET }) as const;
        this.configuration = { interfaces: [{ interfaceNumber: 0, alternate: { endpoints: [end(1, 'in'), end(2, 'out')] } }] };
    }
    async controlTransferOut(s: { request: number; value: number; index: number }) {
        this.requests.push([s.request, s.value, s.index]);
        if (s.request === this.refuses) return { status: 'stall' as UsbStatus };
        if (s.request === 0 && s.value === 2) {
            await new Promise((r) => setTimeout(r, this.emptyingMs));
            this.waiting = [];
        }
        return { status: 'ok' as UsbStatus };
    }
    async transferOut(_: number, data: ArrayBufferView | ArrayBufferLike) {
        this.sent.push(...(data as Uint8Array));
        if (this.returnsSent) this.waiting.push(...(data as Uint8Array));
        return { status: 'ok' as UsbStatus };
    }
    async transferIn(_: number, length: number) {
        await new Promise((r) => setTimeout(r, 1));
        if (this.unplugged) throw Object.assign(new Error('gone'), { name: 'NetworkError' });
        const out: number[] = [];
        do out.push(1, this.status, ...this.waiting.splice(0, PACKET - 2));
        while (this.waiting.length > 0 && out.length + PACKET <= length);
        return { data: new DataView(Uint8Array.from(out).buffer), status: 'ok' as UsbStatus };
    }
    deliver(bytes: number[]) { this.waiting.push(...bytes); }
}

function setup(line = LINE) {
    const chip = new FakeChip();
    const usb: UsbLike = { getDevices: async () => [chip], requestDevice: async () => chip };
    return { chip, cable: new WebUsbFtdiCable(line, { usb }) };
}

it('computes the divisors FTDI documents, and refuses a rate it cannot hit', () => {
    expect(baudDivisor(9600)).toEqual({ value: 0x4138, index: 0 });
    expect(baudDivisor(38400)).toEqual({ value: 0xc04e, index: 0 });
    expect(baudDivisor(125000)).toEqual({ value: 0x0018, index: 0 });
    expect(baudDivisor(115200)).toBeNull();
});

it('sets the chip up: reset first, output lines after it, received bytes emptied last', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    expect(chip.requests).toEqual([
        [0x00, 0, 1],
        [0x03, 0x4138, 0],
        [0x04, 0x0208, 1],
        [0x02, 0, 1],
        [0x09, 16, 1],
        [0x01, 0x0300, 1],
        [0x00, 2, 1],
    ]);
    await cable.disconnect();
    expect(chip.opened).toBe(false);
});

it('takes the two status bytes off every packet, not only the first', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    const answer = Array.from({ length: 100 }, (_, i) => i);
    chip.deliver(answer);
    expect([...(await cable.take(100, 1000))]).toEqual(answer);
    await cable.disconnect();
});

it('names a line fault as Web Serial does, and receives again after resume', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    chip.deliver([1]);
    await cable.take(1, 1000);
    chip.status = 0x04;
    await expect(cable.take(1, 1000)).rejects.toMatchObject({ code: 'receive-failed' });
    expect(cable.fault?.name).toBe('ParityError');

    chip.status = 0;
    await cable.resume(0);
    chip.deliver([2]);
    expect([...(await cable.take(1, 1000))]).toEqual([2]);
    await cable.disconnect();
});

it('changes the baud rate while the device stays open', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    await cable.changeBaudRate(125000);
    expect(chip.opened).toBe(true);
    expect(chip.requests.filter(([r]) => r === 3).map(([, v]) => v)).toEqual([0x4138, 0x0018]);
    chip.deliver([5]);
    expect([...(await cable.take(1, 1000))]).toEqual([5]);
    await cable.disconnect();
});

it('reports a cable that was pulled out', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    chip.unplugged = true;
    await expect(cable.take(1, 1000)).rejects.toThrow(/NetworkError/);
    await cable.disconnect();
});

it('refuses a chip that counts from another clock, and closes nothing it did not open', async () => {
    const { chip, cable } = setup();
    chip.deviceVersionMajor = 7;
    await expect(cable.connect()).rejects.toMatchObject({ code: 'unsupported-cable' });
    expect(chip.opened).toBe(false);
});

it('does not empty the chip over the answer to the next question', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    chip.returnsSent = true;
    chip.emptyingMs = 20;
    cable.discard();
    await cable.send(Uint8Array.of(1, 2, 3));
    expect([...(await cable.take(3, 200))]).toEqual([1, 2, 3]);
    await cable.disconnect();
});

it('changes the latency while it is connected, and sets its own again on the next connect', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    await cable.setLatency(4);
    await cable.disconnect();
    await cable.connect();
    expect(chip.requests.filter(([r]) => r === 9).map(([, v]) => v)).toEqual([16, 4, 16]);
    await cable.disconnect();
});

it('still receives at the old baud rate when the chip refuses the new one', async () => {
    const { chip, cable } = setup();
    await cable.connect();
    chip.refuses = 3;
    await expect(cable.changeBaudRate(125000)).rejects.toThrow(/refused/);
    expect(cable.fault).toBeNull();
    chip.deliver([6]);
    expect([...(await cable.take(1, 500))]).toEqual([6]);
    await cable.disconnect();
});
