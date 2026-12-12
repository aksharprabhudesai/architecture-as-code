import { CalmCore, CalmNodeRefSource } from '@finos/calm-models/model';
import type { CalmCoreSchema } from '@finos/calm-models/types';
import { getErrorMessage } from '../../error-utils.js';
import { parseCalmRef, validateCalmRefFormat } from '../../hub/calm-ref.js';
import { initLogger, Logger } from '../../logger.js';
import { CachingTrackingResolver } from '../../resolver/caching-tracking-resolver.js';
import { tryParseCalmCore } from './calm-core-parse.js';
import { ValidationOutput } from './validation.output.js';

type CalmNode = CalmCore['nodes'][number];

export interface RefSourceValidationResult {
    jsonSchemaOutputs: ValidationOutput[];
    spectralOutputs: ValidationOutput[];
    hasErrors: boolean;
    hasWarnings: boolean;
}

export function isStandaloneFlowDocument(document: object | undefined): boolean {
    if (!document || typeof document !== 'object') {
        return false;
    }
    const record = document as Record<string, unknown>;
    return (
        Array.isArray(record['transitions']) &&
        !Array.isArray(record['nodes']) &&
        !Array.isArray(record['relationships'])
    );
}

export function isBundledCoreOrFlowMetaSchema(schema: object | undefined): boolean {
    const id = (schema as Record<string, unknown> | undefined)?.['$id'];
    return typeof id === 'string' && /\/meta\/(?:core|flow)\.json$/.test(id);
}

/**
 * Resolve and validate cross-document `calm-ref` element references (`nodes[*].ref-source`,
 * embedded `flows[*].transitions[*].relationship-unique-id`, and standalone `flow.json` transitions)
 * when opt-in deep reference validation (`--resolve-references`) is enabled.
 *
 * All target documents are fetched through the shared {@link CachingTrackingResolver} so each
 * external architecture document is loaded at most once across sibling stubs and flow transitions.
 */
export async function validateRefSources(
    document: object,
    references: CachingTrackingResolver,
    debug: boolean,
    resolveReferences: boolean = true,
    jsonSchemaValidatedFlow: boolean = false
): Promise<RefSourceValidationResult> {
    const logger = initLogger(debug, 'validate-ref-sources');

    if (isStandaloneFlowDocument(document)) {
        const flowOutputs = await validateStandaloneFlowDocument(
            document,
            references,
            logger,
            resolveReferences,
            jsonSchemaValidatedFlow
        );
        return {
            jsonSchemaOutputs: flowOutputs,
            spectralOutputs: [],
            hasErrors: flowOutputs.length > 0,
            hasWarnings: false,
        };
    }

    if (!resolveReferences) {
        return { jsonSchemaOutputs: [], spectralOutputs: [], hasErrors: false, hasWarnings: false };
    }

    const outputs: ValidationOutput[] = [];
    const calmCore = tryParseCalmCore(document, logger);
    if (!calmCore) {
        return { jsonSchemaOutputs: outputs, spectralOutputs: [], hasErrors: false, hasWarnings: false };
    }

    const rootDocumentId = getDocumentId(document);

    for (const [nodeIdx, node] of calmCore.nodes.entries()) {
        if (!node.refSource) {
            continue;
        }
        const nodeOutputs = await validateNodeRefSource(node, nodeIdx, rootDocumentId, references, logger);
        outputs.push(...nodeOutputs);
    }

    for (const [flowIdx, flow] of (calmCore.flows ?? []).entries()) {
        for (const [transIdx, transition] of flow.transitions.entries()) {
            const relRef = transition.relationshipUniqueId;
            if (!relRef.includes('#') || validateCalmRefFormat(relRef) !== undefined) {
                continue;
            }
            const parsed = parseCalmRef(relRef);
            if (!parsed) {
                continue;
            }
            const transitionPath = `/flows/${flowIdx}/transitions/${transIdx}/relationship-unique-id`;
            const flowOutput = await validateFlowTransitionRef(
                flow.uniqueId,
                parsed.documentRef,
                parsed.targetUniqueId,
                transitionPath,
                references,
                logger
            );
            if (flowOutput) {
                outputs.push(flowOutput);
            }
        }
    }

    return {
        jsonSchemaOutputs: outputs,
        spectralOutputs: [],
        hasErrors: outputs.length > 0,
        hasWarnings: false,
    };
}

async function validateStandaloneFlowDocument(
    flowDocument: object,
    references: CachingTrackingResolver,
    logger: Logger,
    resolveReferences: boolean,
    jsonSchemaValidatedFlow: boolean
): Promise<ValidationOutput[]> {
    const outputs: ValidationOutput[] = [];
    const record = flowDocument as {
        'unique-id'?: unknown;
        'architecture-url'?: unknown;
        transitions?: Array<{ 'relationship-unique-id'?: unknown; 'sequence-number'?: unknown }>;
    };
    const flowUniqueId = typeof record['unique-id'] === 'string' ? record['unique-id'] : 'flow';
    const architectureUrl = typeof record['architecture-url'] === 'string' && record['architecture-url'].length > 0
        ? record['architecture-url']
        : undefined;
    const transitions = Array.isArray(record.transitions) ? record.transitions : [];
    const seenSequenceNumbers = new Set<number>();

    for (const [transIdx, transition] of transitions.entries()) {
        const seq = transition?.['sequence-number'];
        if (typeof seq === 'number' && Number.isInteger(seq)) {
            if (seenSequenceNumbers.has(seq)) {
                outputs.push(
                    ValidationOutput.error(
                        'flow-transitions-have-unique-sequence-numbers',
                        `Duplicate transition sequence-number '${seq}' in flow '${flowUniqueId}'.`,
                        `/transitions/${transIdx}/sequence-number`,
                        { source: 'architecture' }
                    )
                );
            } else {
                seenSequenceNumbers.add(seq);
            }
        }

        const relRef = transition?.['relationship-unique-id'];
        if (typeof relRef !== 'string' || relRef.length === 0) {
            continue;
        }
        const transitionPath = `/transitions/${transIdx}/relationship-unique-id`;

        if (relRef.includes('#')) {
            const parsed = parseCalmRef(relRef);
            const formatError = validateCalmRefFormat(relRef);
            if (formatError !== undefined) {
                if (parsed !== undefined || !jsonSchemaValidatedFlow) {
                    outputs.push(
                        ValidationOutput.error('invalid-calm-ref', formatError, transitionPath, { source: 'architecture' })
                    );
                }
                continue;
            }
            if (!resolveReferences) {
                continue;
            }
            const flowOutput = await validateFlowTransitionRef(
                flowUniqueId,
                parsed!.documentRef,
                parsed!.targetUniqueId,
                transitionPath,
                references,
                logger
            );
            if (flowOutput) {
                outputs.push(flowOutput);
            }
        } else if (resolveReferences) {
            if (!architectureUrl) {
                outputs.push(
                    ValidationOutput.error(
                        'flow-missing-architecture-url',
                        `Standalone flow '${flowUniqueId}' requires 'architecture-url' to resolve local relationship '${relRef}', or use '<document>#${relRef}'.`,
                        transitionPath,
                        { source: 'architecture' }
                    )
                );
            } else {
                const flowOutput = await validateFlowTransitionRef(
                    flowUniqueId,
                    architectureUrl,
                    relRef,
                    transitionPath,
                    references,
                    logger
                );
                if (flowOutput) {
                    outputs.push(flowOutput);
                }
            }
        }
    }

    return outputs;
}

function getDocumentId(document: object): string | undefined {
    const rawId = (document as Record<string, unknown>)['$id'];
    return typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined;
}

function normalizePosixJoin(baseDir: string, relPath: string): string {
    const isAbsolute = baseDir.startsWith('/');
    const hasDotPrefix = baseDir.startsWith('./');
    const parts = `${baseDir}/${relPath}`.split('/');
    const stack: string[] = [];
    for (const part of parts) {
        if (!part || part === '.') {
            continue;
        }
        if (part === '..') {
            if (stack.length > 0 && stack[stack.length - 1] !== '..') {
                stack.pop();
            } else if (!isAbsolute) {
                stack.push('..');
            }
        } else {
            stack.push(part);
        }
    }
    if (isAbsolute) {
        return '/' + stack.join('/');
    }
    const joined = stack.join('/');
    if (hasDotPrefix && !joined.startsWith('../')) {
        return './' + joined;
    }
    return joined || '.';
}

function resolveChainedDocumentRef(fromDocRef: string, nextDocRef: string): string {
    if (!nextDocRef.startsWith('./') && !nextDocRef.startsWith('../')) {
        return nextDocRef;
    }
    const normalizedFrom = fromDocRef.replace(/\\/g, '/');
    const slashIdx = normalizedFrom.lastIndexOf('/');
    if (slashIdx < 0) {
        return nextDocRef;
    }
    const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i.exec(normalizedFrom);
    if (schemeMatch) {
        const origin = schemeMatch[1];
        const pathPart = schemeMatch[2] ?? '/';
        const baseDir = pathPart.slice(0, pathPart.lastIndexOf('/') + 1);
        return origin + normalizePosixJoin(baseDir, nextDocRef);
    }
    const baseDir = normalizedFrom.slice(0, slashIdx + 1);
    return normalizePosixJoin(baseDir, nextDocRef);
}

async function validateNodeRefSource(
    node: CalmNode,
    nodeIdx: number,
    rootDocumentId: string | undefined,
    references: CachingTrackingResolver,
    logger: Logger
): Promise<ValidationOutput[]> {
    const refSource: CalmNodeRefSource = node.refSource!;
    const refPath = `/nodes/${nodeIdx}/ref-source`;

    if (validateCalmRefFormat(refSource.reference) !== undefined) {
        return [];
    }

    const docRef = refSource.documentReference;
    const targetId = refSource.targetUniqueId;

    if (rootDocumentId && rootDocumentId === docRef) {
        return [
            node.uniqueId === targetId
                ? ValidationOutput.error(
                    'ref-source-self-reference',
                    `Node '${node.uniqueId}' cannot reference itself via ref-source '${refSource.reference}'.`,
                    refPath,
                    { source: 'architecture' }
                )
                : ValidationOutput.error(
                    'ref-source-same-document',
                    `Node '${node.uniqueId}' cannot reference node '${targetId}' in the same document '${docRef}' via ref-source.`,
                    refPath,
                    { source: 'architecture' }
                ),
        ];
    }

    const chain: string[] = rootDocumentId ? [`${rootDocumentId}#${node.uniqueId}`] : [];
    const visitedKeys = new Map<string, number>();
    if (rootDocumentId) {
        visitedKeys.set(`${rootDocumentId}#${node.uniqueId}`, 0);
    }

    let currentRef = refSource.reference;
    let currentDocRef = docRef;
    let currentTargetId = targetId;
    let isFirstHop = true;
    let canonicalNode: CalmNode;
    let canonicalDocRef: string;

    // Follow transitive ref-source hops (A -> B -> C) to the terminal canonical node.
    for (;;) {
        const candidateKey = `${currentDocRef}#${currentTargetId}`;
        const existingIdx = visitedKeys.get(currentRef) ?? visitedKeys.get(candidateKey);
        if (existingIdx !== undefined) {
            const cycleLabel = visitedKeys.has(currentRef) ? currentRef : candidateKey;
            const cycleChain = [...chain.slice(existingIdx), cycleLabel].join(' -> ');
            return [
                ValidationOutput.error(
                    'ref-source-cycle-detected',
                    `Cyclic ref-source reference detected: ${cycleChain}`,
                    refPath,
                    { source: 'architecture' }
                ),
            ];
        }

        let targetArchDoc: object;
        try {
            targetArchDoc = (await references.resolve(currentDocRef)) as object;
        } catch (err) {
            logger.debug(`Failed to load ref-source document '${currentDocRef}': ${getErrorMessage(err)}`);
            return [
                ValidationOutput.error(
                    'ref-source-load-failed',
                    `Could not load ref-source document '${currentDocRef}': ${getErrorMessage(err)}`,
                    refPath,
                    { source: 'architecture' }
                ),
            ];
        }

        const loadedDocId = getDocumentId(targetArchDoc);
        if (isFirstHop && rootDocumentId && loadedDocId === rootDocumentId) {
            return [
                node.uniqueId === currentTargetId
                    ? ValidationOutput.error(
                        'ref-source-self-reference',
                        `Node '${node.uniqueId}' cannot reference itself via ref-source '${refSource.reference}'.`,
                        refPath,
                        { source: 'architecture' }
                    )
                    : ValidationOutput.error(
                        'ref-source-same-document',
                        `Node '${node.uniqueId}' cannot reference node '${currentTargetId}' in the same document '${rootDocumentId}' via ref-source.`,
                        refPath,
                        { source: 'architecture' }
                    ),
            ];
        }

        if (!isFirstHop && loadedDocId && visitedKeys.has(`${loadedDocId}#${currentTargetId}`)) {
            const cycleIdx = visitedKeys.get(`${loadedDocId}#${currentTargetId}`)!;
            const cycleChain = [...chain.slice(cycleIdx), `${loadedDocId}#${currentTargetId}`].join(' -> ');
            return [
                ValidationOutput.error(
                    'ref-source-cycle-detected',
                    `Cyclic ref-source reference detected: ${cycleChain}`,
                    refPath,
                    { source: 'architecture' }
                ),
            ];
        }

        const hopIdx = chain.length;
        chain.push(candidateKey);
        visitedKeys.set(candidateKey, hopIdx);
        visitedKeys.set(currentRef, hopIdx);
        if (loadedDocId) {
            visitedKeys.set(`${loadedDocId}#${currentTargetId}`, hopIdx);
        }

        let resolvedNode: CalmNode;
        try {
            if (isFirstHop) {
                await refSource.dereference(async () => targetArchDoc as CalmCoreSchema);
                resolvedNode = refSource.value;
            } else {
                const hop = new CalmNodeRefSource(candidateKey);
                await hop.dereference(async () => targetArchDoc as CalmCoreSchema);
                resolvedNode = hop.value;
            }
        } catch {
            return [
                ValidationOutput.error(
                    'ref-source-target-not-found',
                    `Referenced node '${currentTargetId}' does not exist in '${currentDocRef}'.`,
                    refPath,
                    { source: 'architecture' }
                ),
            ];
        }

        if (!resolvedNode.refSource) {
            canonicalNode = resolvedNode;
            canonicalDocRef = currentDocRef;
            break;
        }

        const nextRawRef = resolvedNode.refSource.reference;
        const nextFormatError = validateCalmRefFormat(nextRawRef);
        if (nextFormatError !== undefined) {
            return [
                ValidationOutput.error(
                    'invalid-calm-ref',
                    `Transitive ref-source '${nextRawRef}' in '${currentDocRef}' is invalid: ${nextFormatError}`,
                    refPath,
                    { source: 'architecture' }
                ),
            ];
        }

        currentRef = nextRawRef;
        currentDocRef = resolveChainedDocumentRef(currentDocRef, resolvedNode.refSource.documentReference);
        currentTargetId = resolvedNode.refSource.targetUniqueId;
        isFirstHop = false;
    }

    const outputs: ValidationOutput[] = [];

    if (node.nodeType !== canonicalNode.nodeType) {
        outputs.push(
            ValidationOutput.error(
                'ref-source-node-type-mismatch',
                `Stub node '${node.uniqueId}' has node-type '${node.nodeType}', which does not match canonical node '${canonicalNode.uniqueId}' node-type '${canonicalNode.nodeType}' in '${canonicalDocRef}'.`,
                `/nodes/${nodeIdx}/node-type`,
                { source: 'architecture' }
            )
        );
    }

    if (node.interfaces !== undefined && node.interfaces.length > 0) {
        const canonicalInterfaceIds = new Set((canonicalNode.interfaces ?? []).map(iface => iface.uniqueId));
        for (const [ifaceIdx, stubInterface] of node.interfaces.entries()) {
            if (!canonicalInterfaceIds.has(stubInterface.uniqueId)) {
                outputs.push(
                    ValidationOutput.error(
                        'ref-source-interface-not-found',
                        `Stub interface '${stubInterface.uniqueId}' on node '${node.uniqueId}' does not exist on canonical node '${canonicalNode.uniqueId}' in '${canonicalDocRef}'.`,
                        `/nodes/${nodeIdx}/interfaces/${ifaceIdx}/unique-id`,
                        { source: 'architecture' }
                    )
                );
            }
        }
    }

    return outputs;
}

async function validateFlowTransitionRef(
    flowUniqueId: string,
    documentRef: string,
    targetRelationshipId: string,
    transitionPath: string,
    references: CachingTrackingResolver,
    logger: Logger
): Promise<ValidationOutput | undefined> {
    let targetArchDoc: object;
    try {
        targetArchDoc = (await references.resolve(documentRef)) as object;
    } catch (err) {
        logger.debug(`Failed to load flow reference document '${documentRef}': ${getErrorMessage(err)}`);
        return ValidationOutput.error(
            'flow-relationship-ref-load-failed',
            `Could not load referenced architecture '${documentRef}' for flow '${flowUniqueId}': ${getErrorMessage(err)}`,
            transitionPath,
            { source: 'architecture' }
        );
    }

    const targetCore = tryParseCalmCore(targetArchDoc, logger);
    const exists = (targetCore ? targetCore.relationships : []).some(
        rel => rel.uniqueId === targetRelationshipId
    );
    if (!exists) {
        return ValidationOutput.error(
            'flow-relationship-ref-not-found',
            `Referenced relationship '${targetRelationshipId}' does not exist in '${documentRef}'.`,
            transitionPath,
            { source: 'architecture' }
        );
    }

    return undefined;
}
