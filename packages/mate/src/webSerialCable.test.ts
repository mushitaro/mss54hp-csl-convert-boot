import { expect, it } from 'vitest';
import type { SerialPortLike } from './browserSerial.ts';
import type { LineSettings } from './port.ts';
import { WebSerialCable } from './webSerialCable.ts';

const LINE: LineSettings = { baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1, dtr: false, rts: true };

/** A serial port that gives a new pair of streams on every open, as a browser does. */
class FakeSerial implements SerialPortLike {
    readable: ReadableStream<Uint8Array> | null = null;
    writable: WritableStream<Uint8Array> | null = null;
    readonly calls: string[] = [];
    readonly written: number[] = [];
    private feed!: ReadableStreamDefaultController<Uint8Array>;

    async open(options: { baudRate: number; parity?: string }): Promise<void> {
        this.calls.push(`open ${options.baudRate} ${options.parity}`);
        this.renewReadable();
        this.writable = new WritableStream({ write: (chunk) => void this.written.push(...chunk) });
    }

    renewReadable(): void {
        this.readable = new ReadableStream({ start: (c) => void (this.feed = c) });
    }

    async close(): Promise<void> {
        if (this.readable?.locked || this.writable?.locked) throw new Error('A stream is still locked');
        this.calls.push('close');
    }

    async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void> {
        this.calls.push(`dtr ${s.dataTerminalReady} rts ${s.requestToSend}`);
    }

    deliver(...bytes: number[]): void {
        this.feed.enqueue(Uint8Array.from(bytes));
    }

    breakLine(name: string): void {
        const error = new Error('line');
        error.name = name;
        this.feed.error(error);
    }
}

async function connected() {
    const port = new FakeSerial();
    const cable = new WebSerialCable(LINE, { requestPort: async () => port });
    await cable.connect();
    return { port, cable };
}

it('opens with the line settings it was given, then sets the output lines', async () => {
    const { port } = await connected();
    expect(port.calls).toEqual(['open 9600 even', 'dtr false rts true']);
});

it('keeps what arrives beyond the bytes that were asked for', async () => {
    const { port, cable } = await connected();
    port.deliver(1, 2, 3);
    port.deliver(4, 5);
    expect([...(await cable.take(2, 100))]).toEqual([1, 2]);
    expect([...(await cable.take(3, 100))]).toEqual([3, 4, 5]);
    expect(cable.queued).toBe(0);
});

it('says how much had arrived when time runs out, and does not lose it', async () => {
    const { port, cable } = await connected();
    port.deliver(9);
    await expect(cable.take(2, 20)).rejects.toMatchObject({ code: 'timeout', message: expect.stringContaining('1 of 2') });
    port.deliver(8);
    expect([...(await cable.take(2, 100))]).toEqual([9, 8]);
});

it('wakes a waiting caller when the line breaks, and receives again after resume', async () => {
    const { port, cable } = await connected();
    const waiting = cable.take(1, 5000);
    port.breakLine('BreakError');
    await expect(waiting).rejects.toMatchObject({ code: 'receive-failed', message: expect.stringContaining('BreakError') });
    expect(cable.fault?.name).toBe('BreakError');

    port.renewReadable();
    await cable.resume(0);
    expect(cable.fault).toBeNull();
    port.deliver(7);
    expect([...(await cable.take(1, 100))]).toEqual([7]);
});

it('says the cable is gone when the browser offers no new stream', async () => {
    const { port, cable } = await connected();
    port.breakLine('NetworkError');
    port.readable = null;
    await expect(cable.resume(0)).rejects.toThrow(/cable is gone/);
});

it('changes the baud rate by closing and opening, and sets the output lines again', async () => {
    const { port, cable } = await connected();
    expect(cable.keepsLineOnBaudChange).toBe(false);
    await cable.changeBaudRate(38400);
    expect(port.calls.slice(2)).toEqual(['close', 'open 38400 even', 'dtr false rts true']);
    await cable.send(Uint8Array.of(1, 2));
    expect(port.written).toEqual([1, 2]);
});

it('releases a waiting caller when it disconnects, and refuses to send afterwards', async () => {
    const { port, cable } = await connected();
    const waiting = cable.take(1, 5000);
    const outcome = expect(waiting).rejects.toMatchObject({ code: 'receive-failed' });
    await cable.disconnect();
    await outcome;
    expect(port.calls.at(-1)).toBe('close');
    await expect(cable.send(Uint8Array.of(1))).rejects.toMatchObject({ code: 'not-connected' });
});
