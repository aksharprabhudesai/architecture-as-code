import { JSONPath } from 'jsonpath-plus';
import { IFunctionResult, RulesetFunctionContext } from '@stoplight/spectral-core';
import { isValidCalmHubReference } from '../../../hub/document-id-utils.js';

function hasValidCalmRefSyntax(ref: string): boolean {
    const firstHash = ref.indexOf('#');
    return firstHash > 0 && firstHash === ref.lastIndexOf('#') && firstHash < ref.length - 1;
}

/**
 * Checks that the input value exists as a local relationship unique-id, or is a syntactically
 * valid cross-document calm-ref (`<document>#<relationship-unique-id>`).
 */
export function relationshipIdExists(input: unknown, _: unknown, context: RulesetFunctionContext): IFunctionResult[] {
    if (!input) {
        return [];
    }

    if (typeof input === 'string' && input.includes('#')) {
        if (!hasValidCalmRefSyntax(input)) {
            return [{
                message: `'${input}' is not a valid cross-document relationship reference (<document>#<unique-id>).`,
                path: [...context.path]
            }];
        }
        if (!isValidCalmHubReference(input)) {
            return [{
                message: `'${input}' references a CALM Hub document without an explicit '/versions/<version>' segment.`,
                path: [...context.path]
            }];
        }
        return [];
    }

    // get uniqueIds of all relationships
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