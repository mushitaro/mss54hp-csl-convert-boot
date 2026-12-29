import { LinkError } from './linkError.ts';

/**
 * Finds the largest size a device accepts, by asking: doubling from `from`, then halving the gap
 * between the last size that worked and the first that did not. For limits that no document gives,
 * such as how many bytes one read may ask for.
 *
 * `ask` must be a read. It resolves when the size worked and rejects with a `declined` error when
 * the device said no; that is the only failure taken as an answer. Anything else, such as silence,
 * ends the search with that error: a device that stops answering has not said where its limit is.
 * Returns null when not even `from` works.
 */
export async function largestThatWorks(options: {
    readonly from: number;
    readonly to: number;
    readonly ask: (size: number) => Promise<unknown>;
}): Promise<number | null> {
    const works = async (size: number) => {
        try {
            await options.ask(size);
            return true;
        } catch (e) {
            if (e instanceof LinkError && e.code === 'declined') return false;
            throw e;
        }
    };
    if (!(await works(options.from))) return null;
    let good = options.from;
    let bad = options.to + 1;
    for (let size = Math.min(options.to, good * 2); good < options.to; size = Math.min(options.to, good * 2)) {
        if (!(await works(size))) {
            bad = size;
            break;
        }
        good = size;
    }
    while (bad - good > 1) {
        const middle = Math.floor((good + bad) / 2);
        if (await works(middle)) good = middle;
        else bad = middle;
    }
    return good;
}
