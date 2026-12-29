import { afterEach, expect, it, vi } from 'vitest';
import { cableSupport, chooseCable, createCable } from './chooseCable.ts';

afterEach(() => vi.unstubAllGlobals());

const LINE = { baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1, dtr: false, rts: false } as const;

it('takes WebUSB on Android even though Web Serial is there', () => {
    vi.stubGlobal('navigator', { serial: {}, usb: {}, userAgent: 'x', userAgentData: { platform: 'Android' } });
    expect(chooseCable()).toBe('webusb-ftdi');
});

it('believes the structured platform over the user agent string', () => {
    vi.stubGlobal('navigator', { serial: {}, usb: {}, userAgent: 'android', userAgentData: { platform: 'Windows' } });
    expect(chooseCable()).toBe('web-serial');
});

it('answers null where no cable can be reached, also without a navigator', () => {
    vi.stubGlobal('navigator', { userAgent: 'iPhone' });
    expect(chooseCable()).toBeNull();
    vi.stubGlobal('navigator', undefined);
    expect(cableSupport()).toEqual({ webSerial: false, webUsb: false, android: false });
    expect(() => createCable(null, LINE)).toThrow(/cannot reach/);
});
