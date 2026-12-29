/**
 * The reading half on Mate's link, against the simulated DME: the same telegrams and the same values as
 * the session it takes over from, and nothing but reads.
 */
import { describe, expect, it } from 'vitest';
import { FakeFtdiDevice } from './fakeUsbDevice';
import { FULL_IMAGE_LENGTH } from './imageLayout';
import { MockDme } from './mockDme';
import { practiceEcuImage } from './practiceEcu';
import { ReadSession, readsOnly } from './readSession';
import { Ds2Session } from './session';
import { Command } from './telegrams';
import { EchoMismatchError, type ByteTransport } from './transport';
import { WebUsbFtdiTransport } from './webUsbFtdiTransport';
import type { DmeReads } from './dmeReads';

type Fault = (n: number) => 'silence' | 'corrupt' | undefined;

function rig(failExchange?: Fault) {
    const image = practiceEcuImage();
    const dme = new MockDme({ master: image.slice(0, 0x80000), slave: image.slice(0x80000), failExchange });
    const transport: ByteTransport = { ...dme.transport(), simulated: true };
    const waits: number[] = [];
    const delay = async (ms: number): Promise<void> => { waits.push(ms); };
    return { image, dme, transport, waits, reader: new ReadSession(transport, { delay }), old: new Ds2Session(transport, { delay }) };
}
const hex = (requests: readonly Uint8Array[]): string[] => requests.map((r) => Buffer.from(r).toString('hex'));

describe('the same telegrams and values as the session before it', () => {
    const work = async (session: DmeReads) => ({
        survey: await session.survey(),
        slaveBlock: await session.readServiceBlock('slave'),
        window: await session.readWindow(0x200000, 1000),
        checksum: await session.encodingChecksum(),
    });

    it('identifies, logs in, and reads both ways of addressing', async () => {
        const before = rig();
        const now = rig();
        const expected = await work(before.old);
        expect(await work(now.reader)).toEqual(expected);
        expect(expected.survey.loggedIn).toBe(true);
        expect(expected.survey.master?.crc.valid).toBe(true);
        expect(hex(now.dme.requests)).toEqual(hex(before.dme.requests));
    });

    it('captures the whole image twice, and logs in first', async () => {
        const { reader, dme, image } = rig();
        const backup = await reader.fullBackup();
        expect(backup.verified).toBe(true);
        expect(backup.image).toHaveLength(FULL_IMAGE_LENGTH);
        for (let i = 0; i < FULL_IMAGE_LENGTH; i++) {
            const hidden = (i & 0x7ffff) >= 0x4000 && (i & 0x7ffff) < 0x4018;
            if (backup.image[i] !== (hidden ? 0xff : image[i])) throw new Error(`differs at 0x${i.toString(16)}`);
        }
        expect(dme.requests[0]![0]).toBe(Command.Login);
        expect(dme.requests.filter((r) => r[0] === Command.Login)).toHaveLength(2);
    }, 30_000);
});

describe('it can only read', () => {
    it('lets four commands out and refuses every other one', () => {
        const allowed = Array.from({ length: 256 }, (_, c) => c)
            .filter((c) => readsOnly({} as never, Uint8Array.of(c)) === 'read');
        expect(allowed).toEqual([Command.Ident, Command.ReadMemory, Command.EncodingChecksum, Command.Login]);
    });
});

describe('a login that is refused', () => {
    it('costs the memory, not the identification', async () => {
        const { reader, dme } = rig();
        const respond = dme.respond.bind(dme);
        dme.respond = (r) => (r[0] === Command.Login && r[1] !== 0x42 ? Uint8Array.of(0xa2) : respond(r));
        const found = await reader.survey();
        expect(found).toMatchObject({ ident: '7837340 1B009060', loggedIn: false, master: null, slave: null });
        expect(found.loginError).toBe('login key: DME answered REJECTED (0xA2 - session or access level)');
        expect(dme.requests.some((r) => r[0] === Command.ReadMemory)).toBe(false);
    });

    it('says so when access has lapsed in front of a read', async () => {
        const { reader } = rig();
        await expect(reader.readBootloader('master'))
            .rejects.toThrow('read 122 bytes at 0x0: DME answered REJECTED (0xA2 - session or access level)');
    });
});

describe('a line that fails', () => {
    it('is asked five times, with four seconds of silence in all, and the read goes on where it stopped', async () => {
        const { reader, image, waits, dme } = rig((n) => (n >= 3 && n <= 6 ? (n % 2 ? 'silence' : 'corrupt') : undefined));
        const got = await reader.readWindow(0x200000, 1000);
        expect(got).toEqual(image.slice(0x8000, 0x8000 + 1000));
        expect(waits).toEqual([800, 1200, 2000]);
        expect(dme.exchanges).toBe(Math.ceil(1000 / 122) + 4);
    });

    it('gives up after the fifth, in the words the screen has always had', async () => {
        const { reader, dme } = rig(() => 'silence');
        await expect(reader.ident()).rejects.toThrow(
            'response header: no reply within 2000 ms (ignition on? correct ECU address? interface in K-line mode?)');
        expect(dme.exchanges).toBe(5);
    });

    it('never sends a key twice: it fits only the challenge it was made from', async () => {
        const { reader, dme } = rig((n) => (n === 2 ? 'silence' : undefined));
        await expect(reader.login()).rejects.toThrow(/no reply/);
        expect(dme.exchanges).toBe(2);
        await reader.login();
        expect(dme.unlocked).toBe(true);
    });

    it('tells a line that is pulled low from one that is out of step', async () => {
        const { transport } = rig();
        const inner = transport.cable!;
        const low: ByteTransport = {
            ...transport,
            cable: Object.create(inner, { take: { value: async (n: number, ms: number) => (await inner.take(n, ms)).map((b) => b & 0x10) } }),
        };
        const error = await new ReadSession(low, { delay: async () => {} }).ident().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(EchoMismatchError);
        expect((error as EchoMismatchError).analysis.kind).toBe('electrical');
    });
});

describe('one line, two sessions', () => {
    it('refuses whichever comes second, and frees the line afterwards', async () => {
        const { reader, old } = rig();
        const reading = reader.readWindow(0x200000, 1000);
        await expect(old.ident()).rejects.toThrow(/already on the wire/);
        await reading;
        const asking = old.ident();
        await expect(reader.ident()).rejects.toThrow(/already on the wire/);
        await asking;
        await expect(reader.ident()).resolves.toBe('7837340 1B009060');
    });
});

/** The simulated DME behind the fake FTDI chip, so that the real cable of Mate carries the bytes. */
class DmeOnUsb extends FakeFtdiDevice {
    gone = false;
    constructor(private readonly line: ByteTransport) { super(); }
    override async transferOut(endpoint: number, data: ArrayBufferView | ArrayBufferLike) {
        if (this.gone) throw new Error('device lost');
        const done = await super.transferOut(endpoint, data);
        await this.line.write(Uint8Array.from(data as Uint8Array));
        this.deliver(await this.line.cable!.take(this.line.cable!.queued, 0));
        return done;
    }
    override async transferIn(endpoint: number, length: number) {
        if (this.gone) throw new Error('device lost');
        return super.transferIn(endpoint, length);
    }
}

describe('through the real cable code', () => {
    const LATENCY_TIMER = 0x09;

    it('shortens how long the chip holds an answer only while memory is read', async () => {
        const { dme, image } = rig();
        const device = new DmeOnUsb(dme.transport());
        const transport = new WebUsbFtdiTransport(device);
        await transport.open();
        const reader = new ReadSession(transport);
        await reader.ident();
        const timers = (): number[] => device.controls.filter((c) => c.request === LATENCY_TIMER).map((c) => c.value);
        expect(timers()).toEqual([16]);
        expect(await reader.readWindow(0x200000, 500)).toEqual(image.slice(0x8000, 0x8000 + 500));
        expect(timers()).toEqual([16, 4, 16]);
        await transport.close();
    });

    it('says that the cable was pulled out', async () => {
        const device = new DmeOnUsb(rig().dme.transport());
        const transport = new WebUsbFtdiTransport(device);
        await transport.open();
        device.gone = true;
        transport.markDeviceGone();
        const error = await new ReadSession(transport).ident().catch((e: unknown) => e as Error);
        expect(error).toMatchObject({ name: 'NetworkError', message: expect.stringMatching(/unplug and replug/) });
        await transport.close();
    });
});
