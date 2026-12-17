import { isStandaloneFlowDocument, validateRefSources } from '../validate-ref-sources.js';
import { findLatestCalmStandaloneFlowSchema } from '../validation-helpers.js';
import { RuleResult, ValidationContext, ValidationPhase, ValidationRule } from '../validation-rule.js';
import { hasArchitectureAndDirectory } from './json-schema-rule.js';

/**
 * Validation rule for cross-document `calm-ref` element references (`nodes[*].ref-source`,
 * embedded `flows[*].transitions[*].relationship-unique-id`, and standalone `flow.json` transitions).
 *
 * Target resolution is opt-in (`context.resolveReferences === true`); standalone `flow.json`
 * documents also run shallow `calm-ref` format/version checks when `resolveReferences` is false.
 */
export class RefSourceValidationRule implements ValidationRule {
    readonly id = 'ref-source';
    readonly description = 'Resolve and validate cross-document node ref-source stubs and flow relationship references';
    readonly phase = ValidationPhase.RECURSIVE;

    appliesTo(context: ValidationContext): boolean {
        if (!hasArchitectureAndDirectory(context)) {
            return false;
        }
        return Boolean(context.resolveReferences) || isStandaloneFlowDocument(context.architecture);
    }

    async run(context: ValidationContext): Promise<RuleResult> {
        const jsonSchemaValidatedFlow =
            isStandaloneFlowDocument(context.architecture) &&
            (context.pattern !== undefined ||
                (context.schemaDirectory !== undefined &&
                    (await findLatestCalmStandaloneFlowSchema(context.schemaDirectory)) !== undefined));
        return validateRefSources(
            context.architecture!,
            context.refSourceReferences ?? context.references,
            context.debug,
            Boolean(context.resolveReferences),
            jsonSchemaValidatedFlow
        );
    }
}
