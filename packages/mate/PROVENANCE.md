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
| `webUsbFtdiCable.ts` | Written for this package, on the WebUSB API. Listening for the browser's `disconnect` event, changing the speed without stopping to receive, forgiving the one line status after the chip was emptied, and sending no request for a latency the chip already has follow the WebUSB cable of an app of the same operator, which is that app's own work. |
| `ftdiChip.ts` | Numbers of the FTDI protocol, from the sources below. |
| `chooseCable.ts` | Written for this package. |
| `index.ts` | The list of exports. |
| `peer.ts` | Written for this package. The seam to a protocol: what a framing and a device have to say for the link to carry them. |
| `exchange.ts` | The steps of one exchange and of a repeated read, as two apps of the same operator take them on the vehicle today: the returned request first, the start of the answer checked before its length is trusted, pause then clearing between tries, a longer silence after a receiver fault, a count of its own for a busy device. That link was read and sorted function by function; these steps and their order are the operator's own work, found fault by fault on a vehicle. How a message is built and checked, what an answer means, and the preparation of a device are not here: they stay in the app and come in through `peer.ts`. `bench/sameAsToday.test.ts` runs both against one scripted line and compares every send, wait and clearing with its time. Written for this package: the books of requests that got no answer, the marker in front of a repeat, and reading what clearing threw away. The marker asked again after a silence behind a late answer (`OwnSteps.markAgainAfterMs`) came as a proposal from the work of carrying one of the apps onto this package; the limit on the wait for a quiet line was added here. The silence itself is the app's number, with its source. |
| `link.ts` | Written for this package: the queue, permission, preparation, reopening, holds, the keep-alive, write runs. |
| `gate.ts` | Written for this package: the app's decision before every send, and the permit for a write. |
| `linkError.ts` | Written for this package. |
| `meter.ts` | Written for this package: counts of answers, repeats, failures, reconnections and markers. |
| `exchangeTimes.ts` | Written for this package: one exchange taken into its parts. Which parts, and that nothing is allocated while it measures, follow the timing instrument of an app of the same operator, which is that app's own work. |
| `rota.ts` | Written for this package: which polled value is asked next. |
| `rounds.ts` | Written for this package: a list of requests asked round after round, each as often as the app said. That a request has a count of rounds, and that the first round holds everything, follow the way an app of the same operator thins out what it records, which is that app's own work and was read in that app's own notes. Which values are read, and how often, stay in the app. |
| `survey.ts` | Written for this package: finds a device's limit by asking, with reads. |
| `writeRun.ts` | Written for this package: the permit for a run that changes a device. No code was taken over. |

The steps in `exchange.ts` were taken from the link that the operator's apps use on a vehicle, and
that file was read for it. From the package around it nothing else was taken: not how a message is
built or checked, not the table of what a device's status means, not the preparation of a device,
not the decoding of values. Parts of that code are ports of the MSS54 DS2 Tool, and they stay in the
apps. Nothing in `src/` names a car, a device or a protocol; `scripts/check-boundary.mjs` checks
that. `bench/` holds the tests' made-up car and says at the top of each file which of its numbers
have a source and which are invented. The version before this one (0.3.0) had a core written without
opening that link; it is in the history, and its seam, its books of unanswered requests and its
tests were carried over.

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
| `exchange.ts`: no number of its own for the steps (`Steps`) | The app gives every wait and count and says where it is on record. `Steps` without a source are refused |
| `exchange.ts`: the choices of `OwnSteps` add no number | They say when the line is cleared and whether a pause of `Steps` is taken, for one kind of request. The choices are the ways an app of the same operator asks today for a value it reads once, a long read in pieces, and values it polls, as that app's own comparison describes them in words; its code was not read for this. The pauses an app gives with them need a source like `Steps` |
| `exchange.ts`: no time after which a request without an answer counts as over | A device's `forgetMs` gives one. Without it the request stays open until a marker's answer, a new connection, or the app closes it |
| `rounds.ts`: no count and no time of its own | `every` and `everyMs` come from the app with each request. After a round in which every read failed it gives the page one turn, of no length |
| `exchange.ts`: at most 256 open requests are remembered for a device | Chosen here. It bounds memory for a device that stays silent for hours; nothing waits on it |
| `exchange.ts`: a read gives up its wait for what must go first only after a try that got no answer at all | Chosen here, and it adds no number. One of the apps ran this package next to its link of today, which sends a stop at once while an answer is owed. Giving the wait up whenever an answer is owed made that comparison slower after answers that were cut short, so it is kept to a try that heard nothing |
| `exchange.ts`: a request of which nothing came back from the line is kept aside, not forgotten | Chosen here, and it adds no number. One of the apps made its simulated line stand still for a few seconds and found that the request had reached the device, and that its answer was later taken for the answer to an erase or a write. It is opened when the line shows that it carried something, and dropped when a later request with other bytes comes back right, because a line hands on what it carries in the order it carried it. The link the apps use today has no books and takes the late answer as well (`bench/stoodStill.test.ts`) |
| `exchange.ts`: a request that is sent once waits for the marker's answer while a request to the same device is kept aside | Chosen here, and it adds no number. One of the apps compared its simulated standstill with what it does today: after a failure it asks a read first and sends the one-time request only when that was answered. The made-up device shows the same (`bench/stoodStill.test.ts`). Not checked on a vehicle. |
| `exchange.ts`: behind a marker, as many messages are listened for as requests are open, and 5 more | Chosen here: the marker's own answer and a margin of 4. Each is waited for as long as the device's `answerMs` |
| `exchangeTimes.ts`: the gaps between arrivals are kept for 5 exchanges at the start and 5 in the middle, at most 300 gaps each | The counts of the stopwatch in an app of the same operator, which this one stands in for. They bound memory; nothing waits on them |
| `rota.ts`: an item that fails pauses for 250 ms, doubling | Chosen here |

The link has no timing of its own for a device. Answer time and rest come in with each `Peer`, and
the waits of a repeat with `Steps`, from whoever knows the device.

The line settings (baud rate, parity, output lines) are not decided here. The app passes them.
