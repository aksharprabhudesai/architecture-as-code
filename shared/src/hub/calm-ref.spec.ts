import { describe, expect, it } from 'vitest';
import {
    isCalmRef,
    parseCalmRef,
    stripCalmRefFragment,
    validateCalmRefFormat,
} from './calm-ref';

describe('calm-ref utilities', () => {
    describe('parseCalmRef & isCalmRef', () => {
        it('parses relative paths, workspace bare IDs, versioned CALM Hub URLs, and CURIEs', () => {
            expect(parseCalmRef('./account-refdata.arch.json#accounts-service')).toEqual({
                raw: './account-refdata.arch.json#accounts-service',
                documentRef: './account-refdata.arch.json',
                targetUniqueId: 'accounts-service',
            });
            expect(parseCalmRef('trading-system#web-gui')).toEqual({
                raw: 'trading-system#web-gui',
                documentRef: 'trading-system',
                targetUniqueId: 'web-gui',
            });
            expect(
                parseCalmRef('https://hub.example.com/calm/namespaces/refdata/architectures/accounts/versions/1.2.0#accounts-service')
            ).toEqual({
                raw: 'https://hub.example.com/calm/namespaces/refdata/architectures/accounts/versions/1.2.0#accounts-service',
                documentRef: 'https://hub.example.com/calm/namespaces/refdata/architectures/accounts/versions/1.2.0',
                targetUniqueId: 'accounts-service',
            });
            expect(isCalmRef('refdata:architectures:accounts@1.2.0#accounts-service')).toBe(true);
        });

        it('rejects bare local IDs, empty segments, whitespace, multiple #, and JSON pointers', () => {
            for (const invalid of [
                '',
                'accounts-service',
                '#',
                '#accounts-service',
                './account-refdata.arch.json#',
                './account-refdata.arch.json#a#b',
                './account-refdata.arch.json#/defs/node',
                ' ./account-refdata.arch.json#accounts-service',
                './account-refdata.arch.json#accounts service',
            ]) {
                expect(parseCalmRef(invalid)).toBeUndefined();
                expect(isCalmRef(invalid)).toBe(false);
            }
            expect(isCalmRef(42)).toBe(false);
            expect(isCalmRef(undefined)).toBe(false);
        });
    });

    describe('stripCalmRefFragment', () => {
        it('strips a trailing #<unique-id> while leaving bare references untouched', () => {
            expect(stripCalmRefFragment('./account-refdata.arch.json#accounts-service')).toBe('./account-refdata.arch.json');
            expect(stripCalmRefFragment('trading-system#web-gui')).toBe('trading-system');
            expect(stripCalmRefFragment('./account-refdata.arch.json')).toBe('./account-refdata.arch.json');
            expect(stripCalmRefFragment('#leading-hash')).toBe('#leading-hash');
        });
    });

    describe('validateCalmRefFormat', () => {
        it('accepts valid relative paths, workspace IDs, external URLs, and versioned Hub URLs/CURIEs', () => {
            for (const valid of [
                './account-refdata.arch.json#accounts-service',
                '../shared/account-refdata.arch.json#accounts-service',
                './calm/namespaces/local.arch.json#accounts-service',
                'calm/namespaces/local.arch.json#accounts-service',
                'account-refdata#accounts-service',
                'https://schemas.example.org/arch/accounts.json#accounts-service',
                'https://hub.example.com/calm/namespaces/refdata/architectures/accounts/versions/1.0.0#accounts-service',
                'https://hub.example.com/api/calm/namespaces/refdata/architectures/accounts/versions/1.0.0#accounts-service',
                '/calm/namespaces/refdata/architectures/accounts/versions/2.0.0-rc.1#accounts-service',
                'https://hub.example.com/calm/domains/security/controls/tls/requirement/versions/1.0.0#tls-1-3',
                'refdata:architectures:accounts@1.0.0#accounts-service',
                'calm:architectures:orders@1.0.0#web-gui',
            ]) {
                expect(validateCalmRefFormat(valid)).toBeUndefined();
            }
        });

        it('rejects malformed calm-ref syntax with an exact message', () => {
            expect(validateCalmRefFormat('account-refdata.arch.json#')).toBe(
                'Invalid calm-ref \'account-refdata.arch.json#\': expected \'<document-url-or-path>#<unique-id>\' with non-empty document and unique-id.'
            );
        });

        it('rejects unversioned and /versions/latest CALM Hub URLs including reverse-proxied and ?query forms (#2682)', () => {
            for (const invalidHub of [
                'https://hub.example.com/calm/namespaces/refdata/architectures/accounts#accounts-service',
                'https://hub.example.com/api/calm/namespaces/refdata/architectures/accounts#accounts-service',
                'https://hub.example.com/calm/namespaces/refdata/architectures/accounts/versions/latest#accounts-service',
                'https://hub.example.com/api/calm/namespaces/refdata/architectures/accounts/versions/latest#accounts-service',
                'https://hub.example.com/calm/namespaces/refdata/architectures/accounts/versions/latest?foo=1#accounts-service',
                '/calm/namespaces/refdata/architectures/accounts/versions/LATEST#accounts-service',
            ]) {
                expect(validateCalmRefFormat(invalidHub)).toBe(
                    `CALM Hub reference '${invalidHub}' must specify an explicit version ('.../versions/{version}#accounts-service'); unversioned or 'latest' references are not permitted.`
                );
            }
        });

        it('rejects unversioned and @latest CURIEs including calm namespace (#2682)', () => {
            expect(validateCalmRefFormat('refdata:architectures:accounts#accounts-service')).toBe(
                'CALM Hub CURIE reference \'refdata:architectures:accounts#accounts-service\' must specify an explicit version (e.g. \'refdata:architectures:accounts@1.0.0#accounts-service\').'
            );
            expect(validateCalmRefFormat('refdata:architectures:accounts@latest#accounts-service')).toBe(
                'CALM Hub CURIE reference \'refdata:architectures:accounts@latest#accounts-service\' must specify an explicit version (e.g. \'refdata:architectures:accounts@1.0.0#accounts-service\').'
            );
            expect(validateCalmRefFormat('calm:architectures:orders#web-gui')).toBe(
                'CALM Hub CURIE reference \'calm:architectures:orders#web-gui\' must specify an explicit version (e.g. \'calm:architectures:orders@1.0.0#web-gui\').'
            );
        });
    });
});
