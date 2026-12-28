; ============================================================================
;  BOOTLOADER REPLACEMENT LOADER  -  MSS54HP
; ============================================================================
;
;  Runs from the calibration sector (SA3) and rewrites the bootloader sector
;  (SA0) with an image staged alongside it. This is the only code in the
;  project that can permanently destroy an ECU, so every decision below is
;  written down with its reason.
;
;  ## Staged sector layout (see blLoader.ts, which builds it)
;
;      CPU $8000   this code
;      CPU $9000   the 16 KiB replacement bootloader image
;      CPU $FFFC   the magic 5AA556C9 that made the reset handler come here
;
;  ## Entry state, from 0x1BDE
;
;  The reset handler reaches this before it has configured anything, so every
;  register is at its power-on value whatever the RESET instruction does or
;  does not reset: interrupts masked, SRAM and TPURAM disabled, pins in their
;  reset functions, chip selects at reset values, A7 = 0, VBR = 0.
;
;  ## Order of operations, and why it is this order
;
;      1  set up the machine          (the same instructions as probe.s, which
;                                      proves them first: pins, chip selects,
;                                      RAM - see probe.s for why each is there)
;      2  copy the flash routines to RAM
;      3  move VBR to a RAM table     - SA0 is about to stop existing
;      4  CLEAR THE MAGIC             - disarm before anything destructive
;      5  validate staged image and master counter shape/capacity
;      6  erase SA0
;      7  program 16 KiB into SA0
;      8  verify, and retry from 6 on mismatch
;      9  master only: append/verify program marker, then clear old data marker
;     10  spin; the watchdog resets us into the new bootloader
;
;  Step 4 comes before step 5 deliberately. If the staged image were bad and
;  the magic were still set, the ECU would re-enter this loader on every
;  power-up forever - a brick with an intact bootloader, recoverable only by
;  BDM. Clearing the magic first means a refusal at step 5 leaves an ECU that
;  follows the resident diagnostic path in its existing programming mode.
;
;  And if step 4 itself fails, this does not reset into the same loop: it
;  hands over to the resident bootloader with the magic still set (`failopen`,
;  explained in probe.s). Nothing has been erased at that point.
;
;  From step 6 the ECU is committed: SA0 holds no reset vector until step 7
;  finishes, and the magic can no longer help because the magic check itself
;  lives in SA0. That window is irreducible. It is also short, needs no
;  communication. It is an unavoidable power-loss risk; PC execution does not
;  rule out other electrical, peripheral or flash-failure modes.
;
;  ## Why VBR must move (step 2)
;
;  The 68k exception vectors live at address 0, inside SA0. Once SA0 is
;  erased, ANY exception - bus error, address error, a level 7 interrupt,
;  which SR = $2700 does not mask - would fetch its vector from erased flash,
;  get $FFFFFFFF, and take a double bus fault. The CPU halts and the ECU is
;  gone. So before the erase, VBR points at a RAM table whose every entry is a
;  trampoline in RAM. Until the magic is confirmed cleared it leads to
;  `failopen`; from then on it is a halt loop. This avoids fetching an erased
;  exception vector, but does NOT restore SA0. An exception after erase can
;  still require BDM: the watchdog may reset into an incomplete bootloader.
;
;  Retrying from the exception was considered and left out. An exception here
;  means something is already wrong with the machine, and a retry would erase
;  SA0 again on the word of registers that can no longer be trusted.
; ============================================================================

; ---- RAM layout ------------------------------------------------------------
RAMBASE     equ     $00ffe000       ; SRAM array base, as the firmware sets it
VECTORS     equ     $00ffe000       ; 256 vectors x 4 bytes
RAMCODE     equ     $00ffe400       ; trampoline and flash routines, copied from flash
STACKTOP    equ     $00ffef00

; ---- flash layout ----------------------------------------------------------
SA0BASE     equ     $00000000       ; bootloader sector, 16 KiB
IMAGESRC    equ     $00009000       ; staged replacement image, in SA3
IMAGEWORDS  equ     $00002000       ; 16 KiB / 2
MAGICHI     equ     $0000fffc
MAGICLO     equ     $0000fffe
RESETVEC    equ     $00009004       ; the image's initial PC longword
EXPECTPC    equ     $00000200       ; every MSS54 bootloader starts here
IMAGECRC    equ     $0000d000       ; full 16 KiB CRC-16/ARC, then complement

WDOG        equ     $00fffa27
RETRIES     equ     3
; A program pulse is over in well under a millisecond and a sector erase in a
; few seconds, or the device says so on DQ5. These bounds are more than a
; second and more than a minute: they only expire when nothing is answering.
PROGPOLLS   equ     $00010000
ERASEPOLLS  equ     $00800000

; ============================================================================
start:
        move.w  #$2700,sr               ; first byte $46 - the gate at $8000
        move.b  #$bd,$00fffa21          ; longest watchdog timeout; the write is ours

; ---- 1. pins and chip selects, as the resident init has them ---------------
; The same instructions as resident 0x3F0-0x48E, in the same order, and the
; same ones probe.s runs. Left out: CSBARBT (its reset value 7 is what a
; production ECU ends up with) and the selects this never addresses.
        move.w  #$2fff,$00fffa44        ; CSPAR0: CS0 pin is a chip select
        move.w  #$020a,$00fffa46        ; CSPAR1
        move.w  #$0006,$00fffa4c        ; CSBAR0: base 0, 512K - the flash
        move.b  #$40,$00fffa41          ; PORTC
        move.b  #$c4,$00fffa11          ; PORTE0
        move.b  #$c4,$00fffa15          ; DDRE
        clr.b   $00fffa17               ; PEPAR: port E is I/O, no bus strobes
        move.b  #$19,$00fffa19          ; PORTF0
        move.b  #$11,$00fffa1d          ; DDRF
        clr.b   $00fffa1f               ; PFPAR: port F is I/O, no IRQ pins

; Flash work mode, as the resident dispatcher has it at 0x31E4 and 0x31EC.
; Without these a write strobes nothing: see probe.s.
        move.w  #$68f0,$00fffa4a        ; CSORBT: read only
        move.w  #$70f0,$00fffa4e        ; CSOR0:  write only

; ---- enable the SRAM array -------------------------------------------------
        move.l  #RAMBASE,$00fffb44      ; RAMBAH:RAMBAL
        clr.w   $00fffb40               ; RAMMCR: leave low-power stop
        lea     STACKTOP,a7

; ---- 2. copy the trampoline and the flash routines into RAM ----------------
; They must run from RAM: Am29F400B has no read-while-write, so during an
; erase or program an instruction fetch from flash returns status bits.
        lea     ramcode(pc),a0
        lea     RAMCODE,a1
        move.w  #(ramcode_end-ramcode)/2-1,d0
copy:   move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.w  (a0)+,(a1)+
        dbra    d0,copy

; ---- 3. build a RAM vector table and point VBR at it -----------------------
; Every vector goes to the trampoline in RAM. Until the magic is confirmed
; gone it leads to `failopen`; step 4 then turns it into a halt.
        lea     failopen(pc),a0
        move.l  a0,TRAMPTARGET

        lea     VECTORS,a0
        move.l  #RAMCODE,d0
        move.w  #255,d1
vecfill:
        move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.l  d0,(a0)+
        dbra    d1,vecfill

        lea     VECTORS,a0
        movec   a0,vbr

; ---- 4. disarm: clear the magic -------------------------------------------
; 5AA556C9 -> 00000000 only clears bits, so no erase is needed. From here a
; failure BEFORE the SA0 erase leaves the original bootloader intact.
        lea     MAGICHI,a1
        moveq   #0,d1
        jsr     PROGADDR_ONE
        tst.b   d0
        bne.w   failopen

        lea     MAGICLO,a1
        moveq   #0,d1
        jsr     PROGADDR_ONE
        tst.b   d0
        bne.w   failopen

; Read it back. The routine's own status says the device finished; this says
; what the array holds, and nothing destructive happens until it is zero.
        tst.w   MAGICHI
        bne.w   failopen
        tst.w   MAGICLO
        bne.w   failopen

; The magic is gone: a reset now boots a bootloader. From here an exception
; halts in RAM and the watchdog takes over.
        move.l  #HALTADDR,TRAMPTARGET

; ---- 5. sanity-check the staged image --------------------------------------
; The cheapest check that means something: a real MSS54 bootloader's reset
; vector has initial PC = $00000200. If the sector was not staged, or was
; staged wrong, this is $FFFFFFFF and we must not erase anything.
        move.l  RESETVEC,d0
        cmpi.l  #EXPECTPC,d0
        bne.w   giveup

; Master must leave the persistent mode ready for program erase. Data erase
; used to stage this loader left 00FF in the AIF counter. Reset does not clear
; it, so a subsequent program erase would return verify=8 without erasing.
; Validate the entire counter BEFORE touching SA0. Only the canonical data
; marker with at least eight free words is accepted. Slave keeps data mode;
; the master's next program erase makes both CPUs enter program mode.
validate_counter:
        moveq   #0,d5
        cmpi.w  #$4d4d,$00003ffc
        bne.w   mode_ready
        lea     $00004800,a3
        moveq   #54,d4
counter_scan:
        move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.w  (a3),d0
        cmpi.w  #$00ff,d0
        beq.w   counter_found
        tst.w   d0
        bne.w   giveup
        addq.l  #2,a3
        dbra    d4,counter_scan
        bra.w   giveup
counter_found:
        movea.l a3,a4
        addq.l  #2,a4
        movea.l a4,a0
counter_tail:
        move.b  #$55,WDOG
        move.b  #$aa,WDOG
        cmpi.w  #$ffff,(a0)+
        bne.w   giveup
        move.l  a0,d0
        cmpi.l  #$00004880,d0
        bcs.w   counter_tail
        moveq   #1,d5
mode_ready:

; ---- 6-8. erase, program, verify, retry ------------------------------------
        moveq   #RETRIES,d6

attempt:
; Recheck ALL staged bytes before every erase, including bytes outside BMW's
; built-in CRC range. The host writes IMAGECRC and its complement and verifies
; the entire staged sector before arming. Corruption here must not erase SA0.
        lea     IMAGESRC,a0
        bsr.w   image_crc
        cmp.w   IMAGECRC,d0
        bne.w   giveup
        eori.w  #$ffff,d0
        cmp.w   IMAGECRC+2,d0
        bne.w   giveup

        move.b  #$55,WDOG
        move.b  #$aa,WDOG

        lea     SA0BASE,a5
        jsr     ERASEADDR
        tst.b   d0
        bne.w   nextattempt

        lea     IMAGESRC,a0
        lea     SA0BASE,a1
        move.l  #IMAGEWORDS,d7
        jsr     PROGADDR
        tst.b   d0
        bne.w   nextattempt

; ---- verify: every word of SA0 must equal the staged image -----------------
; Both operands are flash reads with the device idle, so this is a real
; comparison and not a status read.
        lea     IMAGESRC,a0
        lea     SA0BASE,a1
        move.l  #IMAGEWORDS,d7
vloop:  move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.w  (a0)+,d1
        move.w  (a1)+,d2
        cmp.w   d2,d1
        bne.b   nextattempt
        subq.l  #1,d7
        bne.b   vloop

; Independent CRC over the programmed SA0, rather than equality alone: equal
; corruption of source and destination after staging must not report success.
        lea     SA0BASE,a0
        bsr.w   image_crc
        cmp.w   IMAGECRC,d0
        bne.b   nextattempt

; ---- 9. master only: hand the programming mode on ---------------------------
; Append FF00 and verify it BEFORE clearing the previous 00FF. No SA1 erase,
; no VIN/AIF-log rewrite, and no interval with only zero counter words. This
; uses the same persistent marker values as resident 2D16/2E0C. Interrupted
; NOR programming is still a hardware risk, including a partial old marker.
        tst.b   d5
        beq.w   done
        movea.l a4,a1
        move.w  #$ff00,d1
        jsr     PROGADDR_ONE
        tst.b   d0
        bne.w   giveup
        cmpi.w  #$ff00,(a4)
        bne.w   giveup
; Clear the old marker in two monotonic steps. A partial FF -> 0F can
; only leave a low nibble F; a partial 0F -> 00 cannot produce 00F5.
; Thus this handoff cannot accidentally select the reset handler's 00F5
; special-entry branch even when a word program only clears some bits.
        movea.l a3,a1
        move.w  #$000f,d1
        jsr     PROGADDR_ONE
        tst.b   d0
        bne.w   giveup
        cmpi.w  #$000f,(a3)
        bne.w   giveup
        movea.l a3,a1
        moveq   #0,d1
        jsr     PROGADDR_ONE
        tst.b   d0
        bne.w   giveup
        tst.w   (a3)
        bne.w   giveup

; ---- 10. success -----------------------------------------------------------
; Stop servicing the watchdog. It resets the CPU; the reset handler now runs
; the NEW bootloader, finds no magic, and enters resident diagnostics. The master
; remains in program mode until the subsequent program/calibration sequence. Leaving by watchdog
; rather than by RESET+JMP means we depend on nothing else being correct.
done:   bra.b   done

nextattempt:
        subq.l  #1,d6
        bne.w   attempt

; Out of retries, or refused before touching anything. If we got here before
; step 6 the ECU is fine; if after, it needs BDM either way, and spinning is
; no worse than resetting into an invalid SA0.
giveup: bra.b   giveup

; ============================================================================
;  The way out when the magic could not be cleared. Nothing has been erased.
;  The same routine as probe.s, where it is explained; `giveup` is its fallback
;  when the resident code is not the code this was written against.
; ============================================================================
failopen:
        move.w  #$2700,sr
        clr.w   $00fffa4e               ; CSOR0 back to its reset value: never asserts
        move.w  #$7b70,$00fffa4a        ; CSORBT back to its reset value
        clr.w   $00fffb02               ; TRAMTST and CREG: 0x1BDE set them on the way
        clr.w   $00fffa38               ; here; the resident code never runs with them set

        cmpi.w  #$267c,$00000204        ; movea.l #imm,a3
        bne.w   giveup
        cmpi.l  #$0cb95aa5,$0000024a    ; cmpi.l #$5aa556c9,$fffc.l
        bne.w   giveup
        cmpi.l  #$56c90000,$0000024e
        bne.w   giveup
        cmpi.l  #$fffc6606,$00000252    ; bne.b $25c
        bne.w   giveup
        cmpi.l  #$4eb90000,$00000256    ; jsr $1bde.l
        bne.w   giveup
        cmpi.l  #$1bde41f9,$0000025a    ; lea $ffe500.l,a0
        bne.w   giveup
        cmpi.l  #$00ffe500,$0000025e
        bne.w   giveup
        cmpi.l  #$2e484e60,$00000262    ; movea.l a0,a7 / move a0,usp
        bne.w   giveup
        cmpi.l  #$33fcc046,$00000266    ; move.w #$c046,SIMCR
        bne.w   giveup

        moveq   #0,d0
        movec   d0,vbr                  ; as the reset handler leaves it at 0x20C
        movea.l d0,a7
        movea.l $00000206,a3
        jmp     $0000025c

; CRC-16/ARC: init 0, reflected polynomial A001, no final XOR.
; A0 = 16 KiB to check; D0 = CRC. Clobbers D1/D2/D7, preserves retry count D6.
image_crc:
        moveq   #0,d0
        move.w  #$3fff,d7
crcbyte:
        move.b  #$55,WDOG
        move.b  #$aa,WDOG
        moveq   #0,d1
        move.b  (a0)+,d1
        eor.w   d1,d0
        moveq   #7,d2
crcbit:
        lsr.w   #1,d0
        bcc.b   crcnoxor
        eori.w  #$a001,d0
crcnoxor:
        dbra    d2,crcbit
        dbra    d7,crcbyte
        rts

; ============================================================================
;  RAM-resident code. Everything between ramcode and ramcode_end is copied to
;  RAMCODE before use.
; ============================================================================
ramcode:
; ---- where every exception vector points -----------------------------------
; The JMP's operand is filled in at run time: `failopen` until the magic is
; gone, then the halt that follows it.
tramp:  move.w  #$2700,sr
        jmp     $00000000
tramp_end:
halt:   bra.b   halt

; ---- erase one sector ------------------------------------------------------
; Entry: A5 = an address inside the sector.  Exit: D0 = 0 on success.
; Mirrors BMW's flash_erase_sector (master $35DA), including the DQ7 re-read
; after DQ5 and servicing the watchdog inside the poll loop. The bound is ours:
; a device that never answers shows neither DQ7 nor DQ5.
erase_stub:
        move.w  #$f0,(a5)
        move.l  #ERASEPOLLS,d4
        move.w  #$aa,$0000aaaa
        move.w  #$55,$5554.w
        move.w  #$80,$0000aaaa
        move.w  #$aa,$0000aaaa
        move.w  #$55,$5554.w
        move.w  #$30,(a5)
epoll:  move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.w  (a5),d2
        tst.b   d2
        bmi.b   edone
        andi.w  #$20,d2
        bne.b   elate
        subq.l  #1,d4
        bne.b   epoll
        bra.b   ebad                    ; nothing answered at all
elate:  move.w  (a5),d2
        tst.b   d2
        bmi.b   edone
ebad:   moveq   #6,d0
        move.w  #$f0,(a5)
        rts
edone:  moveq   #0,d0
        rts

; ---- program a block -------------------------------------------------------
; Entry: A0 = source (flash), A1 = destination (flash), D7 = word count.
; Exit:  D0 = 0 on success.
;
; The whole loop lives in RAM. The source is read from flash between program
; pulses, when the device is back in read-array mode - never while it is busy.
prog_stub:
pnext:  move.w  (a0)+,d1                ; source word; device idle here
ponew:  move.w  #$f0,(a1)               ; read-array
        move.l  #PROGPOLLS,d4
        move.w  #$aa,$0000aaaa
        move.w  #$55,$5554.w
        move.w  #$a0,$0000aaaa
        move.w  d1,(a1)                 ; data cycle; device now busy
ppoll:  move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.w  (a1),d2
        move.w  d2,d3
        eor.w   d1,d2
        andi.w  #$80,d2                 ; DQ7 matches?
        beq.b   pok
        andi.w  #$20,d3                 ; DQ5 timeout?
        bne.b   plate
        subq.l  #1,d4
        bne.b   ppoll
        bra.b   pbad                    ; nothing answered at all
plate:  move.w  (a1),d2                 ; DQ7 must be re-read after DQ5
        eor.w   d1,d2
        andi.w  #$80,d2
        beq.b   pok
pbad:   moveq   #6,d0
        move.w  #$f0,(a1)
        rts
pok:    addq.l  #2,a1
        subq.l  #1,d7
        bne.b   pnext
        moveq   #0,d0
        rts

; ---- program a single word -------------------------------------------------
; A second entry point into the same loop, for clearing the magic.
; Entry: A1 = address, D1 = data. It sits INSIDE the copied block so that the
; one copy loop carries both entry points, and its branch is PC-relative so it
; works unchanged at its RAM address.
prog_one:
        moveq   #1,d7
        bra.b   ponew
ramcode_end:

; Resolved after the labels above exist. equ is evaluated where it appears, so
; these lines have to follow the labels rather than precede them.
TRAMPTARGET  equ RAMCODE+tramp_end-ramcode-4
HALTADDR     equ RAMCODE+halt-ramcode
ERASEADDR    equ RAMCODE+erase_stub-ramcode
PROGADDR     equ RAMCODE+prog_stub-ramcode
PROGADDR_ONE equ RAMCODE+prog_one-ramcode
