/**
 * An answer that comes late, against a DME that answers every request in the order it came.
 *
 * A memory answer carries no address. Once a request has been given up on, its answer fits the next
 * request of the same length, and nothing in the bytes says otherwise. The clock is a counted one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDs2Frame, DME_DS2_ADDRESS } from './ported/ds2-tool/ds2';
import { Ds2Session } from './session';
import type { ByteTransport } from './transport';

const THINKS_MS = 53;
const BYTE_MS = 11_000 / 9600;
const content = (address: number, count: number): number[] =>
    Array.from({ length: count }, (_, i) => ((address + i) * 31 + ((address + i) >> 8)) & 0xff);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const until = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Lets the counted time pass until the work is done. */
async function timed<T>(work: Promise<T>): Promise<T> {
    let over = false;
    const end = work.finally(() => { over = true; });
    end.catch(() => {});
    while (!over) await vi.advanceTimersToNextTimerAsync();
    return end;
}

/** `change` alters the answer to the n-th request: how long the DME thinks, or what it says. */
function inOrderDme(change: (n: number) => { thinksMs?: number; status?: number; cut?: number } | undefined) {
    let free = 0;
    let coming: { at: number; byte: number }[] = [];
    const sent: number[] = [];
    const put = (from: number, bytes: Uint8Array): number => {
        bytes.forEach((byte, i) => coming.push({ at: from + (i + 1) * BYTE_MS, byte }));
        coming.sort((a, b) => a.at - b.at);
        return from + bytes.length * BYTE_MS;
    };
    const transport: ByteTransport = {
        async write(bytes) {
            const c = change(sent.length + 1) ?? {};
            sent.push(bytes[7]!);
            const heard = put(performance.now(), bytes);
            const address = (bytes[4]! << 16) | (bytes[5]! << 8) | bytes[6]!;
            const data = c.status === undefined ? [0xa0, ...content(address, bytes[7]! - (c.cut ?? 0))] : [c.status];
            free = put(Math.max(heard, free) + (c.thinksMs ?? THINKS_MS),
                buildDs2Frame(DME_DS2_ADDRESS, Uint8Array.from(data)));
        },
        async read(count, timeoutMs) {
            const last = coming[count - 1];
            const wait = last ? last.at - performance.now() : Infinity;
            await until(Math.min(Math.max(wait, 0), timeoutMs));
            if (wait > timeoutMs) throw new Error('timed out');
            return Uint8Array.from(coming.splice(0, count).map((c) => c.byte));
        },
        async drain() { coming = coming.filter((c) => c.at > performance.now()); },
    };
    const session = new Ds2Session(transport);
    const read = async (from: number): Promise<void> => {
        for (let i = 0; i < 6; i++) {
            const address = from + i * 122;
            expect([...await timed(session.readChunk(0, address, 122))]).toEqual(content(address, 122));
        }
    };
    return { read, sent };
}

describe('a late answer', () => {
    it('never becomes the answer to the next request', async () => {
        for (let late = 50; late <= 8000; late += 50) {
            await inOrderDme((n) => (n === 3 ? { thinksMs: late } : undefined)).read(0x1000);
        }
    });

    it('is not handed to the read after a failed one', async () => {
        let slow = true;
        const dme = inOrderDme((n) => (slow && n >= 3 ? { thinksMs: 7000 } : undefined));
        await expect(dme.read(0x1000)).rejects.toThrow();
        slow = false;
        // The DME is still working through what it was asked. Failing is honest; wrong bytes are not.
        for (let i = 0; ; i++) {
            const failed = await dme.read(0x2000).then(() => null, (e: Error) => e);
            if (!failed) break;
            expect(failed.name).toBe('Ds2LinkError');
            expect(i).toBeLessThan(5);
        }
    });

    it('costs nothing when every answer comes', async () => {
        const dme = inOrderDme(() => undefined);
        await dme.read(0x1000);
        expect(dme.sent).toEqual([122, 122, 122, 122, 122, 122]);
    });
});

describe('an intact answer that is not the one asked for', () => {
    it.each([['busy', { status: 0xa1 }], ['shorter than asked', { cut: 4 }]])('is asked for again: %s', async (_, what) => {
        await inOrderDme((n) => (n === 3 ? what : undefined)).read(0x1000);
    });

    it('is reported when the DME refuses, without asking again', async () => {
        const dme = inOrderDme((n) => (n === 3 ? { status: 0xa2 } : undefined));
        await expect(dme.read(0x1000)).rejects.toThrow(/REJECTED/);
        expect(dme.sent).toHaveLength(3);
    });
});
