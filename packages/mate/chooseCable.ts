import { browserSerial } from './browserSerial.ts';
import { browserUsb } from './browserUsb.ts';
import { CableError, type BuiltInCableKind, type CablePort, type LineSettings } from './port.ts';
import { WebSerialCable } from './webSerialCable.ts';
import { WebUsbFtdiCable } from './webUsbFtdiCable.ts';

export interface CableSupport {
    readonly webSerial: boolean;
    readonly webUsb: boolean;
    readonly android: boolean;
}

export function cableSupport(): CableSupport {
    return { webSerial: browserSerial() !== undefined, webUsb: browserUsb() !== undefined, android: onAndroid() };
}

/**
 * Which way this browser can reach a USB cable, or null when it cannot. Apps that also work on
 * files should treat null as an answer, not as an error.
 *
 * Android is asked by name. Chrome there has Web Serial too, but it lists only Bluetooth ports, and
 * nothing in the API says so: the driver would see an empty chooser.
 */
export function chooseCable(support: CableSupport = cableSupport()): BuiltInCableKind | null {
    if (support.android) return support.webUsb ? 'webusb-ftdi' : null;
    return support.webSerial ? 'web-serial' : null;
}

export function createCable(kind: BuiltInCableKind | null, line: LineSettings): CablePort {
    switch (kind) {
        case 'web-serial':
            return new WebSerialCable(line);
        case 'webusb-ftdi':
            return new WebUsbFtdiCable(line);
        case null:
            throw new CableError(
                'unsupported-browser',
                'This browser cannot reach a USB cable. Use Chrome or Edge on a computer, or Chrome for Android.',
            );
    }
}

function onAndroid(): boolean {
    const { navigator } = globalThis as { navigator?: { userAgent?: string; userAgentData?: { platform?: string } } };
    // The structured answer first; the user agent string can carry any word.
    const platform = navigator?.userAgentData?.platform;
    return platform ? platform === 'Android' : /android/i.test(navigator?.userAgent ?? '');
}
