/**
 * Where things are in the Free Identifiers sector, and the marker the DME wants before it is erased.
 *
 * Ported from karter16's MSS54 DS2 Tool (`DmeFlashCounter`, `Ds2ProgrammingSubsegment`). The boot
 * hand-over vector comes from the 0401 disassembly. What must survive an erase, and when one is
 * refused, are this project's own: `fastEntry.ts`.
 */
import type { Processor } from '../../imageLayout';

/**
 * DS2 base address of the sector on each processor.
 *
 * `(nibble << 20) | offset`, Free Identifiers being nibble 0 with the slave adding 8. The offset
 * within the sector is the same on both.
 */
export const SERVICE_BLOCK_DS2: Readonly<Record<Processor, number>> = {
    master: 0x000000,
    slave: 0x800000,
} as const;

/** Offsets inside the sector, from the reference implementation and the 0401 disassembly. */
export const ServiceBlock = {
    /** The flash counter: 256 bytes of 2-byte big-endian markers. */
    counterOffset: 0x800,
    counterLength: 256,
    /**
     * The boot-handoff vector, 0x84 into the counter block.
     *
     * `if (*aif_entry == 0xf500 || *aif_entry == 0xf5) { (*DAT_00004884)(); }` - consulted when the
     * counter's marker says a programming session is open. Lose it and the bootloader has nowhere
     * to jump. This is why the whole 256 bytes are preserved unconditionally rather than because
     * some map said they were non-blank.
     */
    bootHandoffVectorOffset: 0x884,
    /** Where the marker that permits this erase is written. */
    prepMarkerOffset: 0x900,
    /**
     * The identity record area, at full-image 0x5D50.
     *
     * Named for where it starts rather than for what it contains, because what it contains is a
     * structured record and not a 13-byte ASCII VIN: on a real capture this run holds packed
     * part-number and identity fields with only fragments of printable text. Community notes
     * describe it as "VIN at 0x5D50"; the bytes say the VIN is a field *within* a record there.
     * Nothing in this module depends on decoding it - see `serviceBlockMatches`.
     */
    identityOffset: 0x1d50,
    identityLength: 0x40,
    /** Known slots per processor. One programming session consumes one. */
    flashCounterSlots: 30,
} as const;

/**
 * `50 60 70 33` - the marker the DME wants at `prepMarkerOffset` before it will permit this erase.
 *
 * Not to be confused with ASCII `K16.` at the same offset, which prepares a counter *clear*. Same
 * address, different payload, different operation.
 *
 * Written only when those four bytes are still erased: a DME that has had fast entry run before
 * already carries it, and programming an already-programmed cell is what the verify byte rejects.
 */
export const FAST_ENTRY_PREP_MARKER = new Uint8Array([0x50, 0x60, 0x70, 0x33]);
