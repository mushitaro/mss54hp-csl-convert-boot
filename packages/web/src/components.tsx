/**
 * The ///M atoms this app is built from.
 *
 * Two departures from the desktop reference, both forced by the phone and both deliberate:
 *
 *  - **The notice reserves 64px.** Phone instructions need multiple lines. Long errors remain
 *    touch-scrollable instead of losing their ending to line-clamp or a mouse-only tooltip.
 *  - **Touch targets are 44px minimum.** A `text-[10px]` button is legible and untappable; the
 *    padding around it is what makes it a control.
 *
 * Everything else follows the system: fixed heights so nothing reflows, `transition` and never
 * `transition-all`, one colour one meaning, mono for machine data and sans for chrome.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

// -------------------------------------------------------------------------------------------
// Status LED
// -------------------------------------------------------------------------------------------

export type LinkState = 'disconnected' | 'ok' | 'busy' | 'error' | 'practice';

/**
 * The app's state language, reused verbatim from the system.
 *
 * Busy is the one that moves, and the pulse is load-bearing rather than decorative: with the
 * palette down to three hues, motion is what separates "busy" from "armed" on an 8px dot.
 */
export function Led({ state }: { state: LinkState }): ReactNode {
    // Practice is steady violet where busy is pulsing violet: the two share a hue because they are
    // both "not a finished, trustworthy state", and motion is what separates them - the same reason
    // busy pulses in the first place.
    const paint = state === 'disconnected' ? 'bg-slate-600'
        : state === 'busy' ? 'bg-amber-500 shadow-[0_0_8px_rgba(155,132,232,0.6)] animate-pulse'
            : state === 'practice' ? 'bg-amber-500 shadow-[0_0_8px_rgba(155,132,232,0.6)]'
                : state === 'error' ? 'bg-red-500 shadow-[0_0_8px_rgba(241,26,34,0.6)]'
                    : 'bg-emerald-500 shadow-[0_0_8px_rgba(143,216,242,0.6)]';
    return <div className={`w-2 h-2 rounded-full shrink-0 ${paint}`} aria-label={state} />;
}

// -------------------------------------------------------------------------------------------
// Wordmark
// -------------------------------------------------------------------------------------------

/**
 * The triple-slash in the tricolour - the mark, not punctuation.
 *
 * `tracking-wide` rather than the system's `tracking-widest`: the full name is 28 characters and
 * at 430px the widest tracking pushes BOOT off the end. The heading's authority comes from being
 * bold, uppercase and tracked at all; losing the last word to prove a point about letter-spacing
 * would be the wrong trade.
 *
 * BOOT is the word that says which tool this is, so it is the one that never gives way. Until
 * 2026-12-16 the whole heading truncated from the end, and a 390px phone with PRACTICE and ACW in
 * the header read "MSS54HP CSL CONVERT /// BO…". Now the target, MSS54HP CSL CONVERT, is the part
 * that yields: "MSS54HP CSL CONV… /// BOOT". The same in TUNER and MONITORING, whose role words
 * were cut the same way.
 *
 * Below 900px the heading is 11px on 0.05em, the family's phone wordmark (TUNER, MONITORING); from
 * 900 it stays as it was, because this app is the same 430px column on a desk.
 *
 * The target is an inline-block that may take the heading's width less what ` /// BOOT` needs:
 * 4.7em measured at both sizes (51.7px at 11px, 45.6px at 10px, Inter bold), reserved as 5em. Not
 * a flex row: flex items are blocks, and the heading's innerText would become
 * "MSS54HP CSL CONVERT\n /// BOOT" (measured in Chrome) where it is the name on one line now.
 * `flex-1` because the percentage needs a width that is the header's room, not the heading's own
 * max-content: sized to its content, the heading was 0.3em short of the reserve and truncated
 * the target on a desk with room to spare ("MSS54HP CSL CONV… /// BOOT" at 1024, measured).
 */
export function Wordmark(): ReactNode {
    return (
        <h1 className="min-w-0 flex-1 overflow-hidden whitespace-nowrap text-[11px] font-bold uppercase tracking-wider text-slate-200 min-[900px]:text-[10px] min-[900px]:tracking-wide">
            <span className="inline-block max-w-[calc(100%-5em)] truncate align-top">MSS54HP CSL CONVERT</span>{' '}
            <TripleSlash />{' '}
            <span className="text-slate-400">BOOT</span>
        </h1>
    );
}

/**
 * The `///` itself, for wherever the app's name is drawn - the wordmark, and the preview's notice.
 *
 * One definition so the three colours cannot drift between the two. `aria-hidden`, because read
 * aloud it is "slash slash slash", which is noise.
 */
export function TripleSlash(): ReactNode {
    return (
        <span className="tracking-tight" aria-hidden="true">
            <span className="text-blue-500">/</span>
            <span className="text-indigo-400">/</span>
            <span className="text-red-500">/</span>
        </span>
    );
}

// -------------------------------------------------------------------------------------------
// Overflow cue for the one scrolling region
// -------------------------------------------------------------------------------------------

/** How far the fade reaches into the region: more than one 10px line at 1.6 (16px). */
const EDGE_FADE = 28;

/**
 * Fades the edge of a scrolling region that still has more beyond it, and only that edge
 * (tsunagi-m-design §5.7).
 *
 * The guide is the app's only scrolling region, and its bottom edge meets the control band's
 * notice slot, which is empty most of the time and the same black. So wherever the scroll stopped,
 * a line of text was cut through the middle of its glyphs against nothing - on the program stage
 * the note "プログラムの工程は…" read as half a line on a 390px phone (measured 2026-12-16: the
 * guide is 476px tall there and its content 815px), and on the desk it did the same to the row
 * below it. A phone draws no scrollbar until you scroll, and this app hides the bar anyway. Now the
 * line at the edge fades out instead of being sliced, which is the cue that there is more.
 *
 * Tracked on scroll, on resize of the region and of what is in it (the log grows, a stage swaps its
 * text), and once the webfont has landed, which changes the height without any of those. A 1px
 * margin at each end, because a fractional height can leave `scrollTop` a hair short of its max.
 *
 * A callback ref rather than a ref object: the guide is keyed by step and remounts, and the
 * observers have to follow the new element.
 */
export function useEdgeFade(): [(el: HTMLElement | null) => void, CSSProperties | undefined] {
    const [el, setEl] = useState<HTMLElement | null>(null);
    const [edges, setEdges] = useState({ top: false, bottom: false });
    useEffect(() => {
        if (!el) return;
        const measure = () => {
            const top = el.scrollTop > 1;
            const bottom = el.scrollTop < el.scrollHeight - el.clientHeight - 1;
            setEdges((was) => (was.top === top && was.bottom === bottom ? was : { top, bottom }));
        };
        el.addEventListener('scroll', measure, { passive: true });
        // Observing calls back once at the start, which is the first measurement.
        const resize = new ResizeObserver(measure);
        const watch = () => { resize.observe(el); for (const child of el.children) resize.observe(child); };
        watch();
        const mutation = new MutationObserver(() => { watch(); measure(); });
        mutation.observe(el, { childList: true, subtree: true, characterData: true });
        void document.fonts?.ready.then(measure);
        return () => {
            el.removeEventListener('scroll', measure);
            resize.disconnect();
            mutation.disconnect();
        };
    }, [el]);
    if (!edges.top && !edges.bottom) return [setEl, undefined];
    const from = edges.top ? `transparent, #000 ${EDGE_FADE}px` : '#000';
    const to = edges.bottom ? `#000 calc(100% - ${EDGE_FADE}px), transparent` : '#000';
    const mask = `linear-gradient(to bottom, ${from}, ${to})`;
    return [setEl, { maskImage: mask, WebkitMaskImage: mask }];
}

// -------------------------------------------------------------------------------------------
// Reserved notice slot
// -------------------------------------------------------------------------------------------

export type NoticeKind = 'info' | 'warn' | 'error' | 'ok';

/**
 * A transient line that lives inside a box which is always there.
 *
 * Empty or not, it occupies the same height, so a state change recolours and relabels without
 * moving anything below it. On a tool driving hardware a layout that twitches reads as
 * untrustworthy.
 */
export function Notice({ kind = 'info', children }: { kind?: NoticeKind; children?: ReactNode }): ReactNode {
    const paint = kind === 'error' ? 'text-red-400'
        : kind === 'warn' ? 'text-amber-400'
            : kind === 'ok' ? 'text-emerald-400' : 'text-slate-500';
    return (
        <div className="h-[64px] shrink-0 px-4 py-2">
            <div key={typeof children === 'string' ? children : undefined} role="status"
                tabIndex={children ? 0 : undefined} className="h-full overflow-y-auto overscroll-contain">
                <p className={`text-[10px] leading-[1.5] [overflow-wrap:anywhere] ${paint}`}>{children}</p>
            </div>
        </div>
    );
}

// -------------------------------------------------------------------------------------------
// Label + value readout
// -------------------------------------------------------------------------------------------

/** The recurring atom: a tiny uppercase label over a mono value coloured by state. */
export function Readout(
    { label, value, tone = 'default' }:
    { label: string; value: ReactNode; tone?: 'default' | 'key' | 'ok' | 'warn' | 'bad' },
): ReactNode {
    const paint = tone === 'key' ? 'text-blue-400'
        : tone === 'ok' ? 'text-emerald-400'
            : tone === 'warn' ? 'text-amber-400'
                : tone === 'bad' ? 'text-red-400' : 'text-slate-300';
    return (
        <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[8px] font-mono uppercase tracking-wider text-slate-600 leading-none">{label}</span>
            <span className={`text-[11px] font-mono font-bold leading-none truncate selectable ${paint}`}>{value}</span>
        </div>
    );
}

// -------------------------------------------------------------------------------------------
// Choice row
// -------------------------------------------------------------------------------------------

export interface ChoiceProps {
    label: string;
    why: string;
    selected: boolean;
    onSelect: () => void;
    /** When set, the row cannot be chosen and this sentence says why - rendered, not a tooltip. */
    lockedReason?: string | undefined;
    tone?: 'primary' | 'caution';
}

/**
 * One answer to the question this step is asking.
 *
 * A locked row is dimmed, unselectable **and** shows its reason. Leaving the reason in a `title`
 * cost the reference project two complete test drives: touch has no hover, so a sentence that only
 * a mouse can reach does not exist on a phone.
 */
export function Choice({ label, why, selected, onSelect, lockedReason, tone = 'primary' }: ChoiceProps): ReactNode {
    const locked = lockedReason !== undefined;
    const accent = tone === 'caution' ? 'text-amber-400' : 'text-blue-400';
    return (
        <button
            type="button"
            onClick={locked ? undefined : onSelect}
            disabled={locked}
            aria-pressed={selected}
            className={`w-full text-left rounded-lg p-3 min-h-[56px] transition
                ${locked ? 'bg-slate-900/40 opacity-40 cursor-not-allowed'
                    : selected ? 'bg-slate-800' : 'bg-slate-900 active:bg-slate-800'}`}
        >
            <div className="flex items-center gap-2">
                <span className={`w-3 h-3 rounded-full shrink-0 border transition
                    ${selected && !locked ? 'border-blue-400 bg-blue-500' : 'border-slate-700'}`} />
                <span className={`text-[10px] font-bold tracking-widest uppercase truncate
                    ${locked ? 'text-slate-500' : selected ? accent : 'text-slate-300'}`}>{label}</span>
            </div>
            <p className="mt-1.5 pl-5 text-[10px] leading-[1.45] text-slate-500">{why}</p>
            {locked && (
                <p className="mt-1.5 pl-5 text-[10px] leading-[1.45] text-amber-400">{lockedReason}</p>
            )}
        </button>
    );
}

// -------------------------------------------------------------------------------------------
// The hub
// -------------------------------------------------------------------------------------------

export interface HubConfig {
    label: string;
    Icon: React.ComponentType<{ className?: string }>;
    onClick: () => void;
    busy?: boolean;
    disabled?: boolean;
    /** The one state that paints red: the action that cannot be undone. */
    danger?: boolean;
}

/**
 * One control, many faces, always showing the one right next action.
 *
 * Its label and handler are derived from state on every render, so the button cannot say the wrong
 * thing. Busy **disables** rather than hides it: it stays visibly the same control, occupied.
 */
export function Hub({ label, Icon, onClick, busy, disabled, danger }: HubConfig): ReactNode {
    const inert = busy || disabled;
    // Disabled beats danger, deliberately. A FLASH button that is red and glowing while it cannot
    // act reads as armed, which is the one thing this control must never lie about: the system's
    // rule is that a switch which cannot take effect must not look like it will.
    const ring = busy ? 'border-amber-500/50 animate-pulse'
        : disabled ? 'border-slate-800'
            : danger ? 'border-red-500/40' : 'border-blue-500/30';
    const face = disabled ? 'text-slate-700 border-slate-800'
        : danger ? 'text-red-400 border-red-900 active:bg-slate-800'
            : 'text-blue-500 border-slate-700 active:bg-slate-800';
    return (
        <div className="relative">
            <div className={`absolute -inset-1 rounded-full border pointer-events-none ${ring}`} />
            <button
                data-hub
                type="button"
                onClick={inert ? undefined : onClick}
                disabled={inert}
                className={`relative size-[72px] shrink-0 rounded-full flex flex-col items-center justify-center gap-1
                            bg-slate-900 border shadow-2xl transition ${face}`}
            >
                {busy
                    ? <Loader2 className="size-[18px] stroke-[1.5] animate-spin" />
                    : <Icon className="size-[18px] stroke-[1.5]" />}
                <span className="text-[8px] font-bold tracking-widest uppercase">{label}</span>
            </button>
        </div>
    );
}

// -------------------------------------------------------------------------------------------
// Sub-action row
// -------------------------------------------------------------------------------------------

/**
 * A fixed-height row under the hub for the one or two actions that make sense in this state.
 *
 * Fixed, so showing or hiding an action never moves the hub out from under a thumb already on its
 * way down. It is not an overflow area: a step that belongs to the main sequence belongs in the
 * hub as another derived face, even if that means the hub has seven of them.
 */
export function SubActions({ children }: { children?: ReactNode }): ReactNode {
    return <div className="h-[46px] shrink-0 flex items-center justify-center gap-6 px-4">{children}</div>;
}

export function SubAction(
    { label, onClick, tone = 'default', disabled }:
    { label: string; onClick: () => void; tone?: 'default' | 'danger'; disabled?: boolean },
): ReactNode {
    const paint = disabled ? 'text-slate-700'
        : tone === 'danger' ? 'text-slate-600 active:text-red-400' : 'text-slate-400 active:text-blue-400';
    return (
        <button
            type="button"
            onClick={disabled ? undefined : onClick}
            disabled={disabled}
            className={`min-h-[44px] min-w-[44px] shrink-0 px-3 py-2 text-[10px] font-bold uppercase tracking-widest transition ${paint}`}
        >
            {label}
        </button>
    );
}

// -------------------------------------------------------------------------------------------
// Step content frame
// -------------------------------------------------------------------------------------------

/** The question this step asks, and the answers under it. */
export function Card({ title, body, children }: { title: string; body?: string; children?: ReactNode }): ReactNode {
    return (
        <div className="px-4 pt-4 pb-2">
            <h2 className="text-sm font-bold tracking-widest uppercase text-slate-200">{title}</h2>
            {body && <p className="mt-2 text-[11px] leading-[1.6] text-slate-400">{body}</p>}
            {children && <div className="mt-4 space-y-2">{children}</div>}
        </div>
    );
}

/** A block of prose that is a warning rather than an explanation. */
export function Warning({ title, children }: { title: string; children: ReactNode }): ReactNode {
    return (
        <div className="rounded-lg bg-slate-900 p-3">
            <div className="flex items-center gap-1.5">
                <span className="w-1 h-3 bg-red-500 rounded-sm" aria-hidden="true" />
                <span className="text-[9px] font-bold tracking-widest uppercase text-red-400">{title}</span>
            </div>
            <p className="mt-2 text-[10px] leading-[1.6] text-slate-300">{children}</p>
        </div>
    );
}

// -------------------------------------------------------------------------------------------
// Progress
// -------------------------------------------------------------------------------------------

/**
 * A bar whose width is a fraction of work actually done.
 *
 * `aria-valuetext` carries the phase as well as the number, because "62%" of a flash is not the
 * information the reader wants - which phase it is in decides whether unplugging is survivable.
 */
export function Progress(
    { done, total, phase, note }:
    { done: number; total: number; phase: string; note?: string | undefined },
): ReactNode {
    const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
    return (
        <div className="px-4 py-3">
            <div className="flex items-baseline justify-between gap-2">
                <span className="text-[9px] font-bold tracking-widest uppercase text-slate-400 truncate">{phase}</span>
                <span className="text-[10px] font-mono text-blue-400 shrink-0">{pct.toFixed(1)}%</span>
            </div>
            <div
                role="progressbar"
                aria-valuenow={Math.round(pct)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuetext={`${phase}, ${pct.toFixed(0)}%`}
                className="mt-2 h-1 rounded-full bg-slate-700 overflow-hidden"
            >
                <div className="h-full bg-blue-500 transition-[width] duration-200" style={{ width: `${pct}%` }} />
            </div>
            <div className="mt-1.5 font-mono text-[9px] text-slate-600">
                {done.toLocaleString()} / {total.toLocaleString()}
            </div>
            {note && <p className="mt-1.5 text-[9px] leading-[1.5] text-amber-400">{note}</p>}
        </div>
    );
}

// -------------------------------------------------------------------------------------------
// Event log
// -------------------------------------------------------------------------------------------

/** What the tool actually did, newest last, mono because every line is machine data. */
export function EventLog({ lines }: { lines: readonly string[] }): ReactNode {
    if (lines.length === 0) return null;
    return (
        <div className="px-4 pb-4">
            <div className="rounded-lg bg-slate-900 p-3 max-h-[180px] overflow-y-auto">
                {lines.map((line, i) => (
                    <p key={i} className="text-[9px] font-mono leading-[1.6] text-slate-500 selectable break-all">
                        {line}
                    </p>
                ))}
            </div>
        </div>
    );
}
