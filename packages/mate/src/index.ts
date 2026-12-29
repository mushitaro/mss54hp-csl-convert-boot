export { CableError } from './port.ts';
export type { CableErrorCode, CableKind, CableObserver, CablePort, LineSettings } from './port.ts';
export { WebSerialCable, type WebSerialCableOptions } from './webSerialCable.ts';
export { WebUsbFtdiCable, type WebUsbFtdiCableOptions } from './webUsbFtdiCable.ts';
export { FTDI_VENDOR_ID } from './ftdiChip.ts';
export { cableSupport, chooseCable, createCable, type CableSupport } from './chooseCable.ts';
export type { SerialLike, SerialPortLike } from './browserSerial.ts';
export type { UsbDeviceLike, UsbInterfaceLike, UsbLike, UsbStatus } from './browserUsb.ts';
