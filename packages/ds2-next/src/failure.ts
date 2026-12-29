/** What this part itself can find wrong. Silence, damage and refusals are the link's to report. */
export type FailureKind =
    | 'bad-request' // the caller asked for something that cannot be put in a telegram
    | 'wrong-size'; // a sound answer that does not hold what was asked for

export class Ds2Failure extends Error {
    readonly kind: FailureKind;

    constructor(kind: FailureKind, message: string) {
        super(message);
        this.name = 'Ds2Failure';
        this.kind = kind;
    }
}
