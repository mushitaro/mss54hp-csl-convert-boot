# Where this code comes from

This package holds the cable and nothing else. The vehicle protocol (DS2 frames, login, decoding) is
not here. Parts of that code in the TSUNAGI apps are ports of karter16's MSS54 DS2 Tool, and they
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

The line settings (baud rate, parity, output lines) are not decided here. The app passes them.
