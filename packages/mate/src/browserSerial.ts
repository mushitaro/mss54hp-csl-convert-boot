/**
 * The part of the Web Serial API this package calls (https://wicg.github.io/serial/).
 *
 * Exported types, not ambient globals: a package that widens `Navigator` collides with an app that
 * declares it too. The names end in `Like` because a simulated device satisfies them as well.
 */
export interface SerialPortLike {
    readonly readable: ReadableStream<Uint8Array> | null;
    readonly writable: WritableStream<Uint8Array> | null;
    open(options: {
        baudRate: number;
        dataBits?: 7 | 8;
        stopBits?: 1 | 2;
        parity?: 'none' | 'even' | 'odd';
        bufferSize?: number;
    }): Promise<void>;
    close(): Promise<void>;
    setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
}

export interface SerialLike {
    requestPort(): Promise<SerialPortLike>;
}

export function browserSerial(): SerialLike | undefined {
    return (globalThis as { navigator?: { serial?: SerialLike } }).navigator?.serial;
}
