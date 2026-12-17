import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';

const execFileAsync = promisify(execFile);
const cliEntrypoint = path.resolve(__dirname, '../dist/index.js');

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntrypoint, ...args]);
        return { code: 0, stdout, stderr };
    } catch (err) {
        const failure = err as { code?: number; stdout?: string; stderr?: string };
        return {
            code: typeof failure.code === 'number' ? failure.code : 1,
            stdout: failure.stdout ?? '',
            stderr: failure.stderr ?? ''
        };
    }
}

describe('CLI validate cross-architecture #<unique-id> stubs and --deep (Issue 27 Option 1)', () => {
    it('keeps basic validation opaque without external files and validates target existence + stub drift with --deep', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calm-issue27-opt1-'));
        try {
            const integrationFile = path.join(tempDir, 'traderx-integration.arch.json');
            const tradingFile = path.join(tempDir, 'trading-system.arch.json');
            const refdataFile = path.join(tempDir, 'refdata-system.arch.json');
            const outFile = path.join(tempDir, 'validation-out.json');

            const integrationDoc = {
                $schema: 'https://calm.finos.org/draft/2026-03/meta/calm.json',
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'TraderX Web GUI (stub)',
                        description: 'Stub referencing canonical web-gui',
                        details: { 'detailed-architecture': './trading-system.arch.json#web-gui' }
                    },
                    {
                        'unique-id': 'accounts-service',
                        'node-type': 'service',
                        name: 'Accounts Service (stub)',
                        description: 'Stub referencing canonical accounts-service',
                        interfaces: [{ 'unique-id': 'accounts-https' }],
                        details: { 'detailed-architecture': './refdata-system.arch.json#accounts-service' }
                    }
                ],
                relationships: [
                    {
                        'unique-id': 'web-to-accounts',
                        description: 'Web GUI queries Accounts Service',
                        'relationship-type': {
                            connects: {
                                source: { node: 'web-gui' },
                                destination: { node: 'accounts-service', interfaces: ['accounts-https'] }
                            }
                        }
                    }
                ],
                flows: [
                    {
                        'unique-id': 'account-lookup',
                        name: 'Account Lookup',
                        description: 'Cross-architecture business flow',
                        transitions: [
                            {
                                'relationship-unique-id': './trading-system.arch.json#trader-to-web-gui',
                                'sequence-number': 1,
                                description: 'Trader interacts with Web GUI'
                            },
                            {
                                'relationship-unique-id': 'web-to-accounts',
                                'sequence-number': 2,
                                description: 'Web GUI calls Accounts Service'
                            }
                        ]
                    }
                ]
            };

            fs.writeFileSync(integrationFile, JSON.stringify(integrationDoc, null, 2));

            // 1. Use Case 5: basic validation passes without external files present on disk
            const basicRun = await runCli(['validate', '-a', integrationFile, '-o', outFile]);
            expect(basicRun.code).toBe(0);
            const basicResult = JSON.parse(fs.readFileSync(outFile, 'utf8'));
            expect(basicResult.hasErrors).toBe(false);

            // 2. Deep validation passes when canonical architectures exist and match
            fs.writeFileSync(tradingFile, JSON.stringify({
                $schema: 'https://calm.finos.org/draft/2026-03/meta/calm.json',
                nodes: [
                    { 'unique-id': 'trader', 'node-type': 'actor', name: 'Trader', description: 'User' },
                    { 'unique-id': 'web-gui', 'node-type': 'webclient', name: 'Web GUI', description: 'UI' }
                ],
                relationships: [
                    {
                        'unique-id': 'trader-to-web-gui',
                        description: 'Trader uses Web GUI',
                        'relationship-type': { interacts: { actor: 'trader', nodes: ['web-gui'] } }
                    }
                ]
            }, null, 2));

            fs.writeFileSync(refdataFile, JSON.stringify({
                $schema: 'https://calm.finos.org/draft/2026-03/meta/calm.json',
                nodes: [
                    {
                        'unique-id': 'accounts-service',
                        'node-type': 'service',
                        name: 'Accounts Service',
                        description: 'Canonical service',
                        interfaces: [{ 'unique-id': 'accounts-https', host: 'accounts.internal', port: 8443 }]
                    }
                ],
                relationships: [
                    {
                        'unique-id': 'accounts-self',
                        description: 'Internal healthcheck',
                        'relationship-type': {
                            connects: {
                                source: { node: 'accounts-service' },
                                destination: { node: 'accounts-service' }
                            }
                        }
                    }
                ]
            }, null, 2));

            const deepPass = await runCli(['validate', '-a', integrationFile, '--deep', '-o', outFile]);
            expect(deepPass.code).toBe(0);
            const deepPassResult = JSON.parse(fs.readFileSync(outFile, 'utf8'));
            expect(deepPassResult.hasErrors).toBe(false);

            // 3. Deep validation detects stub drift when canonical node-type changes
            fs.writeFileSync(refdataFile, JSON.stringify({
                $schema: 'https://calm.finos.org/draft/2026-03/meta/calm.json',
                nodes: [
                    {
                        'unique-id': 'accounts-service',
                        'node-type': 'database',
                        name: 'Accounts Service',
                        description: 'Changed to database',
                        interfaces: [{ 'unique-id': 'accounts-https', host: 'accounts.internal', port: 8443 }]
                    }
                ],
                relationships: [
                    {
                        'unique-id': 'accounts-self',
                        description: 'Internal healthcheck',
                        'relationship-type': {
                            connects: {
                                source: { node: 'accounts-service' },
                                destination: { node: 'accounts-service' }
                            }
                        }
                    }
                ]
            }, null, 2));

            const deepDrift = await runCli(['validate', '-a', integrationFile, '--deep', '-o', outFile]);
            expect(deepDrift.code).toBe(1);
            const deepFailResult = JSON.parse(fs.readFileSync(outFile, 'utf8'));
            expect(deepFailResult.hasErrors).toBe(true);
            expect(
                deepFailResult.jsonSchemaValidationOutputs.map((o: { code: string; path: string; message: string }) => ({
                    code: o.code,
                    path: o.path,
                    message: o.message
                }))
            ).toEqual([
                {
                    code: 'node-details-stub-drift',
                    path: '/nodes/accounts-service/node-type',
                    message: 'Stub node \'accounts-service\' has node-type \'service\', which does not match canonical node \'accounts-service\' node-type \'database\' in \'./refdata-system.arch.json\'.'
                }
            ]);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('rejects unversioned CALM Hub #<unique-id> references in basic validation (#2682)', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calm-issue27-hub-'));
        try {
            const archFile = path.join(tempDir, 'unversioned-hub.arch.json');
            const outFile = path.join(tempDir, 'out.json');
            const badRef = 'https://hub.example.com/calm/namespaces/traderx/architectures/trading-system#web-gui';

            fs.writeFileSync(archFile, JSON.stringify({
                nodes: [
                    {
                        'unique-id': 'web-gui',
                        'node-type': 'webclient',
                        name: 'Web GUI',
                        description: 'Stub',
                        details: { 'detailed-architecture': badRef }
                    }
                ],
                relationships: [
                    {
                        'unique-id': 'self-rel',
                        description: 'Self check',
                        'relationship-type': {
                            connects: { source: { node: 'web-gui' }, destination: { node: 'web-gui' } }
                        }
                    }
                ]
            }, null, 2));

            const run = await runCli(['validate', '-a', archFile, '-o', outFile]);
            expect(run.code).toBe(1);
            const result = JSON.parse(fs.readFileSync(outFile, 'utf8'));
            expect(result.hasErrors).toBe(true);
            expect(
                result.jsonSchemaValidationOutputs.map((o: { code: string; path: string; message: string }) => ({
                    code: o.code,
                    path: o.path,
                    message: o.message
                }))
            ).toEqual([
                {
                    code: 'node-details-validation',
                    path: '/nodes/web-gui/details/detailed-architecture',
                    message: `CALM Hub reference '${badRef}' must include an explicit '/versions/<version>' segment.`
                }
            ]);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
