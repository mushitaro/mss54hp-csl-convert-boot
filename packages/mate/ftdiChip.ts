/**
 * The control requests an FTDI UART chip takes over USB, as numbers.
 *
 * Sources: FTDI application note AN232B-05 (baud rate divisors) and the public descriptions of the
 * protocol in the Linux `ftdi_sio` driver header and libftdi. Facts only; no code is taken from them.
 */
import type { LineSettings } from './port.ts';

export const FTDI_VENDOR_ID = 0x0403;

export const FtdiRequest = {
    RESET: 0x00,
    MODEM_CONTROL: 0x01,
    FLOW_CONTROL: 0x02,
    BAUD_RATE: 0x03,
    DATA_FORMAT: 0x04,
    LATENCY_TIMER: 0x09,
} as const;

/**
 * Values of RESET. libftdi up to 1.4 had the two purges the wrong way round, seen from the host; 2
 * is the one that empties what the chip has received.
 */
export const FtdiReset = { CHIP: 0, RECEIVED: 2 } as const;

/** Port number of a single-channel chip, sent as `wIndex`. */
export const FTDI_PORT = 1;

/**
 * The AM, BM and R families divide a 3 MHz clock as computed below. The H and X families count
 * from another clock, so the same number would give another baud rate without any error.
 */
export function usesThreeMegahertzClock(deviceVersionMajor: number): boolean {
    return deviceVersionMajor === 2 || deviceVersionMajor === 4 || deviceVersionMajor === 6;
}

/** Codes for a fractional part of 0/8 to 7/8. */
const EIGHTHS = [0, 3, 2, 4, 1, 5, 6, 7] as const;

/**
 * The divisor for a baud rate as `wValue` and `wIndex`, or null when the chip cannot hit it exactly.
 *
 * Exact rates only. A rate that is a little off can still work on a bench and fail on a car.
 */
export function baudDivisor(baudRate: number): { value: number; index: number } | null {
    const eighths = (3_000_000 * 8) / baudRate;
    const whole = eighths / 8;
    if (!Number.isInteger(eighths) || whole < 2 || whole >= 0x4000) return null;
    const code = EIGHTHS[eighths % 8]!;
    const encoded = Math.floor(whole) + code * 0x4000;
    return { value: encoded & 0xffff, index: encoded >>> 16 };
}

export function dataFormat(line: LineSettings): number {
    const parity = { none: 0, odd: 1, even: 2 }[line.parity];
    const stop = line.stopBits === 1 ? 0 : 2;
    return line.dataBits | (parity << 8) | (stop << 11);
}

/** The low byte holds the levels of DTR and RTS; the high byte says that both are to be set. */
export function modemControl(line: LineSettings): number {
    return 0x0300 | (line.dtr ? 1 : 0) | (line.rts ? 2 : 0);
}

/** Every USB packet from the chip starts with two status bytes; this reads the second one. */
export function lineFault(status: number): Error | null {
    // A break also shows up as a framing error, so it is asked first.
    if (status & 0x10) return named('BreakError', 'Break received');
    if (status & 0x08) return named('FramingError', 'Framing error');
    if (status & 0x04) return named('ParityError', 'Parity error');
    if (status & 0x02) return named('BufferOverrunError', 'The chip received more than it could hold');
    return null;
}

/** The names are the ones Web Serial uses, so an app does not have to ask which port it holds. */
function named(name: string, message: string): Error {
    const error = new Error(message);
    error.name = name;
    return error;
}
