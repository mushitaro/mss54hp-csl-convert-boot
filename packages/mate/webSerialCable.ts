import { browserSerial, type SerialPortLike } from './browserSerial.ts';
import { asError, Inbox, quiet } from './inbox.ts';
import { CableError, type CableObserver, type CablePort, type LineSettings } from './port.ts';

export interface WebSerialCableOptions {
    /** Where the port comes from. The default is the browser's chooser; a simulator passes its own. */
    readonly requestPort?: () => Promise<SerialPortLike>;
    /**
     * Bytes the browser may hold for a page that is slow to read. The API's default of 255 is less
     * than 300 ms of traffic at 9600 baud, so a busy page can fall behind it. It adds no speed.
     */
    readonly bufferSize?: number;
}

/** A cable the operating system shows as a serial port, reached through Web Serial. */
export class WebSerialCable implements CablePort {
    readonly kind = 'web-serial';
    readonly keepsLineOnBaudChange = false;

    private readonly inbox = new Inbox();
    private readonly options: WebSerialCableOptions;
    private line: LineSettings;
    private port: SerialPortLike | null = null;
    private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    constructor(line: LineSettings, options: WebSerialCableOptions = {}) {
        this.line = line;
        this.options = options;
    }

    async connect(): Promise<void> {
        const port = await this.choosePort();
        try {
            await this.openPort(port);
        } catch (e) {
            // A port left half open would refuse the next attempt.
            await port.close().catch(() => {});
            throw e;
        }
        this.port = port;
    }

    async disconnect(): Promise<void> {
        const port = this.port;
        this.port = null;
        await this.releaseStreams();
        this.inbox.reset();
        // A cable that was pulled out cannot be closed, and there is nothing left to close.
        await port?.close().catch(() => {});
    }

    async send(bytes: Uint8Array): Promise<void> {
        if (!this.writer) throw notConnected();
        this.inbox.observer?.sendStarted?.(performance.now());
        try {
            await this.writer.write(bytes);
        } catch (e) {
            throw new CableError('send-failed', `Sending failed: ${asError(e).message}`, e);
        }
        this.inbox.observer?.sendFinished?.(performance.now());
    }

    take(count: number, timeoutMs: number): Promise<Uint8Array> {
        return this.inbox.take(count, timeoutMs);
    }

    endWait(): void {
        this.inbox.endWait();
    }

    get queued(): number {
        return this.inbox.queued;
    }

    discard(): Uint8Array {
        return this.inbox.discard();
    }

    get fault(): Error | null {
        return this.inbox.fault;
    }

    async resume(quietMs = 100): Promise<void> {
        const port = this.port;
        if (!port) throw notConnected();
        await this.releaseReader();
        await quiet(quietMs);
        // After a line error the browser offers a fresh stream. After the device has gone it offers none.
        if (!port.readable) {
            throw new CableError(
                'receive-failed',
                'The cable is gone. Unplug it, plug it in again, then reconnect.',
            );
        }
        this.inbox.reset();
        this.startReading(port.readable);
    }

    async reopen(): Promise<void> {
        const port = this.port;
        if (!port) throw notConnected();
        await this.releaseStreams();
        // Whatever is left of the old connection has to go before the port opens again.
        await port.close().catch(() => {});
        try {
            await this.openPort(port);
        } catch (e) {
            await port.close().catch(() => {});
            throw new CableError('not-connected', `The cable did not open again: ${asError(e).message}`, e);
        }
    }

    async changeBaudRate(baudRate: number): Promise<void> {
        const port = this.port;
        if (!port) throw notConnected();
        this.line = { ...this.line, baudRate };
        await this.releaseStreams();
        await port.close();
        await this.openPort(port);
    }

    observe(observer: CableObserver | null): void {
        this.inbox.observer = observer;
    }

    private async choosePort(): Promise<SerialPortLike> {
        if (this.options.requestPort) return this.options.requestPort();
        const serial = browserSerial();
        if (!serial) {
            throw new CableError(
                'unsupported-browser',
                'This browser has no Web Serial. Use Chrome or Edge on a computer.',
            );
        }
        return serial.requestPort();
    }

    private async openPort(port: SerialPortLike): Promise<void> {
        const { baudRate, dataBits, parity, stopBits, dtr, rts } = this.line;
        await port.open({ baudRate, dataBits, parity, stopBits, bufferSize: this.options.bufferSize ?? 4096 });
        // Set after every open, so that a close and open for a baud change ends in the same state.
        // Some cables and platforms refuse it, and they work without it.
        await port.setSignals?.({ dataTerminalReady: dtr, requestToSend: rts }).catch(() => {});
        if (!port.readable || !port.writable) {
            throw new CableError('not-connected', 'The port opened without its streams.');
        }
        this.inbox.reset();
        this.writer = port.writable.getWriter();
        this.startReading(port.readable);
    }

    private startReading(stream: ReadableStream<Uint8Array>): void {
        const reader = stream.getReader();
        this.reader = reader;
        void (async () => {
            try {
                for (;;) {
                    const { value, done } = await reader.read();
                    // A reader that was replaced must not write into its successor's inbox.
                    if (this.reader !== reader) return;
                    if (done) {
                        this.inbox.fail(new Error('The port closed'));
                        return;
                    }
                    this.inbox.push(value);
                }
            } catch (e) {
                if (this.reader === reader) this.inbox.fail(asError(e));
            }
        })();
    }

    private async releaseReader(): Promise<void> {
        const reader = this.reader;
        this.reader = null;
        // Whoever is still waiting can no longer be served.
        this.inbox.fail(new Error('Receiving was stopped'));
        if (!reader) return;
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }

    private async releaseStreams(): Promise<void> {
        await this.releaseReader();
        this.writer?.releaseLock();
        this.writer = null;
    }
}

function notConnected(): CableError {
    return new CableError('not-connected', 'The cable is not connected.');
}
