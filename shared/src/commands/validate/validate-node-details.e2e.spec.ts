import { describe, it, expect, beforeEach } from 'vitest';
import path from 'path';
import { validate } from './validate.js';
import { ValidationOutcome } from './validation.output.js';
import { FileSystemDocumentLoader } from '../../document-loader/file-system-document-loader.js';
import { InMemoryDocumentLoader } from '../../test/in-memory-document-loader.js';
import { SchemaDirectory } from '../../schema-directory.js';
import { calmSchemaDir } from '../../test/test-utils';

const schemaDir = calmSchemaDir();
const draft202603SchemaDir = path.resolve(__dirname, '../../../../calm/draft/2026-03/meta');

const CYCLIC_ARCH_URL = 'https://calm.example.com/cyclic-arch.json';
const NESTED_ARCH_URL = 'https://calm.example.com/nested-arch.json';

function nodeWithDetail(detailUrl: string) {
    return {
        'unique-id': 'svc',
        'node-type': 'service',
        name: 'Service',
        description: 'a service with detailed architecture',
        details: { 'detailed-architecture': detailUrl }
    };
}

const topArchWithCycle = {
    'unique-id': 'top-cyclic',
    nodes: [nodeWithDetail(CYCLIC_ARCH_URL)],
    relationships: []
};

// The sub-architecture references itself, forming a cycle.
const cyclicSubArch = {
    'unique-id': 'cyclic-sub',
    nodes: [nodeWithDetail(CYCLIC_ARCH_URL)],
    relationships: []
};

const topArchNested = {
    'unique-id': 'top-nested',
    nodes: [nodeWithDetail(NESTED_ARCH_URL)],
    relationships: []
};

// A well-formed nested sub-architecture (no cycle, no errors).
const nestedSubArch = {
    'unique-id': 'nested-sub',
    nodes: [
        { 'unique-id': 'db', 'node-type': 'database', name: 'DB', description: 'a database' }
    ],
    relationships: []
};

describe('validate node-details E2E', () => {
    function schemaDirectoryWith(docs: Record<string, object>): SchemaDirectory {
        const fsLoader = new FileSystemDocumentLoader([schemaDir], false);
        return new SchemaDirectory(new InMemoryDocumentLoader(docs, fsLoader));
    }

    let schemaDirectory: SchemaDirectory;

    beforeEach(async () => {
        schemaDirectory = schemaDirectoryWith({
            [CYCLIC_ARCH_URL]: cyclicSubArch,
            [NESTED_ARCH_URL]: nestedSubArch
        });
        await schemaDirectory.loadSchemas();
    });

    it('terminates and reports a cycle-detected error on a cyclic detailed-architecture', async () => {
        // Regression guard for the cycle bug: a pattern-less architecture whose
        // detailed-architecture references itself must terminate and emit cycle-detected.
        const outcome = await validate(topArchWithCycle, undefined, undefined, schemaDirectory, false);
        expect(outcome).toBeDefined();
        expect(outcome.hasErrors).toBe(true);
        const cycleOutputs = outcome.jsonSchemaValidationOutputs.filter(o => o.code === 'cycle-detected');
        expect(cycleOutputs).toHaveLength(1);
        expect(cycleOutputs[0].path).toBe(
            '/nodes/0/details/detailed-architecture/nodes/0/details/detailed-architecture'
        );
        expect(cycleOutputs[0].message).toContain(`${CYCLIC_ARCH_URL} -> ${CYCLIC_ARCH_URL}`);
    }, 10000);

    it('recursively validates a well-formed nested detailed-architecture', async () => {
        const outcome = await validate(topArchNested, undefined, undefined, schemaDirectory, false);
        expect(outcome).toBeDefined();
        expect(outcome.hasErrors).toBe(false);
    });

    it('surfaces errors from an invalid nested detailed-architecture with a prefixed path', async () => {
        const invalidNested = {
            'unique-id': 'invalid-sub',
            nodes: [
                // node-type is required by the core schema; omit it to force an error
                { 'unique-id': 'broken', name: 'Broken', description: 'missing node-type' }
            ],
            relationships: []
        };
        schemaDirectory = schemaDirectoryWith({ [NESTED_ARCH_URL]: invalidNested });
        await schemaDirectory.loadSchemas();

        const outcome = await validate(topArchNested, undefined, undefined, schemaDirectory, false);
        expect(outcome.hasErrors).toBe(true);
        const prefixed = outcome.jsonSchemaValidationOutputs.some(o =>
            o.path.startsWith('/nodes/0/details/detailed-architecture')
        );
        expect(prefixed).toBe(true);
    });

    it('reports the errors of an invalid detailed-architecture once when two nodes reference it', async () => {
        const invalidNested = {
            'unique-id': 'invalid-sub',
            nodes: [
                { 'unique-id': 'broken', name: 'Broken', description: 'missing node-type' }
            ],
            relationships: []
        };
        const topArchSharingOneDetail = {
            'unique-id': 'top-shared',
            nodes: [
                { ...nodeWithDetail(NESTED_ARCH_URL), 'unique-id': 'svc-a' },
                { ...nodeWithDetail(NESTED_ARCH_URL), 'unique-id': 'svc-b' }
            ],
            relationships: []
        };
        const subArchOutputs = (outcome: ValidationOutcome) =>
            [...outcome.jsonSchemaValidationOutputs, ...outcome.spectralSchemaValidationOutputs]
                .filter(o => o.path.includes('/details/detailed-architecture'));

        schemaDirectory = schemaDirectoryWith({ [NESTED_ARCH_URL]: invalidNested });
        await schemaDirectory.loadSchemas();
        const singleReference = subArchOutputs(await validate(topArchNested, undefined, undefined, schemaDirectory, false));

        schemaDirectory = schemaDirectoryWith({ [NESTED_ARCH_URL]: invalidNested });
        await schemaDirectory.loadSchemas();
        const sharedReference = subArchOutputs(await validate(topArchSharingOneDetail, undefined, undefined, schemaDirectory, false));

        expect(singleReference.length).toBeGreaterThan(0);
        expect(sharedReference.map(o => o.path)).toEqual(singleReference.map(o => o.path));
    });

    describe('Issue 27 Option 1 E2E (TraderX web-gui + RefData accounts-service + draft 2026-03 schemas)', () => {
        const DRAFT_CORE_SCHEMA = 'https://calm.finos.org/draft/2026-03/meta/core.json';

        const tradingSystemArch = {
            $schema: DRAFT_CORE_SCHEMA,
            nodes: [
                {
                    'unique-id': 'trader',
                    'node-type': 'actor',
                    name: 'Trader',
                    description: 'Human trader'
                },
                {
                    'unique-id': 'web-gui',
                    'node-type': 'webclient',
                    name: 'TraderX Web GUI',
                    description: 'Canonical front-end web application'
                }
            ],
            relationships: [
                {
                    'unique-id': 'trader-to-web-gui',
                    description: 'Trader uses Web GUI',
                    'relationship-type': {
                        interacts: {
                            actor: 'trader',
                            nodes: ['web-gui']
                        }
                    }
                }
            ]
        };

        const refDataSystemArch = {
            $schema: DRAFT_CORE_SCHEMA,
            nodes: [
                {
                    'unique-id': 'accounts-service',
                    'node-type': 'service',
                    name: 'Accounts Service',
                    description: 'Canonical Reference Data accounts microservice',
                    interfaces: [
                        {
                            'unique-id': 'accounts-https',
                            host: 'accounts.refdata.internal',
                            port: 8443
                        }
                    ]
                },
                {
                    'unique-id': 'accounts-db',
                    'node-type': 'database',
                    name: 'Accounts DB',
                    description: 'Accounts backing store'
                }
            ],
            relationships: [
                {
                    'unique-id': 'accounts-to-db',
                    description: 'Accounts Service queries Accounts DB',
                    'relationship-type': {
                        connects: {
                            source: { node: 'accounts-service' },
                            destination: { node: 'accounts-db' }
                        }
                    }
                }
            ]
        };

        const traderxIntegrationArch = {
            $schema: DRAFT_CORE_SCHEMA,
            nodes: [
                {
                    'unique-id': 'web-gui',
                    'node-type': 'webclient',
                    name: 'TraderX Web GUI (stub)',
                    description: 'Local stub for Trading System web-gui',
                    details: {
                        'detailed-architecture': 'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system/versions/1.0.0#web-gui'
                    }
                },
                {
                    'unique-id': 'accounts-service',
                    'node-type': 'service',
                    name: 'Accounts Service (stub)',
                    description: 'Local stub for RefData accounts-service with interface stub',
                    interfaces: [
                        { 'unique-id': 'accounts-https' }
                    ],
                    details: {
                        'detailed-architecture': 'https://hub.example.com/calm/namespaces/refdata/architectures/refdata-system/versions/2.1.0#accounts-service'
                    }
                }
            ],
            relationships: [
                {
                    'unique-id': 'web-gui-to-accounts',
                    description: 'Web GUI fetches account reference data',
                    'relationship-type': {
                        connects: {
                            source: { node: 'web-gui' },
                            destination: {
                                node: 'accounts-service',
                                interfaces: ['accounts-https']
                            }
                        }
                    }
                }
            ],
            flows: [
                {
                    'unique-id': 'account-lookup-flow',
                    name: 'Account Lookup Flow',
                    description: 'Trader opens Web GUI which queries RefData Accounts Service',
                    transitions: [
                        {
                            'relationship-unique-id': 'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system/versions/1.0.0#trader-to-web-gui',
                            'sequence-number': 1,
                            description: 'Trader interacts with Web GUI'
                        },
                        {
                            'relationship-unique-id': 'web-gui-to-accounts',
                            'sequence-number': 2,
                            description: 'Web GUI connects to Accounts Service'
                        }
                    ]
                }
            ]
        };

        async function draftSchemaDirWith(docs: Record<string, object>): Promise<SchemaDirectory> {
            const fsLoader = new FileSystemDocumentLoader([draft202603SchemaDir], false, undefined, false);
            const dir = new SchemaDirectory(new InMemoryDocumentLoader(docs, fsLoader));
            await dir.loadSchemas();
            return dir;
        }

        it('passes basic validation against draft 2026-03 core.json & flow.json without external documents loaded (Use Case 5)', async () => {
            const dir = await draftSchemaDirWith({});
            const outcome = await validate(traderxIntegrationArch, undefined, undefined, dir, false);

            expect(outcome.hasErrors).toBe(false);
            expect(outcome.jsonSchemaValidationOutputs).toEqual([]);
            expect(outcome.spectralSchemaValidationOutputs).toEqual([]);
        });

        it('rejects unversioned CALM Hub URLs in both draft 2026-03 JSON Schema and Spectral/semantic checks (#2682)', async () => {
            const dir = await draftSchemaDirWith({});
            const unversionedArch = {
                ...traderxIntegrationArch,
                nodes: [
                    {
                        ...traderxIntegrationArch.nodes[0],
                        details: {
                            'detailed-architecture': 'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system#web-gui'
                        }
                    },
                    traderxIntegrationArch.nodes[1]
                ]
            };

            const outcome = await validate(unversionedArch, undefined, undefined, dir, false);
            expect(outcome.hasErrors).toBe(true);
            // Rejected by both draft 2026-03 JSON Schema (if/then pattern) and NodeDetailsValidationRule
            expect(
                outcome.jsonSchemaValidationOutputs.some(o =>
                    o.code === 'json-schema'
                    && o.path === '/nodes/0/details/detailed-architecture'
                )
            ).toBe(true);
            expect(
                outcome.jsonSchemaValidationOutputs.some(o =>
                    o.code === 'node-details-validation'
                    && o.path === '/nodes/0/details/detailed-architecture'
                    && o.message === 'CALM Hub reference \'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system#web-gui\' must include an explicit \'/versions/<version>\' segment.'
                )
            ).toBe(true);
        });

        it('passes deep validation when canonical nodes, interface stubs, and cross-document flow relationships match', async () => {
            const dir = await draftSchemaDirWith({
                'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system/versions/1.0.0': tradingSystemArch,
                'https://hub.example.com/calm/namespaces/refdata/architectures/refdata-system/versions/2.1.0': refDataSystemArch
            });
            const outcome = await validate(traderxIntegrationArch, undefined, undefined, dir, false, undefined, { deep: true });

            expect(outcome.hasErrors).toBe(false);
            expect(outcome.jsonSchemaValidationOutputs).toEqual([]);
            expect(outcome.spectralSchemaValidationOutputs).toEqual([]);
        });
    });
});
