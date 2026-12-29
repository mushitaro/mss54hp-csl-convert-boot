# Ported from karter16's MSS54 DS2 Tool

The files in this folder are ports of **karter16**'s
[MSS54 DS2 Tool](https://github.com/karter16/MSS54-DS2-Tool-Public), reworked in TypeScript for the M tools.

- **Credit:** karter16.
- **Terms:** this folder is not covered by the MIT licence at the root of this repository. The tool's own
  terms are in [its repository](https://github.com/karter16/MSS54-DS2-Tool-Public/blob/main/License.md).
  To use these files in a project of your own, ask karter16.

Everything the app adds of its own stays outside: the cable, how it waits, retries and recovers, what may
be erased or written, the write lock, and the bootloader replacement. Code that comes from the tool goes in
here, with its credit.

| File | What it holds |
|---|---|
| `ds2.ts` | Frame and checksum, status bytes, command names |
| `seedKey.ts` | The login key |
| `programming.ts` | Names of the memory and programming segments, the check of a write's answer, the integrity report, the addresses that close and open recycling |
| `serviceBlock.ts` | Layout of the Free Identifiers sector (VIN, AIF, flash counter) and the prepare marker |
| `calibrationChecksum.ts` | Where the calibration checksums are and what they cover |

## Mixed files outside this folder

These are this project's own code with a step or a value that follows the tool, too interwoven to cut out
without changing how the link behaves. Where they follow it, a comment says so. The credit and the terms
above apply to those parts.

| File | What follows the tool |
|---|---|
| `packages/dme-flash/src/telegrams.ts` | The layout of some requests, and the baud change |
| `packages/dme-flash/src/regionMap.ts` | The largest write |
| `packages/dme-flash/src/transport.ts` | Timeouts, the number of retries, when the line is cleared and when it is recovered |
| `packages/dme-flash/src/webUsbFtdiTransport.ts` | Clearing and recovering as two calls, a baud change on the open handle |
| `packages/dme-flash/src/session.ts` | When it logs in, the steps of fast entry, which answers count as done |
| `packages/dme-flash/src/fastEntry.ts` | The method, and the refusals before the sector is erased |
| `packages/dme-flash/src/flashSequence.ts` | The address that opens an erase session, the order of a write |
| `packages/dme-flash/src/calibrationRestore.ts` | The order of a calibration write |
| `packages/dme-flash/src/backupPlan.ts` | Separate sizes for a read and a write |
| `packages/dme-flash/src/fullSpaceRead.ts` | Use of the linear segments |
| `packages/web/src/App.tsx` | Login first, then fast entry |

`npm run verify:ported` fails when a file here has no row or no credit, when a name defined here is defined
again outside, and when a file outside says it follows the tool without a row in the second table.
