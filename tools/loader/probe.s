; ============================================================================
;  PROBE LOADER  -  MSS54HP bootloader replacement, step one
; ============================================================================
;
;  This is the FIRST piece of code that will ever be armed on a real DME, and
;  it deliberately does not touch the bootloader.
;
;  ## Why a probe exists at all
;
;  The only way to run any loader is to program the magic word 5AA556C9 into
;  flash 0xFFFC. From that moment the reset handler at 0x24A jumps to 0x8000
;  on every power-up, before the SIM, the stack or the K-line come up. If the
;  loader is defective, the ECU can never be reached over OBD again - with the
;  bootloader still perfectly intact. So there is no such thing as a safe
;  rehearsal: the first arming IS the first execution.
;
;  Therefore the first thing ever armed should be the smallest program that
;  proves the machine setup works, and its first successful flash operation
;  should be to DISARM itself.
;
;  ## What it does
;
;      set up the machine exactly as replace.s does (pins, chip selects, RAM)
;      route every exception to a way out
;      copy a programming stub into RAM
;      program 0000 0000 over the magic at 0xFFFC   <- disarms the ECU
;      read it back and confirm
;      REHEARSE: stay here as long as a replacement would, leaving a mark in
;                flash after every pass
;      stop servicing the watchdog and spin
;
;  The watchdog then resets the CPU, the reset handler finds no magic, and the
;  ECU boots normally.
;
;  ## If the magic cannot be cleared: hand over, do not loop
;
;  A loader that cannot clear its magic and simply resets is entered again by
;  the reset handler, forever. The bootloader is intact and nothing can reach
;  it. So a failure BEFORE the magic is confirmed gone does not reset: it puts
;  the chip selects back and jumps into the resident reset handler just past
;  its magic test (0x25C), which brings the ordinary bootloader up with DS2
;  alive. The magic is still in flash; the host can see that, and can remove
;  it by erasing the calibration sector the ordinary way. See `failopen`.
;
;  ## Entry state, from 0x1BDE
;
;      move.w #$2700,sr / reset / ... / lea $8000,a0 / jmp (a0)
;
;  The reset handler reaches this before it has configured anything, so every
;  register is at its power-on value whatever the RESET instruction does or
;  does not reset: interrupts masked, SRAM and TPURAM disabled, pins in their
;  reset functions, chip selects at reset values, A7 = 0, VBR = 0.
;
;  ## The chip selects are set, and set to BMW's values
;
;  An earlier version left them alone, reasoning that CSORBT resets to $7B70
;  (read AND write) so flash is already writable. That reads the register and
;  not the board. The resident code never writes flash that way: before every
;  flash operation its dispatcher (0x31E4, 0x31EC) sets
;
;      CSORBT = $68F0    CSBOOT: read only
;      CSOR0  = $70F0    CS0:    write only, same block
;
;  and otherwise parks CS0 on that block with R/W = 00. Nobody does that on a
;  board where the write strobe comes from R/W. It is what a board needs when
;  flash WE# hangs on CS0 and OE# on CSBOOT - and on that board a write at the
;  reset values strobes nothing and is ignored. A loader whose writes are
;  ignored cannot clear its magic. So this uses the one arrangement that real
;  ECUs have proven, which works on either board.
;
;  ## The pins are put where the resident bootloader puts them
;
;  At reset the port E pins are bus strobes and the port F pins are interrupt
;  inputs, IRQ7 included, which SR = $2700 does not mask. The resident code is
;  in that state for a few milliseconds; this stays for seconds. So the same
;  values the resident init writes at 0x3F0-0x48E are written here, in the
;  same order, before anything else. BMW's flash routines have only ever run
;  with the pins like this.
;
;  ## It does not disable the watchdog
;
;  Leaving it running is what makes a hang survivable once the magic is gone.
;  Clearing the magic is itself safe to interrupt, because a partially cleared
;  magic no longer matches.
;
;  ## The first-byte rule
;
;  Both the reset path and cmd 0x34 test the top byte of the longword at
;  0x8000 and refuse 0x01 on the master / 0x02 on the slave, so that a genuine
;  calibration is never "run". This starts with MOVE to SR = 0x46, which is
;  safe on both.
; ============================================================================

; ---- RAM layout ------------------------------------------------------------
; RAMBAH:RAMBAL as one longword. The resident reset code programs this value.
RAMBASE     equ     $00ffe000
VECTORS     equ     $00ffe000       ; 256 vectors x 4 bytes
RAMCODE     equ     $00ffe400       ; trampoline and stub, copied from flash
STACKTOP    equ     $00ffef00

; ---- flash layout ----------------------------------------------------------
MAGICHI     equ     $0000fffc
MAGICLO     equ     $0000fffe
DWELLSRC    equ     $00009000       ; where a replacement's image would be
PROGRESS    equ     $0000ffc0       ; one word per rehearsal pass, cleared in turn
PASSES      equ     16

WDOG        equ     $00fffa27
; A program pulse is over in well under a millisecond, or the device says so
; on DQ5. This many polls is more than a second: it only ever expires when
; nothing is answering at all.
PROGPOLLS   equ     $00010000

; ============================================================================
start:
        move.w  #$2700,sr               ; interrupts masked (first byte $46)

; ---- give the watchdog the longest timeout it has -------------------------
; SYPCR is write-once after a reset. The bootloader does not write it until
; 0x276, which is AFTER the magic check, so on this path the write is ours.
; $BD is what BMW's own code writes: SWE set, SWT = longest.
        move.b  #$bd,$00fffa21

; ---- pins and chip selects, as the resident init has them ------------------
; The same instructions as resident 0x3F0-0x48E, in the same order. Left out:
; CSBARBT (its reset value 7 is what a production ECU ends up with), the
; option registers for selects this never addresses, and the two below.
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

; ---- flash work mode, as the resident dispatcher has it --------------------
; Resident 0x31E4 and 0x31EC. Reads still work: CSBOOT asserts on reads.
        move.w  #$68f0,$00fffa4a        ; CSORBT: read only
        move.w  #$70f0,$00fffa4e        ; CSOR0:  write only

; ---- enable the SRAM array -------------------------------------------------
        move.l  #RAMBASE,$00fffb44      ; RAMBAH:RAMBAL
        clr.w   $00fffb40               ; RAMMCR: leave low-power stop

        lea     STACKTOP,a7             ; a stack we chose, not one we inherited

; ---- copy the trampoline and the stub into RAM -----------------------------
; The stub must run from RAM: Am29F400B is a single bank with no
; read-while-write, so while a program is in progress an instruction fetch
; from flash returns status bits and the CPU executes them as opcodes.
        lea     ramcode(pc),a0
        lea     RAMCODE,a1
        move.w  #(ramcode_end-ramcode)/2-1,d0
copy:   move.b  #$55,WDOG
        move.b  #$aa,WDOG
        move.w  (a0)+,(a1)+
        dbra    d0,copy

; ---- every exception has somewhere to go -----------------------------------
; With VBR = 0 an exception runs the resident handler at 0x5CE, which resets
; and so re-enters this loader. Until the magic is gone the way out is
; `failopen`; after that it is a halt in RAM and the watchdog.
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

; ---- disarm: program zeros over the magic ---------------------------------
; NOR programming can only clear bits, so 5AA556C9 -> 00000000 needs no erase.
; This is done FIRST, before anything else, so that from here on a failure
; leaves an ECU that boots normally.
        lea     MAGICHI,a5
        moveq   #0,d1
        jsr     STUBADDR
        tst.b   d0
        bne.w   failopen

        lea     MAGICLO,a5
        moveq   #0,d1
        jsr     STUBADDR
        tst.b   d0
        bne.w   failopen

; ---- verify ----------------------------------------------------------------
; Read the magic back. The device returns to read-array after a successful
; program, so this is a real array read.
        tst.w   MAGICHI
        bne.w   failopen
        tst.w   MAGICLO
        bne.w   failopen

; The magic is gone: a reset now boots the resident bootloader. From here an
; exception halts in RAM and lets the watchdog do that.
        move.l  #HALTADDR,TRAMPTARGET

; ---- rehearse the time a replacement spends here ---------------------------
; A replacement keeps this CPU away from its bootloader for several seconds,
; and for about one of them SA0 holds nothing. If anything on the board resets
; a CPU that has gone quiet - the other processor, a supervisor - that is
; fatal there and harmless here. So stay as long as a replacement would, doing
; what it does between flash operations (the 16 KiB CRC), and clear one word
; after each pass. All of them cleared means nothing interrupted the stay; the
; first one still erased says when something did.
        lea     PROGRESS,a4
        moveq   #PASSES,d6
dwell:
        lea     DWELLSRC,a0
        bsr.w   image_crc
        movea.l a4,a5
        moveq   #0,d1
        jsr     STUBADDR
        tst.b   d0
        bne.w   failed
        tst.w   (a4)
        bne.w   failed
        addq.l  #2,a4
        subq.l  #1,d6
        bne.w   dwell

; ---- done ------------------------------------------------------------------
; Stop servicing the watchdog and spin. It resets the CPU, the reset handler
; finds no magic, and the ECU boots normally. Leaving by watchdog rather than
; by RESET+JMP means we depend on nothing else being correct.
done:   bra.b   done

; A failure after the magic was cleared. The watchdog takes us out and the ECU
; boots normally; the progress words say how far the rehearsal got.
failed: bra.b   failed

; ============================================================================
;  The way out when the magic could not be cleared.
;
;  Nothing here trusts a register or the stack: it can be reached from an
;  exception. It undoes the two chip-select writes that differ from a reset and
;  the two test-register writes 0x1BDE made, checks that the resident code it
;  is about to enter is the code this was written against, and continues the
;  reset handler from the instruction after its magic test. Everything else
;  this loader wrote, the resident init writes again with the same values.
;
;  A3 is the one register the reset handler has live at 0x25C: the address of
;  its processor tag, loaded at 0x204 by `movea.l #imm,a3`. It is taken from
;  that instruction's own operand, so it is whatever this bootloader uses.
; ============================================================================
failopen:
        move.w  #$2700,sr
        clr.w   $00fffa4e               ; CSOR0 back to its reset value: never asserts
        move.w  #$7b70,$00fffa4a        ; CSORBT back to its reset value
        clr.w   $00fffb02               ; TRAMTST and CREG: 0x1BDE set them on the way
        clr.w   $00fffa38               ; here; the resident code never runs with them set

        cmpi.w  #$267c,$00000204        ; movea.l #imm,a3
        bne.w   failed
        cmpi.l  #$0cb95aa5,$0000024a    ; cmpi.l #$5aa556c9,$fffc.l
        bne.w   failed
        cmpi.l  #$56c90000,$0000024e
        bne.w   failed
        cmpi.l  #$fffc6606,$00000252    ; bne.b $25c
        bne.w   failed
        cmpi.l  #$4eb90000,$00000256    ; jsr $1bde.l
        bne.w   failed
        cmpi.l  #$1bde41f9,$0000025a    ; lea $ffe500.l,a0
        bne.w   failed
        cmpi.l  #$00ffe500,$0000025e
        bne.w   failed
        cmpi.l  #$2e484e60,$00000262    ; movea.l a0,a7 / move a0,usp
        bne.w   failed
        cmpi.l  #$33fcc046,$00000266    ; move.w #$c046,SIMCR
        bne.w   failed

        moveq   #0,d0
        movec   d0,vbr                  ; as the reset handler leaves it at 0x20C
        movea.l d0,a7
        movea.l $00000206,a3
        jmp     $0000025c

; CRC-16/ARC: init 0, reflected polynomial A001, no final XOR.
; A0 = 16 KiB to read; D0 = CRC. Clobbers D1/D2/D7. The same routine as
; replace.s, so that a pass here costs what a pass there costs.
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

; ---- program one word ------------------------------------------------------
;  Entry: A5 = word address to program, D1 = data.
;  Exit:  D0 = 0 on success, non-zero on failure.
;
;  This mirrors BMW's flash_program_word (master 0x348E) including the details
;  that matter: word-width status reads, the DQ7-after-DQ5 re-check, and
;  servicing the watchdog inside the polling loop. It adds a bound, because a
;  device that never answers shows neither DQ7 nor DQ5.
stub:
        move.w  #$f0,(a5)               ; reset / read-array
        move.l  #PROGPOLLS,d4
        move.w  #$aa,$0000aaaa          ; unlock 1
        move.w  #$55,$5554.w            ; unlock 2
        move.w  #$a0,$0000aaaa          ; program setup
        move.w  d1,(a5)                 ; data cycle - the device is now busy

poll:   move.b  #$55,WDOG               ; service the watchdog INSIDE the loop
        move.b  #$aa,WDOG
        move.w  (a5),d2                 ; status, read as a word
        move.w  d2,d3
        eor.w   d1,d2
        andi.w  #$80,d2                 ; DQ7 matches the data?
        beq.b   ok
        andi.w  #$20,d3                 ; DQ5 - timeout?
        bne.b   late
        subq.l  #1,d4
        bne.b   poll
        bra.b   bad                     ; nothing answered at all
late:   move.w  (a5),d2                 ; DQ7 must be re-read after DQ5
        eor.w   d1,d2
        andi.w  #$80,d2
        beq.b   ok
bad:    moveq   #6,d0                   ; genuine timeout
        move.w  #$f0,(a5)               ; leave the device in read-array
        rts

ok:     moveq   #0,d0
        rts
ramcode_end:

; Resolved after the labels above exist: equ is evaluated where it appears.
TRAMPTARGET equ RAMCODE+tramp_end-ramcode-4
HALTADDR    equ RAMCODE+halt-ramcode
STUBADDR    equ RAMCODE+stub-ramcode
