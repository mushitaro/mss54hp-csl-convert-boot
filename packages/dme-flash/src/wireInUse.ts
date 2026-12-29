/**
 * Who has the K-line right now.
 *
 * Two things can talk on one cable: `ReadSession` for reading, `Ds2Link` for the stages that erase and
 * write. The line carries one exchange at a time, and each of the two only sees its own. This is what
 * keeps them apart. A second user is refused, not queued: reaching here is a sequencing mistake in the
 * caller, and waiting would hide it.
 */
const inUse = new WeakMap<object, { readonly by: object; times: number }>();

/** Takes the line for `by` and returns what gives it back, or null when someone else has it. */
export function takeWire(transport: object, by: object): (() => void) | null {
    const held = inUse.get(transport);
    if (held && held.by !== by) return null;
    const mine = held ?? { by, times: 0 };
    mine.times++;
    inUse.set(transport, mine);
    let given = false;
    return () => {
        if (given) return;
        given = true;
        if (--mine.times === 0) inUse.delete(transport);
    };
}
