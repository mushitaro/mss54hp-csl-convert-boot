/**
 * Erasing and writing on a line that fails: an answer that is late, a request that never reached the DME, a
 * cable that was pulled out. The simulated DME answers in the order it was asked, on a counted clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsbDmeCable } from './dmeCable';
import { FakeFtdiBus, FakeFtdiDevice } from './fakeUsbDevice';
import { DME_DS2_ADDRESS, buildDs2Frame, parseDs2Frame } from './ported/ds2-tool/ds2';
import { Segment } from './ported/ds2-tool/programming';
import { PracticeDme, practiceEcuImage } from './practiceEcu';
import { Ds2Session } from './session';
import { buildReadTelegram, Command } from './telegrams';
import { Ds2Link, type ByteTransport } from './transport';
import { withSimulatedEcu } from './writeLock';

const BYTE_MS = 11_000 / 9600;
const CALIBRATION = 0xa00000;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Lets the counted time pass until the work is done. */
async function timed<T>(work: Promise<T>): Promise<T> {
    let over = false;
    const end = work.finally(() => { over = true; });
    end.catch(() => {});
    while (!over) await vi.advanceTimersToNextTimerAsync();
    return end;
}

interface Fault {
    readonly thinksMs?: number; readonly lost?: true; readonly unanswered?: true;
    /** Nothing reaches the app for this long, its own echo included. It then comes all at once. */
    readonly stalledMs?: number;
}

/** `fault` is asked once for every telegram, by what it is and how many of its kind came before it. */
function dmeOnALine(fault: (what: string, nth: number) => Fault | undefined) {
    const image = practiceEcuImage();
    const dme = new PracticeDme(image);
    const sent: { what: string; at: number }[] = [];
    let free = 0;
    let stalledTo = 0;
    let coming: { at: number; byte: number }[] = [];
    const put = (from: number, bytes: Uint8Array): number => {
        bytes.forEach((byte, i) => coming.push({ at: Math.max(from + (i + 1) * BYTE_MS, stalledTo), byte }));
        coming.sort((a, b) => a.at - b.at);
        return from + bytes.length * BYTE_MS;
    };
    const heard = (bytes: Uint8Array): void => {
        const request = parseDs2Frame(bytes).data!;
        const what = request[0] === Command.ReadMemory ? `read ${request[5]}`
            : request[0] === Command.ProgramControl ? ({ [Segment.Erase]: 'erase', [Segment.Write]: 'write' }[request[1]!] ?? 'control') : 'other';
        const how = fault(what, sent.filter((s) => s.what === what).length) ?? {};
        sent.push({ what, at: performance.now() });
        if (how.lost) return;
        if (how.stalledMs) stalledTo = performance.now() + how.stalledMs;
        const over = put(performance.now(), bytes);
        const answer = buildDs2Frame(DME_DS2_ADDRESS, dme.respond(request));
        if (!how.unanswered) free = put(Math.max(over, free) + (how.thinksMs ?? 53), answer);
    };
    const transport: ByteTransport = {
        simulated: true,
        async write(bytes) { heard(bytes); },
        async read(count, timeoutMs) {
            const last = coming[count - 1];
            const wait = last ? last.at - performance.now() : Infinity;
            await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(wait, 0), timeoutMs)));
            if (wait > timeoutMs) throw new Error('timed out');
            return Uint8Array.from(coming.splice(0, count).map((c) => c.byte));
        },
        async drain() { coming = coming.filter((c) => c.at > performance.now()); },
    };
    /** The same DME behind the USB cable: what has arrived is handed over a packet at a time. */
    const usbCable = async (): Promise<UsbDmeCable> => {
        const device = new (class extends FakeFtdiDevice {
            override async transferOut(endpoint: number, data: ArrayBufferView | ArrayBufferLike) {
                heard(Uint8Array.from(data as Uint8Array));
                return super.transferOut(endpoint, data);
            }
            override async transferIn(endpoint: number, length: number) {
                const here = coming.filter((c) => c.at <= performance.now());
                coming = coming.filter((c) => c.at > performance.now());
                if (here.length) this.deliver(here.map((c) => c.byte));
                return super.transferIn(endpoint, length);
            }
        })();
        const cable = new UsbDmeCable(new FakeFtdiBus(device));
        await timed(cable.connect());
        Object.defineProperty(cable, 'simulated', { value: true });
        return cable;
    };
    const overUsb = async (): Promise<Ds2Session> => new Ds2Session(await usbCable());
    return { session: new Ds2Session(transport), overUsb, usbCable, sent, image };
}
const names = (sent: readonly { what: string }[]): string[] => sent.map((s) => s.what);

describe('a telegram that changes the DME, while an earlier answer may still come', () => {
    it('leaves only behind the answer to a marker', async () => {
        // The last read is given up on. Its answer would come while the DME erases, or in place of a
        // write's own.
        const { session, sent } = dmeOnALine((what, nth) => (what === 'read 122' && nth < 5 ? { thinksMs: 2600 } : undefined));
        await expect(timed(session.readChunk(0, CALIBRATION, 122))).rejects.toThrow();
        const before = sent.length;

        await timed(withSimulatedEcu(() => session.eraseWindow(CALIBRATION)));
        const after = names(sent.slice(before));
        expect(after.filter((what) => what === 'erase')).toHaveLength(1);
        expect(after.at(-1)).toBe('erase');
        expect(after.slice(0, -1).every((what) => what.startsWith('read ') && what !== 'read 122')).toBe(true);
        expect(after.length).toBeGreaterThan(1);
    });

    it('is not sent at all when the marker has no answer', async () => {
        let silent = false;
        const { session, sent } = dmeOnALine(() => (silent ? { thinksMs: 1e9 } : undefined));
        await timed(withSimulatedEcu(() => session.eraseWindow(CALIBRATION)));
        silent = true;
        await expect(timed(session.readChunk(0, CALIBRATION, 122))).rejects.toThrow();
        const from = performance.now();
        await expect(timed(withSimulatedEcu(() => session.writeChunk(CALIBRATION, new Uint8Array(4))))).rejects.toThrow(/no reply/);
        expect(names(sent)).not.toContain('write');
        // A marker has a read's time. With a write's, five of them took over a minute.
        expect(performance.now() - from).toBeLessThan(30_000);
    });

    it('goes out alone when nothing is owed', async () => {
        const { session, sent } = dmeOnALine(() => undefined);
        await timed(withSimulatedEcu(async () => {
            await session.eraseWindow(CALIBRATION);
            await session.writeChunk(CALIBRATION, Uint8Array.of(1, 2, 3, 4));
        }));
        expect(names(sent)).toEqual(['erase', 'write']);
    });
});

describe('a read whose marker has no answer', () => {
    it('has not used up a try by that, as long as something gets through', async () => {
        let markers = 0;
        const { session, sent, image } = dmeOnALine((what, nth) => {
            const silent = what === 'read 122' ? nth < 4 : markers++ % 2 === 0;
            return silent ? { unanswered: true } : undefined;
        });
        expect([...await timed(session.readChunk(0, CALIBRATION, 122))]).toEqual([...image.subarray(0x88000, 0x88000 + 122)]);
        expect(names(sent).filter((what) => what === 'read 122')).toHaveLength(5);
    });

    it('is given up on after five telegrams when the DME says nothing at all', async () => {
        const { session, sent } = dmeOnALine(() => ({ unanswered: true }));
        await expect(timed(session.readChunk(0, CALIBRATION, 122))).rejects.toThrow(/no reply/);
        expect(sent).toHaveLength(5);
    });
});

describe('a write whose answer is late', () => {
    it('is settled by reading, sent once, and its answer is not taken for the next write\'s', async () => {
        const { session, sent, image } = dmeOnALine((what, nth) => (what === 'write' && nth === 0 ? { thinksMs: 15_600 } : undefined));
        await timed(withSimulatedEcu(async () => {
            await session.eraseWindow(CALIBRATION);
            await session.writeChunk(CALIBRATION, Uint8Array.of(1, 2, 3, 4));
            await session.writeChunk(CALIBRATION + 4, Uint8Array.of(5, 6, 7, 8));
        }));
        expect(names(sent).filter((what) => what === 'write')).toHaveLength(2);
        expect([...image.subarray(0x88000, 0x88008)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });
});

describe('a request that never reached the line', () => {
    it('is noticed by its missing echo, not after the minute an erase may take', async () => {
        const { session, sent } = dmeOnALine((what) => (what === 'erase' ? { lost: true } : undefined));
        const from = performance.now();
        await expect(timed(withSimulatedEcu(() => session.eraseWindow(CALIBRATION)))).rejects.toThrow(/echo: no reply within 2000 ms/);
        expect(performance.now() - from).toBeLessThan(2100);
        expect(names(sent)).toEqual(['erase']);
    });
});

describe('a cable or a computer that stood still for a while', () => {
    // The DME heard the request. Its echo and its answer come later, all at once, and fit the next telegram.
    const STALLS = [1900, 2100, 2350, 2600, 3500, 5000, 8000, 12000];

    it.each(STALLS)('does not leave a read behind for the write after it: %i ms', async (stalledMs) => {
        const { overUsb, sent, image } = dmeOnALine((what, nth) => (what === 'read 72' && nth === 0 ? { stalledMs } : undefined));
        const session = await overUsb();
        expect([...await timed(session.readChunk(0, CALIBRATION + 0x100, 72))]).toEqual([...image.subarray(0x88100, 0x88100 + 72)]);
        await timed(withSimulatedEcu(async () => {
            await session.eraseWindow(CALIBRATION);
            await session.writeChunk(CALIBRATION, Uint8Array.of(1, 2, 3, 4));
        }));
        expect(names(sent).filter((what) => what === 'erase' || what === 'write')).toEqual(['erase', 'write']);
        expect([...image.subarray(0x88000, 0x88004)]).toEqual([1, 2, 3, 4]);
    });

    it.each(STALLS)('writes once, and the next write has its own answer: %i ms', async (stalledMs) => {
        const { overUsb, sent, image } = dmeOnALine((what, nth) => (what === 'write' && nth === 0 ? { stalledMs } : undefined));
        const session = await overUsb();
        await timed(withSimulatedEcu(async () => {
            await session.eraseWindow(CALIBRATION);
            await session.writeChunk(CALIBRATION, Uint8Array.of(1, 2, 3, 4));
            await session.writeChunk(CALIBRATION + 4, Uint8Array.of(5, 6, 7, 8));
        }));
        expect(names(sent).filter((what) => what === 'write')).toHaveLength(2);
        expect([...image.subarray(0x88000, 0x88008)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it.each(STALLS)('puts a marker between what no marker followed and the erase after it: %i ms', async (stalledMs) => {
        // Nothing reads in between, which would have cleared the line by itself.
        const { overUsb, sent, image } = dmeOnALine((what, nth) => (what === 'other' && nth === 0 ? { stalledMs } : undefined));
        const session = await overUsb();
        await timed(session.ident());
        await timed(withSimulatedEcu(async () => {
            await session.eraseWindow(CALIBRATION);
            await session.writeChunk(CALIBRATION, Uint8Array.of(1, 2, 3, 4));
        }));
        expect(names(sent).filter((what) => what === 'erase' || what === 'write')).toEqual(['erase', 'write']);
        expect([...image.subarray(0x88000, 0x88004)]).toEqual([1, 2, 3, 4]);
    });

    it('asks a marker of another length than the read that was left behind', async () => {
        const { usbCable, sent } = dmeOnALine((what, nth) => (what === 'read 10' && nth === 0 ? { stalledMs: 2350 } : undefined));
        const link = new Ds2Link(await usbCable());
        await expect(timed(link.transceive(buildReadTelegram(0, CALIBRATION, 10)))).rejects.toThrow(/no reply/);
        await timed(link.transceiveIdempotent(buildReadTelegram(0, CALIBRATION, 122), undefined, undefined, () => {}));
        // The marker is asked twice: the first time, what the line held back comes in its place.
        expect(names(sent)).toEqual(['read 10', 'read 12', 'read 12', 'read 122']);
    });
});

describe('a cable that was pulled out', () => {
    it('ends a read at once, and nothing is asked again', async () => {
        const device = new FakeFtdiDevice();
        const bus = new FakeFtdiBus(device);
        const cable = new UsbDmeCable(bus);
        await timed(cable.connect());
        const reading = new Ds2Session(cable).readChunk(0, CALIBRATION, 122);
        reading.catch(() => {});
        await vi.advanceTimersByTimeAsync(20);
        const written = device.written.length;
        const from = performance.now();
        bus.unplug();
        await expect(timed(reading)).rejects.toMatchObject({ kind: 'unplugged' });
        expect(performance.now() - from).toBeLessThan(50);
        expect(device.written).toHaveLength(written);
    });
});
