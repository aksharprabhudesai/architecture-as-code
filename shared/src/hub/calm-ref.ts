import { isConformantDocumentId } from './document-id-utils.js';
import { parseCurie } from './curie.js';

export interface ParsedCalmRef {
    raw: string;
    documentRef: string;
    targetUniqueId: string;
}

const WHITESPACE_PATTERN = /\s/;
const CALM_HUB_PATH_PATTERN = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/?#]+)?(?:\/[^?#]*?)?\/calm\/(?:namespaces|domains)(?:\/|$)/i;
const LATEST_VERSION_SUFFIX = /\/versions\/latest(?:[/?]|$)/i;

/**
 * Parse a `<document-reference>#<unique-id>` cross-document CALM element reference.
 * Rejects empty segments, whitespace, multiple `#` separators, and JSON Pointer fragments (`#/...`).
 */
export function parseCalmRef(value: string): ParsedCalmRef | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const firstHash = value.indexOf('#');
    if (firstHash <= 0 || firstHash !== value.lastIndexOf('#') || firstHash === value.length - 1) {
        return undefined;
    }
    const documentRef = value.slice(0, firstHash);
    const targetUniqueId = value.slice(firstHash + 1);
    if (
        WHITESPACE_PATTERN.test(documentRef) ||
        WHITESPACE_PATTERN.test(targetUniqueId) ||
        targetUniqueId.startsWith('/')
    ) {
        return undefined;
    }
    return { raw: value, documentRef, targetUniqueId };
}

/** True when `value` is a syntactically valid `<document-reference>#<unique-id>` CALM element reference. */
export function isCalmRef(value: unknown): value is string {
    return typeof value === 'string' && parseCalmRef(value) !== undefined;
}

/** Strip a `#<unique-id>` fragment from a reference when present. */
export function stripCalmRefFragment(reference: string): string {
    const hashIdx = reference.indexOf('#');
    return hashIdx > 0 ? reference.slice(0, hashIdx) : reference;
}

function isCalmHubDocumentReference(documentRef: string): boolean {
    if (/^calm:\/\//i.test(documentRef)) {
        return true;
    }
    const pathPart = documentRef.split('?')[0];
    return CALM_HUB_PATH_PATTERN.test(pathPart);
}

/**
 * Validate the syntax and explicit-version policy (`#2682`) of a `calm-ref`
 * (`<document-reference>#<unique-id>`).
 *
 * Returns `undefined` when valid, or an actionable error message when invalid.
 */
export function validateCalmRefFormat(value: string): string | undefined {
    const parsed = parseCalmRef(value);
    if (!parsed) {
        return `Invalid calm-ref '${value}': expected '<document-url-or-path>#<unique-id>' with non-empty document and unique-id.`;
    }

    const { documentRef, targetUniqueId } = parsed;

    const curie = parseCurie(documentRef);
    if (curie) {
        if (!curie.version || curie.version.toLowerCase() === 'latest') {
            return `CALM Hub CURIE reference '${value}' must specify an explicit version (e.g. '${curie.namespace}:${curie.type}:${curie.slug}@1.0.0#${targetUniqueId}').`;
        }
        return undefined;
    }

    if (isCalmHubDocumentReference(documentRef)) {
        if (!isConformantDocumentId(documentRef) || LATEST_VERSION_SUFFIX.test(documentRef)) {
            return `CALM Hub reference '${value}' must specify an explicit version ('.../versions/{version}#${targetUniqueId}'); unversioned or 'latest' references are not permitted.`;
        }
        return undefined;
    }

    return undefined;
}
