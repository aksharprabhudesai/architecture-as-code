import { describe, it, expect } from 'vitest';
import { parseDocumentReference, Resolvable, ResolvableAndAdaptable } from './resolvable';

describe('parseDocumentReference', () => {
    it('returns the full reference with undefined fragment when no hash is present', () => {
        expect(parseDocumentReference('./trading-system.arch.json')).toEqual({
            documentReference: './trading-system.arch.json'
        });
    });

    it('splits document base and #<unique-id> fragment', () => {
        expect(parseDocumentReference('./trading-system.arch.json#web-gui')).toEqual({
            documentReference: './trading-system.arch.json',
            fragment: 'web-gui'
        });
    });

    it('treats a trailing empty hash as having no fragment', () => {
        expect(parseDocumentReference('./trading-system.arch.json#')).toEqual({
            documentReference: './trading-system.arch.json',
            fragment: undefined
        });
    });

    it('preserves empty documentReference for local JSON pointer fragments', () => {
        expect(parseDocumentReference('#/defs/node')).toEqual({
            documentReference: '',
            fragment: '/defs/node'
        });
    });
});

describe('Resolvable', () => {
    it('should be unresolved if no value is set', () => {
        const r = new Resolvable('http://example.com/foo');
        expect(r.isResolved).toBe(false);
    });

    it('should throw if value is accessed before resolved', () => {
        const r = new Resolvable('http://example.com/foo');
        expect(() => r.value).toThrow('Value not resolved');
    });

    it('should resolve and set value via dereference', async () => {
        const r = new Resolvable('http://example.com/foo');
        await r.dereference(async (url) => ({ foo: 'bar', url }));
        expect(r.isResolved).toBe(true);
        expect(r.value).toEqual({ foo: 'bar', url: 'http://example.com/foo' });
    });

    it('should not call resolver if already resolved', async () => {
        const r = new Resolvable('http://example.com/foo');
        let called = false;
        await r.dereference(async (_url) => {
            called = true;
            return { foo: 'bar' };
        });
        called = false;
        await r.dereference(async (_url) => {
            called = true;
            return { foo: 'baz' };
        });
        expect(called).toBe(false);
        expect(r.value).toEqual({ foo: 'bar' });
    });
});

describe('ResolvableAndAdaptable', () => {
    it('should be unresolved if no value is set', () => {
        const r = new ResolvableAndAdaptable('http://example.com/foo', (s: unknown) => s + ' adapted');
        expect(r.isResolved).toBe(false);
    });

    it('should throw if value is accessed before resolved', () => {
        const r = new ResolvableAndAdaptable('http://example.com/foo', (s: unknown) => s + ' adapted');
        expect(() => r.value).toThrow('Value not resolved');
    });

    it('should resolve and adapt value via dereference', async () => {
        const r = new ResolvableAndAdaptable('http://example.com/foo', (s: string) => s.toUpperCase());
        await r.dereference(async (_url) => 'bar');
        expect(r.isResolved).toBe(true);
        expect(r.value).toBe('BAR');
    });

    it('should not call resolver if already resolved', async () => {
        const r = new ResolvableAndAdaptable('http://example.com/foo', (s: string) => s + ' adapted');
        let called = false;
        await r.dereference(async (_url) => {
            called = true;
            return 'bar';
        });
        called = false;
        await r.dereference(async (_url) => {
            called = true;
            return 'baz';
        });
        expect(called).toBe(false);
        expect(r.value).toBe('bar adapted');
    });

    it('strips #<unique-id> fragment when calling resolver while preserving reference and fragment', async () => {
        const requestedUrls: string[] = [];
        const r = new ResolvableAndAdaptable(
            './trading-system.arch.json#web-gui',
            (s: { id: string }) => `adapted:${s.id}`
        );
        expect(r.reference).toBe('./trading-system.arch.json#web-gui');
        expect(r.documentReference).toBe('./trading-system.arch.json');
        expect(r.fragment).toBe('web-gui');

        await r.dereference(async (url) => {
            requestedUrls.push(url);
            return { id: 'trading-system' };
        });

        expect(requestedUrls).toEqual(['./trading-system.arch.json']);
        expect(r.value).toBe('adapted:trading-system');
    });

    it('strips #<unique-id> fragment on plain Resolvable and preserves local #/defs pointers', async () => {
        const urls: string[] = [];
        const crossDoc = new Resolvable<{ ok: boolean }>('https://example.com/control.json#req-1');
        expect(crossDoc.documentReference).toBe('https://example.com/control.json');
        expect(crossDoc.fragment).toBe('req-1');
        await crossDoc.dereference(async (url) => {
            urls.push(url);
            return { ok: true };
        });

        const inDoc = new Resolvable<{ ok: boolean }>('#/defs/local-control');
        await inDoc.dereference(async (url) => {
            urls.push(url);
            return { ok: true };
        });

        expect(urls).toEqual(['https://example.com/control.json', '#/defs/local-control']);
    });
});

