/**
 * Mate's USB cable, set up the way this DME needs it, against a fake FTDI chip.
 *
 * Mate tests its own code. What is held here is what this tool depends on: the line settings, that a
 * fault is kept until it is repaired, that the rate changes in place, and how an unplugged cable is told.
 */
import { describe, it, expect } from 'vitest';
import { isUnplugged, UsbDmeCable } from './dmeCable';
import { FakeFtdiBus } from './fakeUsbDevice';
import { FakeFtdiDevice } from './fakeUsbDevice';

const SIO_RESET = 0x00;
const SIO_SET_MODEM_CTRL = 0x01;
const SIO_SET_FLOW_CTRL = 0x02;
const SIO_SET_BAUD_RATE = 0x03;
const SIO_SET_DATA = 0x04;
const SIO_SET_LATENCY_TIMER = 0x09;

const LSR_PARITY = 0x04;
const LSR_OVERRUN = 0x02;

async function opened(): Promise<{ bus: FakeFtdiBus; device: FakeFtdiDevice; cable: UsbDmeCable }> {
    const device = new FakeFtdiDevice();
    const bus = new FakeFtdiBus(device);
    const cable = new UsbDmeCable(bus);
    await cable.connect();
    return { bus, device, cable };
}

describe('opening the link', () => {
    it('configures the chip in the order the chip requires', async () => {
        const { device } = await opened();
        const requests = device.controls.map((c) => c.request);

        // SIO_RESET clears modem-control state, so DTR/RTS must come after it. A wrong order here
        // is a link that enumerates, configures cleanly, and never receives a byte.
        expect(requests.indexOf(SIO_RESET)).toBeLessThan(requests.indexOf(SIO_SET_MODEM_CTRL));
        expect(requests).toContain(SIO_SET_LATENCY_TIMER);
        expect(requests).toContain(SIO_SET_FLOW_CTRL);
        expect(requests).toContain(SIO_SET_BAUD_RATE);
    });

    it('sets 8E1, not 8N1', async () => {
        // DS2 is 8E1. An 8N1 receiver faults on every byte with even popcount, which includes the
        // 0x12 that starts every telegram - the whole protocol looks broken.
        const { device } = await opened();
        const data = device.controls.find((c) => c.request === SIO_SET_DATA);
        expect(data?.value).toBe(0x0208);
    });

    it('claims an interface and refuses a chip family it cannot clock', async () => {
        const { device } = await opened();
        expect(device.interfaceClaimed).toBe(0);

        const hSeries = new FakeFtdiDevice({ deviceVersionMajor: 9 });
        await expect(new UsbDmeCable(new FakeFtdiBus(hSeries)).connect()).rejects.toThrow(/Unsupported FTDI chip/);
    });
});

describe('reading', () => {
    it('strips the status header from every packet, not just the first', async () => {
        // The failure this guards is the one the module calls its worst: stripping only at offset 0
        // yields a capture that looks entirely plausible with two bytes of garbage every 64.
        const { device, cable } = await opened();
        const payload = Uint8Array.from({ length: 200 }, (_, i) => i & 0xff);
        device.deliver(payload);

        const got = await cable.take(200, 2000);
        expect(Array.from(got)).toEqual(Array.from(payload));
        await cable.disconnect();
    });

    it('times out with a count, not silently', async () => {
        const { cable } = await opened();
        await expect(cable.take(4, 60)).rejects.toThrow(/Timed out after 60 ms with 0 of 4/);
        await cable.disconnect();
    });
});

describe('a line fault, and getting back from it', () => {
    it('hands over what arrived whole before the fault, and nothing after it', async () => {
        const { device, cable } = await opened();
        device.deliver([0x12, 0x04]);
        device.faultAfter([0xff], LSR_PARITY);

        // The packet in front of the disturbed one is good. A frame that was cut by the fault still
        // fails, at its next part and at once.
        expect(Array.from(await cable.take(2, 500))).toEqual([0x12, 0x04]);
        await expect(cable.take(1, 500)).rejects.toMatchObject({ code: 'receive-failed' });
        await cable.disconnect();
    });

    /**
     * The regression this file was written for, and the contract that repairs it.
     *
     * Every fault path in the pump latched and returned while the flag saying it was running
     * stayed true. One parity glitch in a 62-minute read therefore left the cable deaf for the
     * rest of the session, because the only repair the transport offered cleared the error and
     * restarted nothing.
     *
     * So there are two repairs: `discard` drops a stale tail, `resume` starts the reader again, and the
     * link asks `fault` which one this is.
     */
    it('restarts the reader on resume, so the retry path actually recovers', async () => {
        const { device, cable } = await opened();
        device.faultAfter([], LSR_OVERRUN);

        await expect(cable.take(1, 500)).rejects.toMatchObject({ code: 'receive-failed' });
        expect(cable.fault !== null).toBe(true);
        await cable.resume();
        expect(cable.fault !== null).toBe(false);

        device.deliver([0x12, 0x34, 0x56]);
        const got = await cable.take(3, 2000);
        expect(Array.from(got)).toEqual([0x12, 0x34, 0x56]);
        await cable.disconnect();
    });

    it('does not report a fault healed by discard alone', async () => {
        // discard drops a tail. It is not a repair, and a transport that claimed otherwise is what
        // let the link pick the cheap fix for the expensive damage.
        const { device, cable } = await opened();
        device.faultAfter([], LSR_PARITY);
        await expect(cable.take(1, 500)).rejects.toMatchObject({ code: 'receive-failed' });

        cable.discard();
        expect(cable.fault !== null, 'discard must not clear a latched line fault').toBe(true);

        await cable.resume();
        expect(cable.fault !== null).toBe(false);
        await cable.disconnect();
    });

    it('keeps the latch when it is read, so the link can still ask what happened', async () => {
        // The anti-pattern the reference documents against: a latch consumed by the first reader
        // to notice it answers "healthy" about a loop that is not running.
        const { device, cable } = await opened();
        device.faultAfter([], LSR_PARITY);

        await expect(cable.take(1, 500)).rejects.toMatchObject({ code: 'receive-failed' });
        expect(cable.fault !== null).toBe(true);
        expect(cable.fault?.name).toBe('ParityError');
        // Twice, because non-consuming means non-consuming.
        expect(cable.fault?.name).toBe('ParityError');
        await cable.disconnect();
    });

    it('fails fast instead of waiting out the timeout when the reader is stopped', async () => {
        // Without this the caller pays the full timeout to be told the wrong thing.
        const { device, cable } = await opened();
        device.faultAfter([], LSR_PARITY);
        await expect(cable.take(1, 500)).rejects.toMatchObject({ code: 'receive-failed' });
        cable.discard(); // clears the buffer, deliberately not the fault

        const started = Date.now();
        await expect(cable.take(1, 5000)).rejects.toThrow(/ParityError/);
        expect(Date.now() - started).toBeLessThan(1000);
        await cable.disconnect();
    });

    it('recovers from a stall by clearing the halt rather than dying', async () => {
        const { device, cable } = await opened();
        device.stallOnce();
        device.deliver([0x77]);

        const got = await cable.take(1, 2000);
        expect(Array.from(got)).toEqual([0x77]);
        expect(device.halted).toBe(1);
        await cable.disconnect();
    });

    it('survives a rejected transfer the same way', async () => {
        const { device, cable } = await opened();
        device.rejectOnce(new Error('device busy'));
        await expect(cable.take(1, 500)).rejects.toThrow(/device busy/);

        await cable.resume();
        device.deliver([0x99]);
        expect(Array.from(await cable.take(1, 2000))).toEqual([0x99]);
        await cable.disconnect();
    });

    it('does not leave two loops racing on one endpoint after two recoveries', async () => {
        const { device, cable } = await opened();
        device.faultAfter([], LSR_PARITY);
        await expect(cable.take(1, 500)).rejects.toMatchObject({ code: 'receive-failed' });

        await cable.resume();
        await cable.resume();

        device.deliver([0x11, 0x22, 0x33, 0x44]);
        const got = await cable.take(4, 2000);
        // Two readers would each take some of these and neither would see all four in order.
        expect(Array.from(got)).toEqual([0x11, 0x22, 0x33, 0x44]);
        await cable.disconnect();
    });
});

describe('waiting for bytes', () => {
    /**
     * The parked reader, measured.
     *
     * The loop this replaced polled a 2 ms timer, and browsers clamp nested timers to about 4 ms -
     * paid three times per DS2 exchange, for the echo, the header and the body. At 9600 the wire
     * hides it. At the 125000 that FAST ENTRY exists to reach it does not, which is how the
     * reference found that raising the baud had stopped producing a speed-up.
     *
     * Measuring the wake latency directly is the only way to tell the two designs apart: both
     * return the right bytes.
     */
    it('wakes on arrival rather than on the next timer tick', async () => {
        const { device, cable } = await opened();

        const started = Date.now();
        const pending = cable.take(4, 2000);
        device.deliver([0xde, 0xad, 0xbe, 0xef]);
        expect(Array.from(await pending)).toEqual([0xde, 0xad, 0xbe, 0xef]);
        // Generous enough to survive a loaded CI box and still fail a design that sleeps out a
        // clamped poll interval before looking.
        expect(Date.now() - started).toBeLessThan(120);
        await cable.disconnect();
    });

    it('does not strand a parked reader when the cable closes under it', async () => {
        const { cable } = await opened();
        // The expectation is attached before the close, not after: the read rejects while `close`
        // is still awaiting, and a handler added later is one Node has already called unhandled.
        const settled = expect(cable.take(8, 30_000)).rejects.toThrow(/stopped/);
        await cable.disconnect();
        // Without releasing the waiter this sits for the full 30 s to learn something already true,
        // so the 5 s test timeout is itself the assertion that it does not.
        await settled;
    });
});

describe('changing rate in place', () => {
    it('is one control transfer, with no reopen and no modem-control change', async () => {
        // This is the whole reason the Android backend exists: Web Serial must close() and open()
        // to change rate, which pulses DTR/RTS mid-session - least affordable exactly when fast
        // entry uses it, with something on the ECU already erased.
        const { device, cable } = await opened();
        device.controls.length = 0;

        await cable.changeBaudRate(125000);

        expect(device.controls.filter((c) => c.request === SIO_SET_BAUD_RATE)).toHaveLength(1);
        expect(device.controls.some((c) => c.request === SIO_SET_MODEM_CTRL)).toBe(false);
        expect(device.opened, 'the handle must stay open').toBe(true);
        await cable.disconnect();
    });

    it('clocks the chip at exactly the rates the ECU implements', async () => {
        // 0x4138 and 0xC04E are FTDI's published values (AN232B-05). A wrong divisor is a garbled write.
        const { device, cable } = await opened();
        for (const [rate, value] of [[9600, 0x4138], [38400, 0xc04e], [125000, 0x0018]] as const) {
            device.controls.length = 0;
            await cable.changeBaudRate(rate);
            expect(device.controls.find((c) => c.request === SIO_SET_BAUD_RATE)).toMatchObject({ value });
        }
        await expect(cable.changeBaudRate(115201)).rejects.toThrow(/Unsupported baud rate/);
        await cable.disconnect();
    });

    it('keeps reading after the switch', async () => {
        const { device, cable } = await opened();
        await cable.changeBaudRate(125000);
        device.deliver([0xde, 0xad]);
        expect(Array.from(await cable.take(2, 2000))).toEqual([0xde, 0xad]);
        await cable.disconnect();
    });
});

describe('closing', () => {
    it('stops the reader and releases the device', async () => {
        const { device, cable } = await opened();
        await cable.disconnect();

        expect(device.opened).toBe(false);
        expect(device.interfaceClaimed).toBeNull();
        await expect(cable.take(1, 200)).rejects.toThrow();
    });
});

describe('unplugging', () => {
    it('is known the moment the browser says so, and is not taken for a disturbed line', async () => {
        const { bus, device, cable } = await opened();
        const waiting = cable.take(4, 30_000).catch((error: Error) => error);
        bus.unplug();
        expect(await waiting).toMatchObject({ code: 'receive-failed' });
        expect(isUnplugged(cable)).toBe(true);
        await cable.disconnect();

        const other = await opened();
        other.device.faultAfter([], LSR_PARITY);
        await expect(other.cable.take(1, 500)).rejects.toThrow();
        expect(isUnplugged(other.cable)).toBe(false);
        await other.cable.disconnect();
        expect(device.opened).toBe(false);
    });
});
