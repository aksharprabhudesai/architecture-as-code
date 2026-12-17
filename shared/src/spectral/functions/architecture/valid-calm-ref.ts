import { IFunctionResult, RulesetFunctionContext } from '@stoplight/spectral-core';
import { validateCalmRefFormat } from '../../../hub/calm-ref.js';

/**
 * Checks that a `ref-source` property is a syntactically valid `calm-ref`
 * and carries an explicit version when targeting CALM Hub or a CURIE.
 */
export function validCalmRef(input: unknown, _: unknown, context: RulesetFunctionContext): IFunctionResult[] {
    if (typeof input !== 'string' || input.length === 0) {
        return [];
    }
    const error = validateCalmRefFormat(input);
    if (!error) {
        return [];
    }
    return [{
        message: error,
        path: [...context.path]
    }];
}
