import { JSONPath } from 'jsonpath-plus';
import { IFunctionResult, RulesetFunctionContext } from '@stoplight/spectral-core';
import { validateCalmRefFormat } from '../../../hub/calm-ref.js';

/**
 * Checks that the input value exists as a local relationship unique ID, or is a syntactically
 * valid cross-document `calm-ref` (whose target is verified during opt-in `--resolve-references` validation).
 */
export function relationshipIdExists(input: unknown, _: unknown, context: RulesetFunctionContext): IFunctionResult[] {
    if (!input) {
        return [];
    }

    if (typeof input === 'string' && input.includes('#')) {
        const refError = validateCalmRefFormat(input);
        if (!refError) {
            return [];
        }
        return [{
            message: refError,
            path: [...context.path]
        }];
    }

    const names = JSONPath({ path: '$.relationships[*].unique-id', json: context.document.data as object });
    const results: IFunctionResult[] = [];

    if (!names.includes(input)) {
        results.push({
            message: `'${input}' does not refer to the unique-id of an existing relationship.`,
            path: [...context.path]
        });
    }
    return results;
}
