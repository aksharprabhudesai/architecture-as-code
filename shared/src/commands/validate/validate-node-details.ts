import { CalmCore, parseDocumentReference } from '@finos/calm-models/model';
import { SchemaDirectory } from '../../schema-directory.js';
import { ValidationOutput, ValidationOutcome } from './validation.output.js';
import { initLogger, Logger } from '../../logger.js';
import { getErrorMessage } from '../../error-utils.js';
import { tryParseCalmCore } from './calm-core-parse.js';
import { CachingTrackingResolver } from '../../resolver/caching-tracking-resolver.js';
import { isValidCalmHubReference } from '../../hub/document-id-utils.js';

type CalmNode = CalmCore['nodes'][number];

type NodeDetailResult = {
    jsonSchemaOutputs: ValidationOutput[],
    spectralOutputs: ValidationOutput[],
    hasErrors: boolean,
    hasWarnings: boolean
};

/**
 * Injectable recursive validator — allows validate-node-details to call back into the
 * main validation pipeline (two-phase Spectral + JSON-Schema) without creating a circular
 * module dependency with validate.ts.
 *
 * The single {@link CachingTrackingResolver} is threaded through unchanged so reference
 * caching and cycle/dedupe tracking are owned in exactly one place regardless of whether a
 * sub-architecture is validated with or without a pattern.
 */
export type ArchitectureValidator = (
    architecture: object,
    pattern: object | undefined,
    schemaDirectory: SchemaDirectory,
    debug: boolean,
    references: CachingTrackingResolver
) => Promise<ValidationOutcome>;

/**
 * Validate all node details in an architecture by recursively loading and validating any
 * referenced detailed-architecture sub-architectures and (when `deep` is enabled) verifying
 * cross-architecture `#<unique-id>` node stubs and flow relationship references.
 *
 * The raw sub-architecture document is loaded through the shared {@link CachingTrackingResolver},
 * which caches each document by its fragment-stripped base reference and records visited documents.
 *
 * Pattern resolution priority per node:
 *  1. `details.required-pattern` URL
 *  2. `$schema` field of the detailed-architecture document
 *  3. Neither found → recursiveValidator is called with an undefined pattern
 */
export async function validateNodeDetails(
    architecture: object,
    schemaDirectory: SchemaDirectory,
    debug: boolean,
    recursiveValidator: ArchitectureValidator,
    references: CachingTrackingResolver,
    deep?: boolean
): Promise<NodeDetailResult> {
    const logger = initLogger(debug, 'validate-node-details');
    const jsonSchemaOutputs: ValidationOutput[] = [];
    const spectralOutputs: ValidationOutput[] = [];
    let hasErrors = false;
    let hasWarnings = false;

    const calmCore = tryParseCalmCore(architecture, logger);
    if (!calmCore) {
        return { jsonSchemaOutputs, spectralOutputs, hasErrors, hasWarnings };
    }

    const validateNodesAndFlows = async () => {
        for (const [nodeIdx, node] of calmCore.nodes.entries()) {
            const result = await validateNodeDetail(node, nodeIdx, schemaDirectory, debug, recursiveValidator, references, deep);
            jsonSchemaOutputs.push(...result.jsonSchemaOutputs);
            spectralOutputs.push(...result.spectralOutputs);
            if (result.hasErrors) hasErrors = true;
            if (result.hasWarnings) hasWarnings = true;
        }

        if (deep && calmCore.flows && calmCore.flows.length > 0) {
            const flowOutputs = await validateCrossDocumentFlows(calmCore, references, logger);
            if (flowOutputs.length > 0) {
                jsonSchemaOutputs.push(...flowOutputs);
                hasErrors = true;
            }
        }
    };

    const rootId = (architecture as Record<string, unknown>)['$id'];
    if (references.ancestry.length === 0 && typeof rootId === 'string' && rootId.length > 0) {
        await references.withAncestry(rootId, validateNodesAndFlows);
    } else {
        await validateNodesAndFlows();
    }

    return { jsonSchemaOutputs, spectralOutputs, hasErrors, hasWarnings };
}

function hasValidFragmentSyntax(reference: string): boolean {
    if (!reference.includes('#')) {
        return true;
    }
    const firstHash = reference.indexOf('#');
    return firstHash > 0 && firstHash === reference.lastIndexOf('#') && firstHash < reference.length - 1;
}

async function validateNodeDetail(
    node: CalmNode,
    nodeIdx: number,
    schemaDirectory: SchemaDirectory,
    debug: boolean,
    recursiveValidator: ArchitectureValidator,
    references: CachingTrackingResolver,
    deep?: boolean
): Promise<NodeDetailResult> {
    const logger = initLogger(debug, 'validate-node-details');
    const detailedArchitecture = node.details?.detailedArchitecture;
    const rawRef = detailedArchitecture?.reference;

    if (!detailedArchitecture || !rawRef) return emptyNodeResult();

    const detailsPrefix = `/nodes/${nodeIdx}/details/detailed-architecture`;

    if (!hasValidFragmentSyntax(rawRef)) {
        return nodeError(nodeDetailsError(
            detailsPrefix,
            `Invalid detailed-architecture reference '${rawRef}': expected '<document>' or '<document>#<unique-id>'.`
        ));
    }

    if (!isValidCalmHubReference(rawRef)) {
        return nodeError(nodeDetailsError(
            detailsPrefix,
            `CALM Hub reference '${rawRef}' must include an explicit '/versions/<version>' segment.`
        ));
    }

    const { documentReference, fragment } = parseDocumentReference(rawRef);

    // Cross-architecture `#<unique-id>` node stubs stay opaque unless deep validation is opted into.
    // Whole-document detailed-architecture keeps its historical default unless deep is explicitly false.
    if (fragment !== undefined && !deep) {
        return emptyNodeResult();
    }
    if (fragment === undefined && deep === false) {
        return emptyNodeResult();
    }

    if (references.isInAncestry(documentReference)) {
        const cyclePath = references.formatCycle(documentReference);
        logger.debug(`Detected cyclic detailed-architecture reference: ${cyclePath}`);
        return nodeError(cycleDetectedError(detailsPrefix, cyclePath));
    }

    // A document already resolved in a completed branch skips re-running recursive validation on the
    // sub-architecture itself, while still checking any `#<unique-id>` target existence and stub drift.
    // A reference whose previous load FAILED is deliberately not skipped, so the load error is
    // re-reported at every node that references it.
    if (references.has(documentReference) && !references.hasFailed(documentReference)) {
        logger.debug(`Skipping already-resolved architecture '${documentReference}'`);
        if (fragment === undefined) {
            return emptyNodeResult();
        }
        const cachedSubArch = references.get(documentReference) as object | undefined;
        if (!cachedSubArch) {
            return emptyNodeResult();
        }
        const stubOutputs = validateStubAgainstTarget(node, nodeIdx, fragment, documentReference, cachedSubArch, detailsPrefix, logger);
        return {
            jsonSchemaOutputs: stubOutputs,
            spectralOutputs: [],
            hasErrors: stubOutputs.length > 0,
            hasWarnings: false
        };
    }

    const { subArch, error: loadError } = await loadSubArchitecture(references, documentReference, rawRef, detailsPrefix);
    if (loadError) return nodeError(loadError);

    const pattern = await resolvePattern(node, subArch!, schemaDirectory, logger);

    // A cache-seeded fork isolates AJV schema-id compilation for the sub-architecture while
    // still reusing the parent's already-loaded base schemas (no redundant re-fetch).
    const freshDir = schemaDirectory.fork();

    const { outcome, error: validationError } = await runRecursiveValidator(
        subArch!, pattern, freshDir, debug, references, recursiveValidator, documentReference, rawRef, detailsPrefix
    );
    if (validationError) return nodeError(validationError);

    const recursiveResult = prefixedNodeResult(outcome!, detailsPrefix);
    if (fragment === undefined) {
        return recursiveResult;
    }

    const stubOutputs = validateStubAgainstTarget(node, nodeIdx, fragment, documentReference, subArch!, detailsPrefix, logger);
    return {
        jsonSchemaOutputs: [...recursiveResult.jsonSchemaOutputs, ...stubOutputs],
        spectralOutputs: recursiveResult.spectralOutputs,
        hasErrors: recursiveResult.hasErrors || stubOutputs.length > 0,
        hasWarnings: recursiveResult.hasWarnings
    };
}

function validateStubAgainstTarget(
    stubNode: CalmNode,
    nodeIdx: number,
    targetNodeId: string,
    documentReference: string,
    subArch: object,
    detailsPrefix: string,
    logger: Logger
): ValidationOutput[] {
    const targetCore = tryParseCalmCore(subArch, logger);
    const canonicalNode = targetCore?.nodes.find(candidate => candidate.uniqueId === targetNodeId);
    if (!canonicalNode) {
        return [nodeDetailsError(
            detailsPrefix,
            `Referenced node '${targetNodeId}' was not found in detailed-architecture '${documentReference}'.`
        )];
    }

    const outputs: ValidationOutput[] = [];
    if (stubNode.nodeType !== canonicalNode.nodeType) {
        outputs.push(ValidationOutput.error(
            'node-details-stub-drift',
            `Stub node '${stubNode.uniqueId}' has node-type '${stubNode.nodeType}', which does not match canonical node '${canonicalNode.uniqueId}' node-type '${canonicalNode.nodeType}' in '${documentReference}'.`,
            `/nodes/${nodeIdx}/node-type`,
            { source: 'architecture' }
        ));
    }

    if (stubNode.interfaces && stubNode.interfaces.length > 0) {
        const canonicalInterfaceIds = new Set((canonicalNode.interfaces ?? []).map(iface => iface.uniqueId));
        for (const [ifaceIdx, stubIface] of stubNode.interfaces.entries()) {
            if (!canonicalInterfaceIds.has(stubIface.uniqueId)) {
                outputs.push(ValidationOutput.error(
                    'node-details-stub-drift',
                    `Stub node '${stubNode.uniqueId}' declares interface '${stubIface.uniqueId}', which does not exist on canonical node '${canonicalNode.uniqueId}' in '${documentReference}'.`,
                    `/nodes/${nodeIdx}/interfaces/${ifaceIdx}/unique-id`,
                    { source: 'architecture' }
                ));
            }
        }
    }

    return outputs;
}

async function validateCrossDocumentFlows(
    calmCore: CalmCore,
    references: CachingTrackingResolver,
    logger: Logger
): Promise<ValidationOutput[]> {
    const outputs: ValidationOutput[] = [];
    for (const [flowIdx, flow] of (calmCore.flows ?? []).entries()) {
        for (const [transIdx, transition] of flow.transitions.entries()) {
            const relRef = transition.relationshipUniqueId;
            if (!relRef || !relRef.includes('#')) {
                continue;
            }
            if (!hasValidFragmentSyntax(relRef) || !isValidCalmHubReference(relRef)) {
                continue;
            }
            const { documentReference, fragment } = parseDocumentReference(relRef);
            const transPath = `/flows/${flowIdx}/transitions/${transIdx}/relationship-unique-id`;
            let targetDoc: object;
            try {
                targetDoc = await references.resolve(documentReference) as object;
            } catch (err) {
                outputs.push(ValidationOutput.error(
                    'flow-reference-validation',
                    `Could not load referenced architecture '${documentReference}' for flow transition '${relRef}': ${getErrorMessage(err)}`,
                    transPath,
                    { source: 'architecture' }
                ));
                continue;
            }
            const targetCore = tryParseCalmCore(targetDoc, logger);
            const exists = (targetCore?.relationships ?? []).some(rel => rel.uniqueId === fragment);
            if (!exists) {
                outputs.push(ValidationOutput.error(
                    'flow-reference-validation',
                    `Referenced relationship '${fragment}' was not found in architecture '${documentReference}'.`,
                    transPath,
                    { source: 'architecture' }
                ));
            }
        }
    }
    return outputs;
}

/**
 * Load the raw sub-architecture document through the shared {@link CachingTrackingResolver}.
 * Validation needs the raw JSON document (for Spectral + JSON-Schema), and the resolver both
 * caches it and records the reference as visited.
 */
async function loadSubArchitecture(
    references: CachingTrackingResolver,
    documentReference: string,
    displayReference: string,
    detailsPrefix: string
): Promise<{ subArch?: object, error?: ValidationOutput }> {
    try {
        const subArch = await references.resolve(documentReference) as object;
        return { subArch };
    } catch (err) {
        return { error: nodeDetailsError(detailsPrefix, `Could not load detailed-architecture '${displayReference}': ${getErrorMessage(err)}`) };
    }
}

const CALM_META_SCHEMA_URL = /calm\.finos\.org\/.*\/meta\/(calm|core)\.json$/;

async function resolvePattern(
    node: CalmNode,
    subArch: object,
    schemaDirectory: SchemaDirectory,
    logger: Logger
): Promise<object | undefined> {
    if (node.details?.requiredPattern?.reference) {
        const pattern = await tryLoadSchema(node.details.requiredPattern.reference, schemaDirectory, logger, 'required-pattern');
        if (pattern) return pattern;
    }

    const schemaRef = (subArch as Record<string, unknown>)['$schema'] as string | undefined;
    if (schemaRef && !CALM_META_SCHEMA_URL.test(schemaRef)) {
        return tryLoadSchema(schemaRef, schemaDirectory, logger, '$schema');
    }

    return undefined;
}

async function tryLoadSchema(
    url: string,
    schemaDirectory: SchemaDirectory,
    logger: Logger,
    label: string
): Promise<object | undefined> {
    try {
        const schema = await schemaDirectory.getSchema(url);
        if (!schema) logger.debug(`Pattern from ${label} '${url}' not found in schema directory`);
        return schema;
    } catch (err) {
        logger.debug(`Could not load pattern from ${label} '${url}': ${getErrorMessage(err)}`);
        return undefined;
    }
}

async function runRecursiveValidator(
    subArch: object,
    pattern: object | undefined,
    freshDir: SchemaDirectory,
    debug: boolean,
    references: CachingTrackingResolver,
    recursiveValidator: ArchitectureValidator,
    documentReference: string,
    displayReference: string,
    detailsPrefix: string
): Promise<{ outcome?: ValidationOutcome, error?: ValidationOutput }> {
    try {
        const outcome = await references.withAncestry(
            documentReference,
            () => recursiveValidator(subArch, pattern, freshDir, debug, references)
        );
        return { outcome };
    } catch (err) {
        return { error: nodeDetailsError(detailsPrefix, `Validation of detailed-architecture '${displayReference}' failed: ${getErrorMessage(err)}`) };
    }
}

function prefixedNodeResult(outcome: ValidationOutcome, prefix: string): NodeDetailResult {
    return {
        jsonSchemaOutputs: prefixOutputs(outcome.jsonSchemaValidationOutputs, prefix),
        spectralOutputs: prefixOutputs(outcome.spectralSchemaValidationOutputs, prefix),
        hasErrors: outcome.hasErrors,
        hasWarnings: outcome.hasWarnings
    };
}

function prefixOutputs(outputs: ValidationOutput[], prefix: string): ValidationOutput[] {
    return outputs.map(output => {
        const newPath = output.path === '/' ? prefix : prefix + output.path;
        return new ValidationOutput(
            output.code,
            output.severity,
            output.message,
            newPath,
            output.schemaPath,
            output.line_start,
            output.line_end,
            output.character_start,
            output.character_end,
            output.source
        );
    });
}

function emptyNodeResult(): NodeDetailResult {
    return { jsonSchemaOutputs: [], spectralOutputs: [], hasErrors: false, hasWarnings: false };
}

function nodeError(output: ValidationOutput): NodeDetailResult {
    return { jsonSchemaOutputs: [output], spectralOutputs: [], hasErrors: true, hasWarnings: false };
}

function nodeDetailsError(path: string, message: string): ValidationOutput {
    return ValidationOutput.error('node-details-validation', message, path, { source: 'architecture' });
}

function cycleDetectedError(path: string, cyclePath: string): ValidationOutput {
    return ValidationOutput.error(
        'cycle-detected',
        `Cyclic detailed-architecture reference detected: ${cyclePath}`,
        path,
        { source: 'architecture' }
    );
}
