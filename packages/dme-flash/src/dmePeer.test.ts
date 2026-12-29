/** Which answer belongs to which request, and what the link lets out onto the line at all. */
import { beforeAll, describe, expect, it } from 'vitest';
import { dmeAt, markerFor } from './dmePeer';
import { DME_DS2_ADDRESS, buildDs2Frame, Ds2Status, parseDs2Frame } from './ported/ds2-tool/ds2';
import { buildReadTelegram, buildWriteTelegram, Command } from './telegrams';
import { Ds2Link, type ByteTransport } from './transport';
import { withSimulatedEcu } from './writeLock';

const { plain } = dmeAt(DME_DS2_ADDRESS);
const judged = (request: Uint8Array, ...body: number[]): string =>
    plain.judge(request, { address: DME_DS2_ADDRESS, body: Uint8Array.from(body) });
/** Answers at once. `null` is no answer, `undefined` not even the echo. */
const nothingGoesWrong = (answers: (request: Uint8Array) => Uint8Array | null | undefined) => {
    const sent: Uint8Array[] = [];
    let waiting: number[] = [];
    const transport: ByteTransport = {
        simulated: true,
        async write(bytes) {
            const request = parseDs2Frame(bytes).data!;
            sent.push(request);
            const answer = answers(request);
            if (answer !== undefined) waiting.push(...bytes, ...(answer ? buildDs2Frame(DME_DS2_ADDRESS, answer) : []));
        },
        async read(count) {
            if (waiting.length < count) throw new Error('timed out');
            return Uint8Array.from(waiting.splice(0, count));
        },
        async drain() { waiting = []; },
    };
    return { link: new Ds2Link(transport, { delay: async () => {} }), sent };
};

describe('what an answer is to a request', () => {
    let write: Uint8Array;
    let [segment, high, middle, low] = [0, 0, 0, 0];
    beforeAll(() => withSimulatedEcu(async () => {
        write = buildWriteTelegram(0xa00010, Uint8Array.of(1, 2, 3, 4));
        [segment, high, middle, low] = [write[1]!, write[2]!, write[3]!, write[4]!];
    }));

    it('knows a write by the place behind it', () => {
        expect(judged(write, Ds2Status.Ack, segment, high, middle, low + 4, 0, 0)).toBe('answer');
        expect(judged(write, Ds2Status.Ack, segment, high, middle, low, 0, 0)).toBe('unrelated');
        expect(judged(write, Ds2Status.Ack, segment, high, middle, low + 8, 0, 0)).toBe('unrelated');
    });

    it('does not take one of its own requests for an answer', () => {
        for (const command of Object.values(Command)) expect(judged(write, command, 0, 0, 0, 0, 0, 0)).toBe('unrelated');
        for (const status of [Ds2Status.Rejected, Ds2Status.ParameterError, Ds2Status.FunctionError, Ds2Status.Nak]) {
            expect(judged(write, status)).toBe('declined');
        }
    });
});

describe('the gate', () => {
    it('lets nothing out that is in neither list', async () => {
        const { link, sent } = nothingGoesWrong(() => Uint8Array.of(Ds2Status.Ack));
        for (const command of [0x05, 0x0b, 0x14, 0x9c]) {
            await withSimulatedEcu(() => expect(link.transceive(Uint8Array.of(command))).rejects.toMatchObject({ kind: 'refused-by-write-lock' }));
        }
        expect(sent).toEqual([]);
    });
});

describe('a read answered intact, but with something else', () => {
    it('is asked again only behind the answer to a marker', async () => {
        const read = buildReadTelegram(0, 0xa00000, 122);
        let wrong = true;
        const { link, sent } = nothingGoesWrong((request) => {
            const length = wrong ? 60 : request[5]!;
            wrong = false;
            return Uint8Array.of(Ds2Status.Ack, ...new Array<number>(length).fill(0));
        });
        await link.transceiveIdempotent(read, undefined, undefined, (answer) => {
            if (answer.data!.length !== 123) throw new Error('not the one asked for');
        });
        expect(sent.map((request) => request[5])).toEqual([122, markerFor([read])![5], 122]);
    });
});

describe('a read that may be tried once', () => {
    it('ends when its marker has no answer', async () => {
        const read = buildReadTelegram(0, 0xa00000, 122);
        const { link, sent } = nothingGoesWrong(() => null);
        for (let i = 0; i < 2; i++) await expect(link.transceiveIdempotent(read, 2000, 1, () => {})).rejects.toThrow(/no reply/);
        expect(sent).toHaveLength(2);
    });
});

describe('what comes after a line that stood still', () => {
    const read = (length: number) => buildReadTelegram(0, 0xa00000, length);

    it('is not handed over as an answer when it is one of the tool\'s own requests', async () => {
        const { link } = nothingGoesWrong(() => read(122));
        await expect(link.transceive(Uint8Array.of(Command.Ident))).rejects.toThrow(/own request came late/);
    });

    it('cannot be mistaken for the marker\'s answer: the marker has another length', async () => {
        const usual = markerFor([read(122)])![5]!;
        let still = true;
        const { link, sent } = nothingGoesWrong((request) => (still ? undefined : Uint8Array.of(Ds2Status.Ack, ...new Array<number>(request[5]!).fill(0))));
        await expect(link.transceiveIdempotent(read(usual), 2000, 1, () => {})).rejects.toThrow(/no reply/);
        still = false;
        await link.transceiveIdempotent(read(122), 2000, 5, () => {});
        expect(sent.map((request) => request[5])).toEqual([usual, markerFor([read(122), read(usual)])![5], 122]);
    });
});
