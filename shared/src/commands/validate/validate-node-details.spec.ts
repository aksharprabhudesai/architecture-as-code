import { validateNodeDetails, ArchitectureValidator } from './validate-node-details';
import { SchemaDirectory } from '../../schema-directory';
import { ValidationOutput, ValidationOutcome } from './validation.output';
import { CachingTrackingResolver } from '../../resolver/caching-tracking-resolver';

function makeResolver(dir: SchemaDirectory): CachingTrackingResolver {
    return new CachingTrackingResolver({
        canResolve: () => true,
        resolve: (url: string) => dir.loadDocument(url, 'architecture')
    });
}

vi.mock('../../logger.js', () => ({
    initLogger: () => ({
        info: vi.fn(),
        debug: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
    })
}));

const subArchitecture = {
    '$schema': 'https://example.com/pattern.json',
    nodes: [{ 'unique-id': 'sub-node', 'node-type': 'service', name: 'Sub Node', description: 'Sub' }],
    relationships: []
};

const patternDoc = { $id: 'https://example.com/pattern.json', type: 'object' };

function makeSchemaDirectory(overrides: Partial<{
    loadDocument: ReturnType<typeof vi.fn>,
    getSchema: ReturnType<typeof vi.fn>,
    fork: ReturnType<typeof vi.fn>,
    loadSchemas: ReturnType<typeof vi.fn>,
}> = {}): SchemaDirectory {
    const freshDir = {
        getSchema: vi.fn().mockResolvedValue(undefined),
        loadDocument: vi.fn(),
        fork: vi.fn(),
        loadSchemas: vi.fn().mockResolvedValue(undefined),
        storeDocument: vi.fn(),
        getLoadedSchemas: vi.fn().mockReturnValue([]),
    };
    return {
        getSchema: vi.fn().mockResolvedValue(patternDoc),
        loadDocument: overrides.loadDocument ?? vi.fn().mockResolvedValue(subArchitecture),
        fork: overrides.fork ?? vi.fn().mockReturnValue(freshDir),
        loadSchemas: vi.fn().mockResolvedValue(undefined),
        storeDocument: vi.fn(),
        getLoadedSchemas: vi.fn().mockReturnValue([]),
    } as unknown as SchemaDirectory;
}

function emptyOutcome(): ValidationOutcome {
    return new ValidationOutcome([], [], false, false);
}

function errorOutcome(path: string): ValidationOutcome {
    return new ValidationOutcome(
        [new ValidationOutput('json-schema', 'error', 'sub-arch error', path, undefined)],
        [],
        true,
        false
    );
}

const noop: ArchitectureValidator = vi.fn().mockResolvedValue(emptyOutcome());

describe('validateNodeDetails', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (noop as ReturnType<typeof vi.fn>).mockResolvedValue(emptyOutcome());
    });

    it('returns empty outputs when architecture has no node details', async () => {
        const arch = { nodes: [{ 'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D' }] };
        const dir = makeSchemaDirectory();
        const result = await validateNodeDetails(arch, dir, false, noop, makeResolver(dir));
        expect(result.jsonSchemaOutputs).toHaveLength(0);
        expect(result.hasErrors).toBe(false);
        expect(noop).not.toHaveBeenCalled();
    });

    it('loads sub-architecture and calls recursiveValidator when node has detailed-architecture', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(schemaDir.loadDocument).toHaveBeenCalledWith('https://example.com/sub-arch.json', 'architecture');
        expect(noop).toHaveBeenCalledOnce();
        expect(result.hasErrors).toBe(false);
    });

    it('discovers pattern from $schema of sub-architecture when required-pattern is not set', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        // schemaDir.getSchema should have been called with the $schema URL from subArchitecture
        expect(schemaDir.getSchema).toHaveBeenCalledWith('https://example.com/pattern.json');
        expect(noop).toHaveBeenCalledWith(
            subArchitecture,
            patternDoc,
            expect.anything(),  // fresh schema dir
            false,
            expect.any(CachingTrackingResolver)
        );
    });

    it('uses required-pattern when it is set on the node details', async () => {
        const explicitPatternUrl = 'https://example.com/explicit-pattern.json';
        const explicitPattern = { $id: explicitPatternUrl, type: 'object' };
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: {
                    'detailed-architecture': 'https://example.com/sub-arch.json',
                    'required-pattern': explicitPatternUrl
                }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        (schemaDir.getSchema as ReturnType<typeof vi.fn>).mockResolvedValue(explicitPattern);
        await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(noop).toHaveBeenCalledWith(
            subArchitecture,
            explicitPattern,
            expect.anything(),
            false,
            expect.any(CachingTrackingResolver)
        );
    });

    it('emits error at correct path when sub-architecture cannot be loaded', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/missing-sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory({
            loadDocument: vi.fn().mockRejectedValue(new Error('not found'))
        });
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs).toHaveLength(1);
        expect(result.jsonSchemaOutputs[0].path).toBe('/nodes/0/details/detailed-architecture');
        expect(result.jsonSchemaOutputs[0].message).toContain('not found');
        expect(noop).not.toHaveBeenCalled();
    });

    it('prefixes sub-architecture errors with node path', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        (noop as ReturnType<typeof vi.fn>).mockResolvedValue(errorOutcome('/nodes/0'));
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs).toHaveLength(1);
        expect(result.jsonSchemaOutputs[0].path).toBe('/nodes/0/details/detailed-architecture/nodes/0');
    });

    it('prefixes root path "/" from sub-architecture as just the node path prefix', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        (noop as ReturnType<typeof vi.fn>).mockResolvedValue(errorOutcome('/'));
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.jsonSchemaOutputs[0].path).toBe('/nodes/0/details/detailed-architecture');
    });

    it('skips already-visited architecture URL that is not in active ancestry (sibling deduplication)', async () => {
        const archUrl = 'https://example.com/sub-arch.json';
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': archUrl }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        const references = makeResolver(schemaDir);
        references.markSeen(archUrl);
        const result = await validateNodeDetails(arch, schemaDir, false, noop, references);
        expect(noop).not.toHaveBeenCalled();
        expect(result.hasErrors).toBe(false);
        expect(schemaDir.loadDocument).not.toHaveBeenCalled();
    });

    it('emits a single cycle-detected finding with the cycle path on A -> B -> A', async () => {
        const urlA = 'https://example.com/arch-a.json';
        const urlB = 'https://example.com/arch-b.json';
        const archA = {
            $id: urlA,
            nodes: [{
                'unique-id': 'n-a',
                'node-type': 'service',
                name: 'Node A',
                description: 'References B',
                details: { 'detailed-architecture': urlB }
            }]
        };
        const archB = {
            $id: urlB,
            nodes: [{
                'unique-id': 'n-b',
                'node-type': 'service',
                name: 'Node B',
                description: 'References A (cycle)',
                details: { 'detailed-architecture': urlA }
            }]
        };

        const docs: Record<string, object> = { [urlA]: archA, [urlB]: archB };
        const loadDocument = vi.fn().mockImplementation((url: string) => Promise.resolve(docs[url]));
        const schemaDir = makeSchemaDirectory({
            loadDocument,
            fork: vi.fn().mockImplementation(() => makeSchemaDirectory({ loadDocument }))
        });
        const references = makeResolver(schemaDir);

        const recursiveValidator: ArchitectureValidator = async (subArch, _pattern, dir, dbg, refs) => {
            const subResult = await validateNodeDetails(subArch, dir, dbg, recursiveValidator, refs);
            return new ValidationOutcome(subResult.jsonSchemaOutputs, subResult.spectralOutputs, subResult.hasErrors, subResult.hasWarnings);
        };

        const result = await validateNodeDetails(archA, schemaDir, false, recursiveValidator, references);

        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs).toHaveLength(1);
        expect(result.jsonSchemaOutputs[0].code).toBe('cycle-detected');
        expect(result.jsonSchemaOutputs[0].severity).toBe('error');
        expect(result.jsonSchemaOutputs[0].path).toBe(
            '/nodes/0/details/detailed-architecture/nodes/0/details/detailed-architecture'
        );
        expect(result.jsonSchemaOutputs[0].message).toContain(`${urlA} -> ${urlB} -> ${urlA}`);
    });

    it('validates C once and emits no cycle finding on a diamond graph (A -> B -> C and A -> C)', async () => {
        const urlB = 'https://example.com/arch-b.json';
        const urlC = 'https://example.com/arch-c.json';
        const archA = {
            $id: 'https://example.com/arch-a.json',
            nodes: [
                {
                    'unique-id': 'n-b',
                    'node-type': 'service',
                    name: 'Node B',
                    description: 'References B',
                    details: { 'detailed-architecture': urlB }
                },
                {
                    'unique-id': 'n-c-direct',
                    'node-type': 'service',
                    name: 'Node C Direct',
                    description: 'References C',
                    details: { 'detailed-architecture': urlC }
                }
            ]
        };
        const archB = {
            $id: urlB,
            nodes: [{
                'unique-id': 'n-c-from-b',
                'node-type': 'service',
                name: 'Node C via B',
                description: 'References C',
                details: { 'detailed-architecture': urlC }
            }]
        };
        const archC = {
            $id: urlC,
            nodes: [{ 'unique-id': 'leaf', 'node-type': 'service', name: 'Leaf', description: 'Leaf' }]
        };

        const docs: Record<string, object> = { [urlB]: archB, [urlC]: archC };
        const loadDocument = vi.fn().mockImplementation((url: string) => Promise.resolve(docs[url]));
        const schemaDir = makeSchemaDirectory({
            loadDocument,
            fork: vi.fn().mockImplementation(() => makeSchemaDirectory({ loadDocument }))
        });
        const references = makeResolver(schemaDir);
        const validatedDocs: object[] = [];

        const recursiveValidator: ArchitectureValidator = async (subArch, _pattern, dir, dbg, refs) => {
            validatedDocs.push(subArch);
            const subResult = await validateNodeDetails(subArch, dir, dbg, recursiveValidator, refs);
            return new ValidationOutcome(subResult.jsonSchemaOutputs, subResult.spectralOutputs, subResult.hasErrors, subResult.hasWarnings);
        };

        const result = await validateNodeDetails(archA, schemaDir, false, recursiveValidator, references);

        expect(result.hasErrors).toBe(false);
        expect(result.jsonSchemaOutputs).toHaveLength(0);
        expect(validatedDocs).toEqual([archB, archC]);
        expect(loadDocument).toHaveBeenCalledTimes(2);
    });

    it('validates both nodes when two nodes have detailed-architecture', async () => {
        const arch = {
            nodes: [
                {
                    'unique-id': 'n1',
                    'node-type': 'service',
                    name: 'N1',
                    description: 'D',
                    details: { 'detailed-architecture': 'https://example.com/sub-arch-1.json' }
                },
                {
                    'unique-id': 'n2',
                    'node-type': 'service',
                    name: 'N2',
                    description: 'D',
                    details: { 'detailed-architecture': 'https://example.com/sub-arch-2.json' }
                }
            ]
        };
        const schemaDir = makeSchemaDirectory();
        (noop as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(errorOutcome('/x'))
            .mockResolvedValueOnce(errorOutcome('/y'));

        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(noop).toHaveBeenCalledTimes(2);
        expect(result.jsonSchemaOutputs).toHaveLength(2);
        expect(result.jsonSchemaOutputs[0].path).toBe('/nodes/0/details/detailed-architecture/x');
        expect(result.jsonSchemaOutputs[1].path).toBe('/nodes/1/details/detailed-architecture/y');
    });

    // Covers rocketstack-matt's review comment on PR #2805:
    // https://github.com/finos/architecture-as-code/pull/2805#discussion_r3576885169
    // A failed reference is re-reported at every node that references it, rather than being skipped
    // as a cycle after the first occurrence.
    it('reports a load error for every node sharing the same broken detailed-architecture reference', async () => {
        const brokenUrl = 'https://example.com/missing-shared.json';
        const arch = {
            nodes: [
                {
                    'unique-id': 'n1', 'node-type': 'service', name: 'N1', description: 'D',
                    details: { 'detailed-architecture': brokenUrl }
                },
                {
                    'unique-id': 'n2', 'node-type': 'service', name: 'N2', description: 'D',
                    details: { 'detailed-architecture': brokenUrl }
                }
            ]
        };
        const schemaDir = makeSchemaDirectory({
            loadDocument: vi.fn().mockRejectedValue(new Error('not found'))
        });
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.jsonSchemaOutputs).toHaveLength(2);
        expect(result.jsonSchemaOutputs.map(o => o.path)).toEqual([
            '/nodes/0/details/detailed-architecture',
            '/nodes/1/details/detailed-architecture'
        ]);
    });

    // A loaded but invalid sub-architecture is validated once, so its own errors are reported once,
    // under the first referencing node, and not repeated for every node that references it.
    it('reports the errors of a shared invalid detailed-architecture once', async () => {
        const sharedUrl = 'https://example.com/invalid-shared.json';
        const arch = {
            nodes: [
                {
                    'unique-id': 'n1', 'node-type': 'service', name: 'N1', description: 'D',
                    details: { 'detailed-architecture': sharedUrl }
                },
                {
                    'unique-id': 'n2', 'node-type': 'service', name: 'N2', description: 'D',
                    details: { 'detailed-architecture': sharedUrl }
                }
            ]
        };
        const schemaDir = makeSchemaDirectory();
        (noop as ReturnType<typeof vi.fn>).mockResolvedValue(errorOutcome('/nodes/0'));

        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(noop).toHaveBeenCalledOnce();
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs.map(o => o.path)).toEqual([
            '/nodes/0/details/detailed-architecture/nodes/0'
        ]);
    });

    it('propagates hasWarnings from sub-architecture outcome', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        const warningOutcome = new ValidationOutcome([], [], false, true);
        (noop as ReturnType<typeof vi.fn>).mockResolvedValue(warningOutcome);
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasWarnings).toBe(true);
        expect(result.hasErrors).toBe(false);
    });

    it('returns empty outputs when architecture cannot be parsed as CalmCore', async () => {
        const result = await validateNodeDetails(null as unknown as object, makeSchemaDirectory(), false, noop, new CachingTrackingResolver({ canResolve: () => false, resolve: () => Promise.reject(new Error('unused')) }));
        expect(result.jsonSchemaOutputs).toHaveLength(0);
        expect(result.hasErrors).toBe(false);
        expect(noop).not.toHaveBeenCalled();
    });

    it('emits error at node path when recursiveValidator throws', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        (noop as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('validator exploded'));
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs).toHaveLength(1);
        expect(result.jsonSchemaOutputs[0].path).toBe('/nodes/0/details/detailed-architecture');
        expect(result.jsonSchemaOutputs[0].message).toContain('validator exploded');
    });

    it('validates with undefined pattern when sub-architecture has no $schema and no required-pattern', async () => {
        const subArchNoSchema = {
            nodes: [{ 'unique-id': 'sub-node', 'node-type': 'service', name: 'Sub', description: 'Sub' }],
            relationships: []
        };
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory({ loadDocument: vi.fn().mockResolvedValue(subArchNoSchema) });
        await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(schemaDir.getSchema).not.toHaveBeenCalled();
        expect(noop).toHaveBeenCalledWith(subArchNoSchema, undefined, expect.anything(), false, expect.any(CachingTrackingResolver));
    });

    it('falls back to $schema when required-pattern cannot be resolved', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: {
                    'detailed-architecture': 'https://example.com/sub-arch.json',
                    'required-pattern': 'https://example.com/explicit-pattern.json'
                }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        (schemaDir.getSchema as ReturnType<typeof vi.fn>)
            .mockResolvedValueOnce(undefined)  // required-pattern -> not found
            .mockResolvedValue(patternDoc);    // $schema fallback
        await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(noop).toHaveBeenCalledWith(subArchitecture, patternDoc, expect.anything(), false, expect.any(CachingTrackingResolver));
    });

    it('validates with undefined pattern when $schema lookup throws', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory();
        (schemaDir.getSchema as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('schema lookup failed'));
        await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(noop).toHaveBeenCalledWith(subArchitecture, undefined, expect.anything(), false, expect.any(CachingTrackingResolver));
    });

    it('coerces a non-Error string thrown while loading the sub-architecture', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory({ loadDocument: vi.fn().mockRejectedValue('string load failure') });
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs[0].message).toContain('string load failure');
    });

    // Note: this codebase uses the shared getErrorMessage util (String(error)) rather than
    // JSON.stringify, so a non-Error object throw is coerced to '[object Object]'. The behaviour
    // under test is that a non-Error throw is handled gracefully (an error output, no crash).
    it('coerces a non-Error object thrown while loading the sub-architecture', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory({ loadDocument: vi.fn().mockRejectedValue({ status: 404 }) });
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs[0].message).toContain('[object Object]');
    });

    it('does not throw when a non-stringifiable (circular) value is thrown while loading the sub-architecture', async () => {
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        const arch = {
            nodes: [{
                'unique-id': 'n1', 'node-type': 'service', name: 'N', description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const schemaDir = makeSchemaDirectory({ loadDocument: vi.fn().mockRejectedValue(circular) });
        const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(result.hasErrors).toBe(true);
        expect(result.jsonSchemaOutputs[0].message).toContain('[object Object]');
    });

    it('uses a fresh schema directory (fork) for each sub-architecture', async () => {
        const arch = {
            nodes: [{
                'unique-id': 'n1',
                'node-type': 'service',
                name: 'N',
                description: 'D',
                details: { 'detailed-architecture': 'https://example.com/sub-arch.json' }
            }]
        };
        const freshDir = {
            getSchema: vi.fn().mockResolvedValue(undefined),
            loadDocument: vi.fn(),
            fork: vi.fn(),
            loadSchemas: vi.fn().mockResolvedValue(undefined),
            storeDocument: vi.fn(),
        };
        const schemaDir = makeSchemaDirectory({ fork: vi.fn().mockReturnValue(freshDir) });
        await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
        expect(schemaDir.fork).toHaveBeenCalledOnce();
        // The cache-seeding fork() means the fresh dir is used directly (no re-load of schemas);
        // the recursiveValidator must receive that forked dir.
        expect(noop).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            freshDir,
            false,
            expect.any(CachingTrackingResolver)
        );
    });

    describe('cross-architecture #<unique-id> stubs and deep validation (Issue 27 Option 1)', () => {
        const tradingDoc = {
            nodes: [
                {
                    'unique-id': 'web-gui',
                    'node-type': 'webclient',
                    name: 'Web GUI',
                    description: 'Canonical Web GUI'
                },
                {
                    'unique-id': 'order-api',
                    'node-type': 'service',
                    name: 'Order API',
                    description: 'Canonical Order API'
                }
            ],
            relationships: [
                {
                    'unique-id': 'web-to-order',
                    description: 'Web GUI calls Order API',
                    'relationship-type': {
                        connects: {
                            source: { node: 'web-gui' },
                            destination: { node: 'order-api' }
                        }
                    }
                }
            ]
        };

        const refdataDoc = {
            nodes: [
                {
                    'unique-id': 'accounts-service',
                    'node-type': 'service',
                    name: 'Accounts Service',
                    description: 'Canonical Accounts Service',
                    interfaces: [
                        {
                            'unique-id': 'accounts-https',
                            'definition-url': 'https://calm.finos.org/interfaces/https.json',
                            config: { host: 'accounts.internal', port: 8443 }
                        }
                    ]
                }
            ],
            relationships: []
        };

        it('keeps #<unique-id> stubs opaque by default without loading external documents (Use Case 5)', async () => {
            const arch = {
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'Web GUI Stub',
                        description: 'Stub',
                        details: { 'detailed-architecture': './trading-system.arch.json#web-gui' }
                    }
                ],
                relationships: []
            };
            const loadDocument = vi.fn().mockRejectedValue(new Error('ENOENT'));
            const schemaDir = makeSchemaDirectory({ loadDocument });

            const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
            expect(result.hasErrors).toBe(false);
            expect(result.jsonSchemaOutputs).toEqual([]);
            expect(loadDocument).not.toHaveBeenCalled();
        });

        it('rejects unversioned CALM Hub #<unique-id> references even in default opaque mode (#2682)', async () => {
            const unversionedRef = 'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system#web-gui';
            const arch = {
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'Web GUI Stub',
                        description: 'Stub',
                        details: { 'detailed-architecture': unversionedRef }
                    }
                ],
                relationships: []
            };
            const schemaDir = makeSchemaDirectory();

            const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
            expect(result.hasErrors).toBe(true);
            expect(result.jsonSchemaOutputs.map(o => ({ code: o.code, path: o.path, message: o.message }))).toEqual([
                {
                    code: 'node-details-validation',
                    path: '/nodes/0/details/detailed-architecture',
                    message: `CALM Hub reference '${unversionedRef}' must include an explicit '/versions/<version>' segment.`
                }
            ]);
        });

        it('rejects malformed #<unique-id> syntax with an exact message', async () => {
            const arch = {
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'Web GUI Stub',
                        description: 'Stub',
                        details: { 'detailed-architecture': './trading-system.arch.json#' }
                    }
                ],
                relationships: []
            };
            const schemaDir = makeSchemaDirectory();

            const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir));
            expect(result.hasErrors).toBe(true);
            expect(result.jsonSchemaOutputs.map(o => ({ code: o.code, path: o.path, message: o.message }))).toEqual([
                {
                    code: 'node-details-validation',
                    path: '/nodes/0/details/detailed-architecture',
                    message: 'Invalid detailed-architecture reference \'./trading-system.arch.json#\': expected \'<document>\' or \'<document>#<unique-id>\'.'
                }
            ]);
        });

        it('resolves target architectures once and validates stubs + flow transitions when deep is true', async () => {
            const docs: Record<string, object> = {
                './trading-system.arch.json': tradingDoc,
                './refdata-system.arch.json': refdataDoc
            };
            const loadDocument = vi.fn().mockImplementation((url: string) => Promise.resolve(docs[url]));
            const schemaDir = makeSchemaDirectory({ loadDocument });
            const arch = {
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'Web GUI Stub',
                        description: 'Stub',
                        details: { 'detailed-architecture': './trading-system.arch.json#web-gui' }
                    },
                    {
                        'unique-id': 'accounts-service',
                        'node-type': 'service',
                        name: 'Accounts Service Stub',
                        description: 'Stub with interface stub',
                        interfaces: [{ 'unique-id': 'accounts-https' }],
                        details: { 'detailed-architecture': './refdata-system.arch.json#accounts-service' }
                    }
                ],
                relationships: [],
                flows: [
                    {
                        'unique-id': 'order-lookup-flow',
                        name: 'Order Lookup Flow',
                        description: 'Cross-architecture flow',
                        transitions: [
                            {
                                'relationship-unique-id': './trading-system.arch.json#web-to-order',
                                'sequence-number': 1,
                                description: 'Web GUI calls Order API'
                            }
                        ]
                    }
                ]
            };

            const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir), true);
            expect(result.hasErrors).toBe(false);
            expect(result.jsonSchemaOutputs).toEqual([]);
            expect(loadDocument).toHaveBeenCalledTimes(2);
            expect(loadDocument).toHaveBeenCalledWith('./trading-system.arch.json', 'architecture');
            expect(loadDocument).toHaveBeenCalledWith('./refdata-system.arch.json', 'architecture');
        });

        it('validates every #<unique-id> stub even when two stubs share the same target document', async () => {
            const loadDocument = vi.fn().mockResolvedValue(tradingDoc);
            const schemaDir = makeSchemaDirectory({ loadDocument });
            const arch = {
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'Valid Stub',
                        description: 'Valid',
                        details: { 'detailed-architecture': './trading-system.arch.json#web-gui' }
                    },
                    {
                        'unique-id': 'missing-stub',
                        'node-type': 'service',
                        name: 'Broken Stub',
                        description: 'Points to missing node in same doc',
                        details: { 'detailed-architecture': './trading-system.arch.json#does-not-exist' }
                    }
                ],
                relationships: []
            };

            const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir), true);
            expect(loadDocument).toHaveBeenCalledOnce();
            expect(noop).toHaveBeenCalledOnce();
            expect(result.hasErrors).toBe(true);
            expect(result.jsonSchemaOutputs.map(o => ({ code: o.code, path: o.path, message: o.message }))).toEqual([
                {
                    code: 'node-details-validation',
                    path: '/nodes/1/details/detailed-architecture',
                    message: 'Referenced node \'does-not-exist\' was not found in detailed-architecture \'./trading-system.arch.json\'.'
                }
            ]);
        });

        it('detects node-type drift, stub interface drift, and missing cross-document flow relationships in deep mode', async () => {
            const docs: Record<string, object> = {
                './trading-system.arch.json': tradingDoc,
                './refdata-system.arch.json': refdataDoc
            };
            const loadDocument = vi.fn().mockImplementation((url: string) => Promise.resolve(docs[url]));
            const schemaDir = makeSchemaDirectory({ loadDocument });
            const arch = {
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'service',
                        name: 'Drifted Web GUI Stub',
                        description: 'Wrong node-type',
                        details: { 'detailed-architecture': './trading-system.arch.json#web-gui' }
                    },
                    {
                        'unique-id': 'accounts-service',
                        'node-type': 'service',
                        name: 'Drifted Accounts Stub',
                        description: 'Wrong interface stub id',
                        interfaces: [{ 'unique-id': 'stale-grpc-port' }],
                        details: { 'detailed-architecture': './refdata-system.arch.json#accounts-service' }
                    }
                ],
                relationships: [],
                flows: [
                    {
                        'unique-id': 'broken-flow',
                        name: 'Broken Flow',
                        description: 'References missing relationship',
                        transitions: [
                            {
                                'relationship-unique-id': './trading-system.arch.json#missing-rel',
                                'sequence-number': 1,
                                description: 'Missing transition'
                            }
                        ]
                    }
                ]
            };

            const result = await validateNodeDetails(arch, schemaDir, false, noop, makeResolver(schemaDir), true);
            expect(result.hasErrors).toBe(true);
            expect(result.jsonSchemaOutputs.map(o => ({ code: o.code, path: o.path, message: o.message }))).toEqual([
                {
                    code: 'node-details-stub-drift',
                    path: '/nodes/0/node-type',
                    message: 'Stub node \'web-gui\' has node-type \'service\', which does not match canonical node \'web-gui\' node-type \'webclient\' in \'./trading-system.arch.json\'.'
                },
                {
                    code: 'node-details-stub-drift',
                    path: '/nodes/1/interfaces/0/unique-id',
                    message: 'Stub node \'accounts-service\' declares interface \'stale-grpc-port\', which does not exist on canonical node \'accounts-service\' in \'./refdata-system.arch.json\'.'
                },
                {
                    code: 'flow-reference-validation',
                    path: '/flows/0/transitions/0/relationship-unique-id',
                    message: 'Referenced relationship \'missing-rel\' was not found in architecture \'./trading-system.arch.json\'.'
                }
            ]);
        });
    });
});
