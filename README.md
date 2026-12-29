# MSS54HP CSL CONVERT /// BOOT

<!-- BEGIN:readme-switch — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
English | [日本語](README.ja.md)
<!-- END:readme-switch -->

<!-- readme: reviewed 0.1.0 -->

Reads the whole MSS54HP DME of a BMW E46 M3 over OBD and backs it up, and aims to convert a standard DME to CSL (program `0401`) over OBD alone, with no bench programmer. Writing to a real DME is locked in this build. A TSUNAGI///M tool in the MIGRATION category.

## Use it

<!-- BEGIN:readme-open — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
- ACW build (AGENTS Co-WORKS): <https://mss54hp-csl-convert-boot-preview.pages.dev/>
- Anyone can use it, free of charge, without signing in.
<!-- END:readme-open -->

- Runs on: Android (Chrome, WebUSB). On a PC or iOS only PRACTICE works; on Windows, opening the cable would take it away from INPA, Tool32 and ISTA.
- Needs: a K+DCAN cable with an FTDI chip, and a 13.5 V regulated supply. Ignition on, engine stopped.
- Without a sign-in: everything here except saving to your account. The files the app carries (BMW's SP-DATEN, the CSL bootloader, the community patch) come with a sign-in; without one, choose your own copies.
- No car at hand: PRACTICE runs the whole flow against a simulated DME.

## With your AI

<!-- BEGIN:readme-ai — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
- **Free MCP server (MIGRATION)**: your AI reads the files you give it and computes from them, on your own computer, with no sign-in: `npx -y matrix-tsunagi mcp migration`
- About MOROMI: [MESH](https://m3.tsunagi.app/en/mesh)
<!-- END:readme-ai -->

- The free server reads a DME backup you give it and compares two of them. It never prints the VIN or the identity record, and changes nothing. It runs this repository's own code.

## What it can do

Anyone, without a sign-in:

- **Identify the DME** (IDENT): the program number, which bootloader each processor carries and its CRC, and the DME's own self-check.
- **Back up the whole 1 MiB** (BACKUP), both processors, with the boot sectors and the service block (VIN, AIF, flash counter) that no distributed file has. Two passes are compared: about 27 minutes on a car. 24 bytes the firmware refuses to read out are not in it.
- **Verify a saved backup against the car**, whole, in one pass: about 14 minutes. It says whether the file is from this DME, and which sectors have been rewritten since.
- **See the whole job** (PLAN): the loader probe on each of the two processors, the two bootloaders, the program and the parameters. The next stage is read off the DME.
- **Choose what would be written**: one of the six CSL builds BMW shipped, the factory program or the community patch (verified against the factory file first), and what the car has fitted (MAP sensor, snorkel flap, camshafts).
- **Run all of it in PRACTICE**, to the end, including the ignition cycles - and the stage (RESTORE) that writes the first backup's calibration back when a conversion is stopped part-way.
- **Save** the backup and the log to files.

With MOROMI, signed in, also:

- **UPLOAD** a session (the backup and its log) to your account, and take it back out on another device (SYNC). A record of each failure is sent, so that a fault can be looked into.
- The files the app carries, kept on the device for a garage with no signal.

## Safety

- Writes to the car: nothing. `HARDWARE_WRITE_ENABLED` and `FAST_ENTRY_WRITE_ENABLED` are both `false` (`packages/dme-flash/src/writeLock.ts`). Every erase and write is refused before it is sent, whoever is signed in. No setting changes that.
- Cannot be undone: nothing in this build. In the conversion this tool aims at, writing the loader's magic is the point of no return. A loader that runs but cannot write hands the DME back to its own bootloader, and the app then removes the magic; a loader that does not run at all, or power lost while the bootloader is being rewritten, leaves only BDM.
- Stopping part-way: the loader probe and the bootloader replacement both begin by erasing a calibration, so a conversion that stops leaves it blank or holding what the loader left there. The app has a stage (RESTORE) that writes the first backup's calibration back. Before it erases anything it checks that the backup is this DME's, that the program is the same, and that the flash counter has room; if any one of those does not hold, it erases nothing. Once the MASTER bootloader has been replaced it cannot be used, and the only way on is to write the program. This stage is not proven on a car either.
- Not proven on a car: the bootloader replacement and the whole conversion. What was checked, and what was not: [safety review, 2026-12-28](docs/safety-review-2026-12-28.md), and before it [safety review](docs/safety-review-2026-10-06.md) and [verification on a PC](docs/offline-verification-2026-10-06.md).
- Keep the first backup you take. Use it entirely at your own risk; the app asks you to agree to that before it opens, signed in or not.
- PRACTICE simulates the DME, not the code: the same session, framing and refusals run. Its files are named `PRACTICE_NOT-A-CAR_…`.
- A person grants a new device, on the screen. The AI does not.

## How it works

- `packages/dme-flash`: the DS2 link, the region table, backups, the image builder, the bootloader replacement, the calibration restore, the write lock, and a CPU32 + Am29F400BB emulator that BMW's own stubs run on.
- `packages/mate`: a copy of TSUNAGI///Mate, the cable and the link of the TSUNAGI apps. It is not edited here.
- `packages/web`: one wizard (Vite + React). `App.tsx` derives the hub from state and has one write path; `copy.ts` holds every sentence in both languages, and `acwCopy.ts` the family's.
- `packages/web/src/ownerApi.ts`: the one way to the API. `functions/`: the gate (a copy of tsunagi-m3's, byte for byte), the files that are for owners only, and the API; every query is by owner.
- `tools/loader`: the probe and the replacement loader, in assembly. `tools/analysis`: the disassembly and independent checks.

Long stories, in Japanese unless marked: [what was measured, and why it does not write yet](docs/measured-facts.md), [the app: screens, the link, what was wrong and how it was fixed](docs/app-notes.md), [bootloader replacement](docs/bootloader-replacement.md), [the region map](docs/region-map.md), [the image layout](docs/image-layout.md), [the six CSL builds](docs/csl-variants.md), [MAP and flap](docs/variant-targets.md), [DTCs](docs/dtc-control.md), [the write process](docs/write-process.md), [FAST ENTRY](docs/fast-entry.md), [a BDM tool](docs/bdm-tool.md).

## Development

```bash
npm install
npm run hooks:install      # once: check-public-tree before each commit
npm run dev                # the screen only; no gate, no API
npm test
npm run typecheck          # the app, the tools and functions/
npm run lint
npm run test:ui            # the built app, walked by its buttons against the simulated DME
npm run gate:verify        # the gate is the canonical one
npm run check:public       # nothing that must stay out is tracked
npm run build              # M_VARIANT=preview for the ACW build
npm run gen:region-table   # regenerate the region table from a program file
```

With the gate, the API and D1, and what a missing sign-in changes: [docs/development.md](docs/development.md).

Not in this repository: BMW's SP-DATEN, the CSL bootloader, the Community Patch program and real DME dumps ([THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) §2). Tests that need them skip; a skip is not a pass.

## Release

<!-- BEGIN:readme-release — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
| Environment | Address | What it is |
|---|---|---|
| ACW | <https://mss54hp-csl-convert-boot-preview.pages.dev/> | The development branch |

Releases follow TSUNAGI///M's `tsunagi-m-release`.
<!-- END:readme-release -->

`npm run deploy` is the only way out, and refuses unless the gate, the public tree, the working tree, `origin/main` and the build are all what they should be (`scripts/deploy.mjs`).

## Privacy

Not signed in, the ACW build sends nothing: what you read and save stays on your device. It only fetches the app, checks for a new version and checks whether you are signed in; the page also loads its two typefaces from Google Fonts. Signed in, UPLOAD sends the backup (with the VIN, AIF and flash counter) and the log, and a record of each failure is sent by itself; both can be deleted in the app. The first screen says what, when and why, and nothing is sent before it is answered. The local-only build sends nothing. [Privacy policy](https://m3.tsunagi.app/en/privacy-policy#preview)

Kept on the device: the app itself and your answer to the first screen. On a device you have signed in on, also the files the app carries and records waiting to be sent. A backup is kept only as the file you save.

## License and credits

MIT ([LICENSE](LICENSE)), except the code ported from **karter16**'s [MSS54 DS2 Tool](https://github.com/karter16/MSS54-DS2-Tool-Public): it is in [one folder](packages/dme-flash/src/ported/ds2-tool/README.md) with its credit, and to use it in a project of your own, ask karter16. The SP-DATEN files and the CSL bootloader are BMW's, and the Community Patch is its authors'; none is in this repository, and the ACW build serves them to signed-in owners only ([THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)). The CPU32 work is checked against **karter16**'s CSL 0401 disassembly notes, and the DS2 flash implementation learned from [MSS54HP CSL CONVERT /// TUNER](https://github.com/mushitaro/mss54hp-csl-convert-tuner). The app's CREDITS names the work it is built on.
