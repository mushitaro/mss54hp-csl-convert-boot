// The cable: bytes in, bytes out.
export { CableError } from './port.ts';
export type { BuiltInCableKind, CableErrorCode, CableKind, CableObserver, CablePort, LineSettings } from './port.ts';
export { WebSerialCable, type WebSerialCableOptions } from './webSerialCable.ts';
export { WebUsbFtdiCable, type WebUsbFtdiCableOptions } from './webUsbFtdiCable.ts';
export { FTDI_VENDOR_ID } from './ftdiChip.ts';
export { cableSupport, chooseCable, createCable, type CableSupport } from './chooseCable.ts';
export type { SerialLike, SerialPortLike } from './browserSerial.ts';
export type { UsbDeviceLike, UsbInterfaceLike, UsbLike, UsbStatus } from './browserUsb.ts';

// The seam: what a protocol hands to the link.
export type { Frame, FrameStep, Framing, Judgement, OwnSteps, Peer, ReadOptions, Talk, Timing } from './peer.ts';
export { readAhead } from './peer.ts';
// The types of a write run. What starts one is not exported here: see `writeRun.ts`.
export type { Sent, UnknownReason, WriteRun, WriteTalk } from './peer.ts';
export type { WriteRunPermit } from './writeRun.ts';

// The link: time, order, repeats, recovery, permission.
export { Link, type AtOnceOptions, type Hold, type LinkEvent, type LinkOptions, type SentAhead, type WriteOptions } from './link.ts';
export type { Steps } from './exchange.ts';
export { LinkError, type LinkErrorCode, type Outcome, type Returned } from './linkError.ts';
export { permitWrite, type Gate, type WritePermit } from './gate.ts';
export type { LinkStatistics } from './meter.ts';
export type { ExchangeTimesReport, Spread, TimeParts, TimesSummary } from './exchangeTimes.ts';
export { Rota, type RotaOptions, type Watched } from './rota.ts';
export { Rounds, type Asked, type Round, type RoundItem, type RoundsOptions } from './rounds.ts';
export { largestThatWorks } from './survey.ts';
