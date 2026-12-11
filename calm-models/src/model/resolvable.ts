export interface ParsedDocumentReference {
    documentReference: string;
    fragment?: string;
}

/**
 * Split a CALM reference into its document base and optional `#<fragment>` (without the leading `#`).
 */
export function parseDocumentReference(reference: string): ParsedDocumentReference {
    const hashIndex = reference.indexOf('#');
    if (hashIndex === -1) {
        return { documentReference: reference };
    }
    const documentReference = reference.slice(0, hashIndex);
    const rawFragment = reference.slice(hashIndex + 1);
    return {
        documentReference,
        fragment: rawFragment.length > 0 ? rawFragment : undefined
    };
}

/**
 * A resolvable node in the CALM model — either a plain {@link Resolvable} or a
 * {@link ResolvableAndAdaptable}. Both expose `reference`, `isResolved` and `value`.
 */
export type AnyResolvable =
    | Resolvable<unknown>
    | ResolvableAndAdaptable<unknown, unknown>;

export class Resolvable<T> {
    constructor(
        public reference: string,
        private _value?: T
    ) {}

    get documentReference(): string {
        return parseDocumentReference(this.reference).documentReference;
    }

    get fragment(): string | undefined {
        return parseDocumentReference(this.reference).fragment;
    }

    get isResolved(): boolean {
        return !!this._value;
    }

    get value(): T {
        if (!this._value) throw new Error('Value not resolved');
        return this._value;
    }

    async dereference(resolver: (url: string) => Promise<T>): Promise<void> {
        if (!this._value) {
            this._value = await resolver(this.documentReference || this.reference);
        }
    }
}

export class ResolvableAndAdaptable<S, T> {
    constructor(
        public reference: string,
        private readonly adapter: (schema: S) => T,
        private _value?: T
    ) {}

    get documentReference(): string {
        return parseDocumentReference(this.reference).documentReference;
    }

    get fragment(): string | undefined {
        return parseDocumentReference(this.reference).fragment;
    }

    get isResolved(): boolean {
        return !!this._value;
    }

    get value(): T {
        if (!this._value) throw new Error('Value not resolved');
        return this._value;
    }

    async dereference(resolver: (url: string) => Promise<S>): Promise<void> {
        if (!this._value) {
            const schema = await resolver(this.documentReference || this.reference);
            this._value = this.adapter(schema);
        }
    }
}
