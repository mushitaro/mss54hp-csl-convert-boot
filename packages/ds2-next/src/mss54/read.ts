import type { NumberedAddress } from '../ds2/bytes.ts';
import { ask, askIdentity, readMemory, type PieceOption } from '../ds2/read.ts';
import { request } from '../ds2/requests.ts';
import { lastEntry, USER_INFO_ENTRY_BYTES, type UserInfo } from '../ds2/user-info.ts';
import type { Talk } from '../peer.ts';
import {
    readChecksums, readIdentity, readMakerAddresses, readSystemAddresses,
    type Checksums, type Identity, type MakerAddresses, type SystemAddresses,
} from './answers.ts';
import { readFaultEntries, readFaultHead, type FaultEntry, type FaultMemory } from './faults.ts';
import { MSS54_SLOW_MS } from './peer.ts';
import {
    PROGRAM_REFERENCE_BYTES, readDataReference, readHardwareReference, readProgramBackup, readProgramReference,
    SHORT_REFERENCE_BYTES,
    type DataReference, type HardwareReference, type ProgramBackup, type ProgramReference,
} from './references.ts';
import { readUserInfoEntry, type UserInfoEntry } from './user-info.ts';

export type { CheckedArea, Checksums, Identity, MakerAddresses, SystemAddresses } from './answers.ts';
export type { FaultEntry, FaultMemory, FaultSet } from './faults.ts';
export type { DataReference, HardwareReference, ProgramBackup, ProgramReference } from './references.ts';
export type { UserInfoEntry } from './user-info.ts';

export const identity = async (talk: Talk): Promise<Identity> => readIdentity(await askIdentity(talk));

export const systemAddresses = async (talk: Talk): Promise<SystemAddresses> =>
    readSystemAddresses(await ask(talk, request.systemAddresses()));

export const makerAddresses = async (talk: Talk): Promise<MakerAddresses> =>
    readMakerAddresses(await ask(talk, request.makerAddresses()));

export const checksums = async (talk: Talk): Promise<Checksums> =>
    readChecksums(await ask(talk, request.checksums(), { answerMs: MSS54_SLOW_MS }));

/** The data bytes as they come. Turning them into values needs BMW's tables. */
export const liveBlock = (talk: Talk, block: number): Promise<Uint8Array> => ask(talk, request.liveBlock(block));

/**
 * How much to ask for at once. One car sent this much in 5,380 reads and missed none. Another DME may take less,
 * so a caller can ask for smaller pieces.
 */
const PIECE = 122;
const USER_INFO_SEGMENT = 0x00;
const REFERENCE_SEGMENT = 0x00;

export const memory = (
    talk: Talk, segment: number, address: number, count: number, { mostAtOnce = PIECE }: PieceOption = {},
): Promise<Uint8Array> => readMemory(talk, { segment, address, count, piece: mostAtOnce });

// `memory` gives exactly the bytes asked for or fails, so nothing is read from a short answer, as BMW's jobs do.
const reference = async <T>(
    talk: Talk, { address }: NumberedAddress, count: number, read: (bytes: Uint8Array) => T, options?: PieceOption,
): Promise<T> => read(await memory(talk, REFERENCE_SEGMENT, address, count, options));

export const programReference = (talk: Talk, at: SystemAddresses, options?: PieceOption): Promise<ProgramReference> =>
    reference(talk, at.programReference, PROGRAM_REFERENCE_BYTES, readProgramReference, options);
export const programIdBackup = (talk: Talk, at: SystemAddresses, options?: PieceOption): Promise<ProgramBackup> =>
    reference(talk, at.programIdBackup, PROGRAM_REFERENCE_BYTES, readProgramBackup, options);
export const dataReference = (talk: Talk, at: SystemAddresses, options?: PieceOption): Promise<DataReference> =>
    reference(talk, at.dataReference, SHORT_REFERENCE_BYTES, readDataReference, options);
export const hardwareReference = (talk: Talk, at: SystemAddresses, options?: PieceOption): Promise<HardwareReference> =>
    reference(talk, at.hardwareReference, SHORT_REFERENCE_BYTES, readHardwareReference, options);

export const userInfo = (
    talk: Talk, { userInfo: first }: SystemAddresses, options?: PieceOption,
): Promise<UserInfo<UserInfoEntry>> =>
    lastEntry(async (index) => readUserInfoEntry(
        await memory(talk, USER_INFO_SEGMENT, first.address + index * USER_INFO_ENTRY_BYTES, USER_INFO_ENTRY_BYTES, options)));

export async function faults(talk: Talk): Promise<FaultMemory> {
    const { count, ...hours } = readFaultHead(await ask(talk, request.faults(0)));
    const entries: FaultEntry[] = [];
    while (entries.length < count) {
        entries.push(...readFaultEntries(await ask(talk, request.faults(entries.length + 1)), hours.hoursNow));
    }
    return { ...hours, entries: entries.slice(0, count) }; // BMW's job stops at the count, too
}
