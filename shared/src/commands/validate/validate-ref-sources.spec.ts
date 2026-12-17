import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { InMemoryDocumentLoader } from '../../document-loader/in-memory-document-loader';
import { SchemaDirectory } from '../../schema-directory';
import { validate } from './validate-core';

const DRAFT_META_DIR = path.resolve(__dirname, '../../../../calm/draft/2026-03/meta');

function loadDraftMetaSchemas(): Record<string, object> {
    const schemas: Record<string, object> = {};
    for (const file of readdirSync(DRAFT_META_DIR).filter(f => f.endsWith('.json'))) {
        const parsed = JSON.parse(readFileSync(path.join(DRAFT_META_DIR, file), 'utf8')) as { $id: string };
        schemas[parsed.$id] = parsed;
    }
    return schemas;
}

const DRAFT_CORE_SCHEMA_ID = 'https://calm.finos.org/draft/2026-03/meta/core.json';
const DRAFT_FLOW_SCHEMA_ID = 'https://calm.finos.org/draft/2026-03/meta/flow.json';

const canonicalRefDataArch = {
    $schema: DRAFT_CORE_SCHEMA_ID,
    $id: 'https://hub.example.com/calm/namespaces/banking.refdata/architectures/account-refdata/versions/1.0.0',
    nodes: [
        {
            'unique-id': 'accounts-service',
            'node-type': 'service',
            name: 'Accounts Reference Data Service',
            description: 'Canonical accounts service',
            interfaces: [
                { 'unique-id': 'modern-rest-v2', host: 'accounts.bank.internal', port: 8443 },
                { 'unique-id': 'legacy-soap-v1', host: 'accounts-soap.bank.internal', port: 8444 },
            ],
        },
        {
            'unique-id': 'accounts-postgres-db',
            'node-type': 'database',
            name: 'Accounts PostgreSQL DB',
            description: 'Internal persistence store',
        },
    ],
    relationships: [
        {
            'unique-id': 'accounts-service-to-postgres',
            description: 'Accounts service reads canonical account records',
            protocol: 'JDBC',
            'relationship-type': {
                connects: {
                    source: { node: 'accounts-service' },
                    destination: { node: 'accounts-postgres-db' },
                },
            },
        },
    ],
};

async function buildSchemaDirectory(extraDocs: Record<string, object> = {}) {
    const docs = { ...loadDraftMetaSchemas(), ...extraDocs };
    const loader = new InMemoryDocumentLoader(docs);
    const loadSpy = vi.spyOn(loader, 'loadMissingDocument');
    const dir = new SchemaDirectory(loader);
    await dir.loadSchemas();
    return { dir, loadSpy };
}

describe('ref-source and cross-document flow validation', () => {
    it('passes shallow offline validation when external target documents are absent', async () => {
        const { dir } = await buildSchemaDirectory();
        const consumerArch = {
            $schema: DRAFT_CORE_SCHEMA_ID,
            nodes: [
                {
                    'unique-id': 'statement-service',
                    'node-type': 'service',
                    name: 'Statement Service',
                    description: 'Generates monthly statements',
                },
                {
                    'unique-id': 'accounts-service',
                    'node-type': 'service',
                    name: 'Accounts Service (Stub)',
                    description: 'External peer stub',
                    'ref-source': './account-refdata.arch.json#accounts-service',
                    interfaces: [{ 'unique-id': 'modern-rest-v2' }],
                },
            ],
            relationships: [
                {
                    'unique-id': 'fetch-account-details',
                    'relationship-type': {
                        connects: {
                            source: { node: 'statement-service' },
                            destination: { node: 'accounts-service', interfaces: ['modern-rest-v2'] },
                        },
                    },
                },
            ],
            flows: [
                {
                    'unique-id': 'monthly-statement-flow',
                    name: 'Monthly Statement Flow',
                    description: 'Spans statement generator and account refdata',
                    transitions: [
                        {
                            'relationship-unique-id': 'fetch-account-details',
                            'sequence-number': 1,
                            description: 'Call accounts service',
                        },
                        {
                            'relationship-unique-id': './account-refdata.arch.json#accounts-service-to-postgres',
                            'sequence-number': 2,
                            description: 'Accounts service queries database',
                        },
                    ],
                },
            ],
        };

        const coreSchema = await dir.getSchema(DRAFT_CORE_SCHEMA_ID);
        const outcome = await validate(consumerArch, coreSchema, undefined, dir);
        expect(outcome.hasErrors).toBe(false);
    });

    it('fails shallow validation immediately on unversioned/latest Hub URLs and CURIEs', async () => {
        const { dir } = await buildSchemaDirectory();
        const invalidArch = {
            nodes: [
                {
                    'unique-id': 'statement-service',
                    'node-type': 'service',
                    name: 'Statement Service',
                    description: 'Generates statements',
                },
                {
                    'unique-id': 'accounts-service',
                    'node-type': 'service',
                    name: 'Accounts Service',
                    description: 'Stub with unversioned Hub ref',
                    'ref-source': 'https://hub.example.com/calm/namespaces/refdata/architectures/accounts#accounts-service',
                },
            ],
            relationships: [
                {
                    'unique-id': 'fetch-accounts',
                    'relationship-type': {
                        connects: {
                            source: { node: 'statement-service' },
                            destination: { node: 'accounts-service' },
                        },
                    },
                },
            ],
            flows: [
                {
                    'unique-id': 'bad-flow',
                    name: 'Bad Flow',
                    description: 'Uses @latest CURIE',
                    transitions: [
                        {
                            'relationship-unique-id': 'refdata:architectures:accounts@latest#accounts-service-to-postgres',
                            'sequence-number': 1,
                            description: 'Invalid latest CURIE',
                        },
                    ],
                },
            ],
        };

        const outcome = await validate(invalidArch, undefined, undefined, dir);
        expect(outcome.hasErrors).toBe(true);
        const messages = outcome.spectralSchemaValidationOutputs.map(o => o.message);
        expect(messages).toContain(
            'CALM Hub reference \'https://hub.example.com/calm/namespaces/refdata/architectures/accounts#accounts-service\' must specify an explicit version (\'.../versions/{version}#accounts-service\'); unversioned or \'latest\' references are not permitted.'
        );
        expect(messages).toContain(
            'CALM Hub CURIE reference \'refdata:architectures:accounts@latest#accounts-service-to-postgres\' must specify an explicit version (e.g. \'refdata:architectures:accounts@1.0.0#accounts-service-to-postgres\').'
        );
    });

    it('resolves sibling ref-source stubs and cross-doc flows while loading the shared target file once', async () => {
        const { dir, loadSpy } = await buildSchemaDirectory({
            './account-refdata.arch.json': canonicalRefDataArch,
        });
        const consumerArch = {
            $schema: DRAFT_CORE_SCHEMA_ID,
            nodes: [
                {
                    'unique-id': 'statement-service',
                    'node-type': 'service',
                    name: 'Statement Service',
                    description: 'Generates statements',
                },
                {
                    'unique-id': 'accounts-rest-stub',
                    'node-type': 'service',
                    name: 'Accounts REST Stub',
                    description: 'Uses modern REST interface',
                    'ref-source': './account-refdata.arch.json#accounts-service',
                    interfaces: [{ 'unique-id': 'modern-rest-v2' }],
                },
                {
                    'unique-id': 'accounts-db-readonly-stub',
                    'node-type': 'database',
                    name: 'Accounts DB Stub',
                    description: 'Sibling stub pointing into the same target document',
                    'ref-source': './account-refdata.arch.json#accounts-postgres-db',
                },
            ],
            relationships: [
                {
                    'unique-id': 'stmt-to-rest',
                    'relationship-type': {
                        connects: {
                            source: { node: 'statement-service' },
                            destination: { node: 'accounts-rest-stub', interfaces: ['modern-rest-v2'] },
                        },
                    },
                },
                {
                    'unique-id': 'stmt-to-db',
                    'relationship-type': {
                        connects: {
                            source: { node: 'statement-service' },
                            destination: { node: 'accounts-db-readonly-stub' },
                        },
                    },
                },
            ],
            flows: [
                {
                    'unique-id': 'statement-flow',
                    name: 'Statement Flow',
                    description: 'Cross-doc flow',
                    transitions: [
                        {
                            'relationship-unique-id': 'stmt-to-rest',
                            'sequence-number': 1,
                            description: 'Call REST v2',
                        },
                        {
                            'relationship-unique-id': './account-refdata.arch.json#accounts-service-to-postgres',
                            'sequence-number': 2,
                            description: 'Read account row',
                        },
                    ],
                },
            ],
        };

        const coreSchema = await dir.getSchema(DRAFT_CORE_SCHEMA_ID);
        const outcome = await validate(consumerArch, coreSchema, undefined, dir, false, undefined, { resolveReferences: true });
        expect(outcome.hasErrors).toBe(false);

        const targetLoads = loadSpy.mock.calls.filter(([id]) => id === './account-refdata.arch.json');
        expect(targetLoads).toHaveLength(1);
    });

    it('detects node-type drift, missing stub interfaces, missing target nodes, and missing cross-doc flow relationships', async () => {
        const { dir } = await buildSchemaDirectory({
            './account-refdata.arch.json': canonicalRefDataArch,
        });
        const driftedArch = {
            $schema: DRAFT_CORE_SCHEMA_ID,
            nodes: [
                {
                    'unique-id': 'statement-service',
                    'node-type': 'service',
                    name: 'Statement Service',
                    description: 'Generates statements',
                },
                {
                    'unique-id': 'accounts-service',
                    'node-type': 'database',
                    name: 'Drifted Stub',
                    description: 'Wrong node-type and deleted v0-api interface',
                    'ref-source': './account-refdata.arch.json#accounts-service',
                    interfaces: [{ 'unique-id': 'v0-api' }],
                },
                {
                    'unique-id': 'ghost-node',
                    'node-type': 'service',
                    name: 'Ghost Stub',
                    description: 'Points to nonexistent target node',
                    'ref-source': './account-refdata.arch.json#deleted-service',
                },
            ],
            relationships: [
                {
                    'unique-id': 'stmt-to-accounts',
                    'relationship-type': {
                        connects: {
                            source: { node: 'statement-service' },
                            destination: { node: 'accounts-service', interfaces: ['v0-api'] },
                        },
                    },
                },
                {
                    'unique-id': 'stmt-to-ghost',
                    'relationship-type': {
                        connects: {
                            source: { node: 'statement-service' },
                            destination: { node: 'ghost-node' },
                        },
                    },
                },
            ],
            flows: [
                {
                    'unique-id': 'broken-flow',
                    name: 'Broken Flow',
                    description: 'References deleted relationship',
                    transitions: [
                        {
                            'relationship-unique-id': './account-refdata.arch.json#deleted-relationship',
                            'sequence-number': 1,
                            description: 'Broken hop',
                        },
                    ],
                },
            ],
        };

        const coreSchema = await dir.getSchema(DRAFT_CORE_SCHEMA_ID);
        const outcome = await validate(driftedArch, coreSchema, undefined, dir, false, undefined, { resolveReferences: true });
        expect(outcome.hasErrors).toBe(true);

        const byCode = Object.fromEntries(outcome.jsonSchemaValidationOutputs.map(o => [o.code, o]));
        expect(byCode['ref-source-node-type-mismatch']?.message).toBe(
            'Stub node \'accounts-service\' has node-type \'database\', which does not match canonical node \'accounts-service\' node-type \'service\' in \'./account-refdata.arch.json\'.'
        );
        expect(byCode['ref-source-node-type-mismatch']?.path).toBe('/nodes/1/node-type');

        expect(byCode['ref-source-interface-not-found']?.message).toBe(
            'Stub interface \'v0-api\' on node \'accounts-service\' does not exist on canonical node \'accounts-service\' in \'./account-refdata.arch.json\'.'
        );
        expect(byCode['ref-source-interface-not-found']?.path).toBe('/nodes/1/interfaces/0/unique-id');

        expect(byCode['ref-source-target-not-found']?.message).toBe(
            'Referenced node \'deleted-service\' does not exist in \'./account-refdata.arch.json\'.'
        );
        expect(byCode['flow-relationship-ref-not-found']?.message).toBe(
            'Referenced relationship \'deleted-relationship\' does not exist in \'./account-refdata.arch.json\'.'
        );
    });

    it('detects ref-source cycles across documents', async () => {
        const docA = {
            $id: 'arch-a.json',
            nodes: [
                {
                    'unique-id': 'node-a',
                    'node-type': 'service',
                    name: 'Node A',
                    description: 'Cycles with B',
                    'ref-source': 'arch-b.json#node-b',
                },
            ],
            relationships: [],
        };
        const docB = {
            $id: 'arch-b.json',
            nodes: [
                {
                    'unique-id': 'node-b',
                    'node-type': 'service',
                    name: 'Node B',
                    description: 'Cycles back to A',
                    'ref-source': 'arch-a.json#node-a',
                },
            ],
            relationships: [],
        };
        const { dir } = await buildSchemaDirectory({ 'arch-a.json': docA, 'arch-b.json': docB });

        const outcome = await validate(docA, undefined, undefined, dir, false, undefined, { resolveReferences: true });
        expect(outcome.hasErrors).toBe(true);
        expect(outcome.jsonSchemaValidationOutputs[0]?.code).toBe('ref-source-cycle-detected');
        expect(outcome.jsonSchemaValidationOutputs[0]?.message).toBe(
            'Cyclic ref-source reference detected: arch-a.json#node-a -> arch-b.json#node-b -> arch-a.json#node-a'
        );
    });

    it('validates standalone flow.json documents offline and with --resolve-references', async () => {
        const { dir } = await buildSchemaDirectory({
            './account-refdata.arch.json': canonicalRefDataArch,
        });
        const flowSchema = await dir.getSchema(DRAFT_FLOW_SCHEMA_ID);
        const validStandaloneFlow = {
            $schema: DRAFT_FLOW_SCHEMA_ID,
            $id: 'https://hub.example.com/calm/namespaces/banking.statements/flows/monthly-statement/versions/1.0.0',
            'unique-id': 'monthly-statement',
            name: 'Monthly Statement Flow',
            description: 'Standalone cross-architecture business flow',
            transitions: [
                {
                    'relationship-unique-id': './account-refdata.arch.json#accounts-service-to-postgres',
                    'sequence-number': 1,
                    description: 'Accounts service queries canonical PostgreSQL store',
                },
            ],
        };

        const offlineOutcome = await validate(validStandaloneFlow, flowSchema, undefined, dir);
        expect(offlineOutcome.hasErrors).toBe(false);

        const resolvedOutcome = await validate(validStandaloneFlow, flowSchema, undefined, dir, false, undefined, {
            resolveReferences: true,
        });
        expect(resolvedOutcome.hasErrors).toBe(false);

        const brokenFlow = {
            ...validStandaloneFlow,
            transitions: [
                {
                    'relationship-unique-id': './account-refdata.arch.json#missing-rel',
                    'sequence-number': 1,
                    description: 'Broken cross-doc transition',
                },
            ],
        };
        const brokenOutcome = await validate(brokenFlow, flowSchema, undefined, dir, false, undefined, {
            resolveReferences: true,
        });
        expect(brokenOutcome.hasErrors).toBe(true);
        expect(brokenOutcome.jsonSchemaValidationOutputs[0]?.message).toBe(
            'Referenced relationship \'missing-rel\' does not exist in \'./account-refdata.arch.json\'.'
        );
        expect(brokenOutcome.jsonSchemaValidationOutputs[0]?.path).toBe('/transitions/0/relationship-unique-id');
    });

    it('rejects same-document ref-source references across sibling nodes in the same architecture', async () => {
        const sameDocId = 'https://hub.example.com/calm/namespaces/banking/architectures/statements/versions/1.0.0';
        const sameDocArch = {
            $id: sameDocId,
            nodes: [
                {
                    'unique-id': 'primary-svc',
                    'node-type': 'service',
                    name: 'Primary Service',
                    description: 'Canonical in same document',
                },
                {
                    'unique-id': 'duplicate-stub',
                    'node-type': 'service',
                    name: 'Duplicate Stub',
                    description: 'Illegally points to sibling in same document',
                    'ref-source': './same-doc.arch.json#primary-svc',
                },
            ],
            relationships: [],
        };
        const { dir } = await buildSchemaDirectory({ './same-doc.arch.json': sameDocArch });

        const outcome = await validate(sameDocArch, undefined, undefined, dir, false, undefined, { resolveReferences: true });
        expect(outcome.hasErrors).toBe(true);
        expect(outcome.jsonSchemaValidationOutputs[0]?.code).toBe('ref-source-same-document');
        expect(outcome.jsonSchemaValidationOutputs[0]?.message).toBe(
            `Node 'duplicate-stub' cannot reference node 'primary-svc' in the same document '${sameDocId}' via ref-source.`
        );
    });

    it('follows chained ref-source hops (A -> B -> C) to the terminal canonical node and surfaces transitive errors', async () => {
        const intermediateArch = {
            $id: 'https://hub.example.com/calm/namespaces/banking.domain/architectures/aggregator/versions/1.0.0',
            nodes: [
                {
                    'unique-id': 'accounts-mid',
                    'node-type': 'service',
                    name: 'Intermediate Accounts Stub',
                    description: 'Only declares legacy-soap-v1 locally while forwarding to canonical',
                    'ref-source': '../refdata/account-refdata.arch.json#accounts-service',
                    interfaces: [{ 'unique-id': 'legacy-soap-v1' }],
                },
                {
                    'unique-id': 'broken-mid',
                    'node-type': 'service',
                    name: 'Broken Intermediate Stub',
                    description: 'Forwards to missing canonical node',
                    'ref-source': '../refdata/account-refdata.arch.json#deleted-canonical',
                },
            ],
            relationships: [],
        };
        const { dir } = await buildSchemaDirectory({
            './domain/aggregator.arch.json': intermediateArch,
            './refdata/account-refdata.arch.json': canonicalRefDataArch,
        });

        const validChainConsumer = {
            $schema: DRAFT_CORE_SCHEMA_ID,
            nodes: [
                {
                    'unique-id': 'accounts-leaf',
                    'node-type': 'service',
                    name: 'Leaf Stub',
                    description: 'Uses modern-rest-v2 defined on terminal canonical node C',
                    'ref-source': './domain/aggregator.arch.json#accounts-mid',
                    interfaces: [{ 'unique-id': 'modern-rest-v2' }],
                },
            ],
            relationships: [],
        };
        const coreSchema = await dir.getSchema(DRAFT_CORE_SCHEMA_ID);
        const validOutcome = await validate(validChainConsumer, coreSchema, undefined, dir, false, undefined, {
            resolveReferences: true,
        });
        expect(validOutcome.hasErrors).toBe(false);

        const driftedChainConsumer = {
            $schema: DRAFT_CORE_SCHEMA_ID,
            nodes: [
                {
                    'unique-id': 'accounts-leaf',
                    'node-type': 'database',
                    name: 'Drifted Leaf Stub',
                    description: 'Drifted against terminal canonical C',
                    'ref-source': './domain/aggregator.arch.json#accounts-mid',
                },
                {
                    'unique-id': 'broken-leaf',
                    'node-type': 'service',
                    name: 'Broken Chain Leaf',
                    description: 'Hits broken transitive target on C',
                    'ref-source': './domain/aggregator.arch.json#broken-mid',
                },
            ],
            relationships: [],
        };
        const driftedOutcome = await validate(driftedChainConsumer, coreSchema, undefined, dir, false, undefined, {
            resolveReferences: true,
        });
        expect(driftedOutcome.hasErrors).toBe(true);
        const byCode = Object.fromEntries(driftedOutcome.jsonSchemaValidationOutputs.map(o => [o.code, o]));
        expect(byCode['ref-source-node-type-mismatch']?.message).toBe(
            'Stub node \'accounts-leaf\' has node-type \'database\', which does not match canonical node \'accounts-service\' node-type \'service\' in \'./refdata/account-refdata.arch.json\'.'
        );
        expect(byCode['ref-source-target-not-found']?.message).toBe(
            'Referenced node \'deleted-canonical\' does not exist in \'./refdata/account-refdata.arch.json\'.'
        );
    });

    it('validates standalone flow documents without $schema, avoids duplicate syntax errors, and flags missing architecture-url on bare IDs', async () => {
        const { dir } = await buildSchemaDirectory({
            './account-refdata.arch.json': canonicalRefDataArch,
        });

        // 1. Standalone flow without $schema still validates against bundled flow.json meta-schema
        const invalidFlowWithoutSchema = {
            transitions: [
                {
                    'relationship-unique-id': './account-refdata.arch.json#accounts-service-to-postgres',
                    'sequence-number': 'bad',
                },
            ],
        };
        const noSchemaOutcome = await validate(invalidFlowWithoutSchema, undefined, undefined, dir);
        expect(noSchemaOutcome.hasErrors).toBe(true);
        expect(noSchemaOutcome.jsonSchemaValidationOutputs.some(o => o.path === '/transitions/0/sequence-number')).toBe(true);

        // 2. Malformed '#' syntax produces a single JSON Schema error rather than duplicate invalid-calm-ref
        const malformedRefFlow = {
            'unique-id': 'malformed-flow',
            name: 'Malformed Flow',
            description: 'Has trailing #',
            transitions: [
                {
                    'relationship-unique-id': './account-refdata.arch.json#',
                    'sequence-number': 1,
                    description: 'Malformed calm-ref',
                },
            ],
        };
        const malformedOutcome = await validate(malformedRefFlow, undefined, undefined, dir);
        expect(malformedOutcome.hasErrors).toBe(true);
        const pathErrors = malformedOutcome.jsonSchemaValidationOutputs.filter(
            o => o.path === '/transitions/0/relationship-unique-id'
        );
        expect(pathErrors.length).toBeGreaterThan(0);
        expect(pathErrors.every(o => o.code === 'json-schema')).toBe(true);
        expect(malformedOutcome.jsonSchemaValidationOutputs.filter(o => o.code === 'invalid-calm-ref')).toHaveLength(0);

        // 3. Bare relationship-unique-id without architecture-url fails under --resolve-references
        const bareWithoutArchUrl = {
            'unique-id': 'orphan-flow',
            name: 'Orphan Flow',
            description: 'Uses bare relationship-unique-id without architecture-url',
            transitions: [
                {
                    'relationship-unique-id': 'accounts-service-to-postgres',
                    'sequence-number': 1,
                    description: 'Unresolvable bare relationship id',
                },
            ],
        };
        const orphanOutcome = await validate(bareWithoutArchUrl, undefined, undefined, dir, false, undefined, {
            resolveReferences: true,
        });
        expect(orphanOutcome.hasErrors).toBe(true);
        expect(orphanOutcome.jsonSchemaValidationOutputs[0]?.code).toBe('flow-missing-architecture-url');
        expect(orphanOutcome.jsonSchemaValidationOutputs[0]?.message).toBe(
            'Standalone flow \'orphan-flow\' requires \'architecture-url\' to resolve local relationship \'accounts-service-to-postgres\', or use \'<document>#accounts-service-to-postgres\'.'
        );
    });
});
