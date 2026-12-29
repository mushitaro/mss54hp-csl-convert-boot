# Where this code comes from

This package holds the cable and the link on top of it: one exchange at a time, with its timing,
repeats and recovery. The vehicle protocol (DS2 frames, login, decoding) is not here. Parts of that code in the TSUNAGI apps are ports of karter16's MSS54 DS2 Tool, and they
stay in the apps, where the notices name them. `scripts/check-boundary.mjs` keeps them out.

## Files

| File | Origin |
|---|---|
| `port.ts` | Written for this package. The members follow what an app needs from Web Serial and WebUSB. |
| `inbox.ts` | Written for this package. |
| `browserSerial.ts` | The parts of the Web Serial specification that are called here. |
| `browserUsb.ts` | The parts of the WebUSB specification that are called here. |
| `webSerialCable.ts` | Written for this package, on the Web Serial API. |
| `webUsbFtdiCable.ts` | Written for this package, on the WebUSB API. |
| `ftdiChip.ts` | Numbers of the FTDI protocol, from the sources below. |
| `chooseCable.ts` | Written for this package. |
| `index.ts` | The list of exports. |
| `peer.ts` | Written for this package. The seam to a protocol: what a framing and a device have to say for the link to carry them. |
| `wire.ts` | Written for this package: one request and its answer. |
| `link.ts` | Written for this package: the queue, repeats, reopening, holds, the keep-alive. |
| `gate.ts` | Written for this package: the app's decision before every send, and the permit for a write. |
| `linkError.ts` | Written for this package. |
| `pace.ts` | Written for this package: how the rest between reads is shortened and lengthened. |
| `meter.ts` | Written for this package: where the time goes. |
| `rota.ts` | Written for this package: which polled value is asked next. |
| `survey.ts` | Written for this package: finds a device's limit by asking, with reads. |
| `writeRun.ts` | Written for this package: the permit for a run that changes a device. No code was taken over. |

The link was written independently: without opening the apps' protocol packages, the MSS54 DS2 Tool,
or anything derived from them. What it rests on: this repository, a specification written from BMW's
diagnosis files (for the made-up car in `bench/`, and for what a write run has to guarantee), and
the public documents named below. Nothing in `src/` names a car, a device or a protocol;
`scripts/check-boundary.mjs` checks that. `bench/` holds the tests' made-up car and says at the top
of each file which of its numbers have a source and which are invented.

"Written for this package" does not mean written without knowing earlier code. TSUNAGI's apps already
had their own transports for the same two browser APIs, and what they taught was used here: how
Android behaves, that every USB packet carries status bytes, that a fault must wake a waiting caller.
The interface of those transports said that it followed the one in the MSS54 DS2 Tool. That interface
was not carried over; this one was designed again.

## Numbers

| Number | Source |
|---|---|
| FTDI requests, data format, output lines, line status | Linux `ftdi_sio` header, libftdi |
| Baud rate divisors | FTDI AN232B-05, computed in `baudDivisor` |
| Reset value 2 empties the received bytes | libftdi 1.5 change notes |
| Latency timer 16 ms | The chip's default |
| Receive buffer 4096 bytes | Web Serial's default of 255 is under 300 ms of traffic at 9600 baud |
| `pace.ts`: shorten by a quarter after 8 clean exchanges, give up a rest after 2 lost answers (a recorded rest gives way to the documented one at once), forgive after 64 | Chosen here. Not measured on a car; `bench/speed.test.ts` shows what they do on the model |
| `wire.ts`: a timer more than 20 ms late counts as a stalled page; a wire that talks for 3 s counts as disturbed | Chosen here |
| `rota.ts`: an item that fails pauses for 250 ms, doubling | Chosen here |

The link has no timing of its own for a device. Answer time, silence between bytes and rest come in
with each `Peer`, from whoever knows the device.

The line settings (baud rate, parity, output lines) are not decided here. The app passes them.
