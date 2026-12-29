/**
 * Mate's cable with no cable behind it: what a simulated DME puts into `buffer` is there at once, and
 * what is not there will not come. So a wait for missing bytes ends immediately instead of taking its
 * time, which is what lets practice and the tests run a whole backup in seconds.
 */
import { CableError, type CablePort } from '../../mate/src/port.ts';

/** `buffer` is shared with the simulator's own `read` and `drain`; both change it in place. */
export function simulatedCable(write: (bytes: Uint8Array) => Promise<void>, buffer: number[]): CablePort {
    return {
        kind: 'webusb-ftdi',
        keepsLineOnBaudChange: true,
        connect: async () => {},
        disconnect: async () => {},
        send: write,
        take: async (count) => {
            if (buffer.length < count) {
                throw new CableError('timeout', `the simulated DME sent ${buffer.length} of ${count} byte(s)`);
            }
            return Uint8Array.from(buffer.splice(0, count));
        },
        get queued() { return buffer.length; },
        discard: () => { buffer.length = 0; },
        fault: null,
        resume: async () => { buffer.length = 0; },
        changeBaudRate: async () => { throw new CableError('unsupported-cable', 'a simulated line has one speed'); },
        observe: () => {},
    };
}
