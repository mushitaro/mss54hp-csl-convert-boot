/** The part of the WebUSB API this package calls (https://wicg.github.io/webusb/). */
export interface UsbDeviceLike {
    readonly vendorId: number;
    /** Major number of `bcdDevice`. FTDI uses it to tell its chip families apart. */
    readonly deviceVersionMajor: number;
    readonly opened: boolean;
    readonly configuration?: { interfaces: UsbInterfaceLike[] } | null;
    open(): Promise<void>;
    close(): Promise<void>;
    selectConfiguration(value: number): Promise<void>;
    claimInterface(interfaceNumber: number): Promise<void>;
    releaseInterface(interfaceNumber: number): Promise<void>;
    clearHalt(direction: 'in' | 'out', endpointNumber: number): Promise<void>;
    controlTransferOut(setup: {
        requestType: 'standard' | 'class' | 'vendor';
        recipient: 'device' | 'interface' | 'endpoint' | 'other';
        request: number;
        value: number;
        index: number;
    }): Promise<{ status?: UsbStatus }>;
    transferIn(endpointNumber: number, length: number): Promise<{ data?: DataView; status?: UsbStatus }>;
    transferOut(
        endpointNumber: number,
        data: ArrayBufferView | ArrayBufferLike,
    ): Promise<{ status?: UsbStatus }>;
}

export type UsbStatus = 'ok' | 'stall' | 'babble';

export interface UsbInterfaceLike {
    interfaceNumber: number;
    alternate: {
        endpoints: {
            endpointNumber: number;
            direction: 'in' | 'out';
            type: 'bulk' | 'interrupt' | 'isochronous';
            packetSize: number;
        }[];
    };
}

export interface UsbLike {
    getDevices(): Promise<UsbDeviceLike[]>;
    requestDevice(options: { filters: { vendorId?: number }[] }): Promise<UsbDeviceLike>;
    /** The browser says here that a device left the bus. Absent on a stand-in that has no events. */
    addEventListener?(type: 'disconnect', listener: (event: { device: UsbDeviceLike }) => void): void;
    removeEventListener?(type: 'disconnect', listener: (event: { device: UsbDeviceLike }) => void): void;
}

export function browserUsb(): UsbLike | undefined {
    return (globalThis as { navigator?: { usb?: UsbLike } }).navigator?.usb;
}
