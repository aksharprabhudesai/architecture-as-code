import { asContext } from '../spectral-test-helpers';
import { relationshipIdExists } from './relationship-id-exists';

describe('relationshipIdExists', () => {
    it('should return an empty array when there is no input', () => {
        const input = null;
        const context = {
            document: {
                data: {}
            }
        };

        const result = relationshipIdExists(input, null, asContext(context));
        expect(result).toEqual([]);
    });

    it('should return an empty array when the ID exists', () => {
        const input = 'relationship1';
        const context = {
            document: {
                data: {
                    relationships: [
                        { 'unique-id': 'relationship1' }
                    ]
                }
            }
        };

        const result = relationshipIdExists(input, null, asContext(context));
        expect(result).toEqual([]);
    });

    it('should return a message when the ID does not exist', () => {
        const input = 'relationship2';
        const context = {
            document: {
                data: {
                    relationships: [
                        { 'unique-id': 'relationship1' }
                    ]
                }
            },
            path: ['/relationships/0']
        };

        const result = relationshipIdExists(input, null, asContext(context));
        expect(result.length).toBe(1);
        expect(result[0].message).toBe(`'${input}' does not refer to the unique-id of an existing relationship.`);
        expect(result[0].path).toEqual(['/relationships/0']);
    });

    it('accepts valid cross-document calm-ref values as opaque in local Spectral validation', () => {
        const context = { document: { data: { relationships: [] } }, path: ['flows', '0', 'transitions', '0', 'relationship-unique-id'] };
        expect(relationshipIdExists('./trading-system.arch.json#trader-to-web-gui', null, asContext(context))).toEqual([]);
        expect(
            relationshipIdExists(
                'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system/versions/1.0.0#trader-to-web-gui',
                null,
                asContext(context)
            )
        ).toEqual([]);
    });

    it('rejects malformed cross-document calm-ref syntax with an exact message', () => {
        const context = { document: { data: { relationships: [] } }, path: ['flows', '0', 'transitions', '0', 'relationship-unique-id'] };
        expect(relationshipIdExists('./trading-system.arch.json#', null, asContext(context))).toEqual([
            {
                message: '\'./trading-system.arch.json#\' is not a valid cross-document relationship reference (<document>#<unique-id>).',
                path: ['flows', '0', 'transitions', '0', 'relationship-unique-id']
            }
        ]);
        expect(relationshipIdExists('#only-fragment', null, asContext(context))).toEqual([
            {
                message: '\'#only-fragment\' is not a valid cross-document relationship reference (<document>#<unique-id>).',
                path: ['flows', '0', 'transitions', '0', 'relationship-unique-id']
            }
        ]);
    });

    it('rejects unversioned CALM Hub cross-document relationship references (#2682)', () => {
        const ref = 'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system#trader-to-web-gui';
        const context = { document: { data: { relationships: [] } }, path: ['flows', '0', 'transitions', '0', 'relationship-unique-id'] };
        expect(relationshipIdExists(ref, null, asContext(context))).toEqual([
            {
                message: `'${ref}' references a CALM Hub document without an explicit '/versions/<version>' segment.`,
                path: ['flows', '0', 'transitions', '0', 'relationship-unique-id']
            }
        ]);
    });
});