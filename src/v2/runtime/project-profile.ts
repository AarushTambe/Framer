import { createHash } from 'node:crypto';
import { canonicalJson } from './packet-seal';
import { inspectSources, validateSourceCreations, type captureSources } from './source-manifest';

type SourceManifest = ReturnType<typeof captureSources>;

const sha256Pattern = /^[a-f0-9]{64}$/;
const repoIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const safeEnvEntries = new Set(['NODE_ENV=test', 'NODE_ENV=production', 'TZ=UTC', 'LANG=C.UTF-8']);
const workspace = '/workspace';
const pinnedNode = '/usr/local/bin/node';
const compiler = `${workspace}/node_modules/typescript/bin/tsc`;
const literalPath = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const packageMetadata = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig(?:\.[^/]+)?\.json)$/i;
const booleanCompilerOptions = new Set([
    'strict', 'skipLibCheck', 'esModuleInterop', 'allowSyntheticDefaultImports',
    'forceConsistentCasingInFileNames', 'noImplicitAny', 'strictNullChecks',
    'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'verbatimModuleSyntax',
    'resolveJsonModule', 'noEmit', 'noEmitOnError', 'allowJs', 'checkJs',
]);
const stringCompilerOptions = new Set(['target', 'module', 'moduleResolution', 'jsx']);

export interface RealProjectProfileV1 {
    schemaVersion: 1;
    profileSha256: string;
    repoRootId: string;
    imageDigest: string;
    dependencyLayerDigest: string;
    lockfilePath: string;
    lockfileSha256: string;
    tsconfigPath: string;
    tsconfigSha256: string;
    allowedSourcePaths: string[];
    editablePaths: string[];
    expectedAbsentPaths: string[];
    protectedTestPaths: string[];
    compileArgv: string[];
    testArgv: string[];
    cwd: '/workspace';
    envAllowlist: string[];
    maxDiagnosticBytes: number;
    timeoutMs: number;
    memoryMb: number;
    pidsLimit: number;
    network: 'none';
}

export type RealProjectProfileRequest = Omit<RealProjectProfileV1, 'schemaVersion' | 'profileSha256' | 'allowedSourcePaths'> & {
    allowedSourcePaths?: string[];
};

function assertDigest(value: unknown, label: string): string {
    if (typeof value !== 'string' || !sha256Pattern.test(value)) {
        throw new Error(`${label} must be a lowercase 64-character SHA-256 digest.`);
    }
    return value;
}

function assertBoundedInt(value: unknown, min: number, max: number, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${label} must be an integer between ${min} and ${max}.`);
    }
    return value;
}

function assertArgv(value: unknown, expected: string[], label: string): string[] {
    if (!Array.isArray(value) || value.length !== expected.length ||
        expected.some((arg, index) => !Object.hasOwn(value, index) || value[index] !== arg)) {
        throw new Error(`${label} must match the exact trusted command.`);
    }
    return expected;
}

function plainFields(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('tsconfig must contain JSON objects for the project and compiler options.');
    }
    return value as Record<string, unknown>;
}

function assertTsconfig(tsconfig: SourceManifest['files'][number], byPath: ReadonlyMap<string, unknown>): void {
    let json: string;
    let config: unknown;
    try {
        const bytes = Buffer.from(tsconfig.contentBase64, 'base64');
        json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        config = JSON.parse(json);
    } catch {
        throw new Error('tsconfig must be valid UTF-8 JSON.');
    }
    const configDirectory = tsconfig.path.slice(0, tsconfig.path.lastIndexOf('/') + 1);
    for (const [key, value] of Object.entries(plainFields(config))) {
        if (key === 'compilerOptions') {
            for (const [name, option] of Object.entries(plainFields(value))) {
                if ((booleanCompilerOptions.has(name) && typeof option === 'boolean') ||
                    (stringCompilerOptions.has(name) && typeof option === 'string' && /^[a-z0-9-]{1,32}$/i.test(option))) {
                    continue;
                }
                throw new Error('tsconfig contains an unsupported compiler option.');
            }
        } else if (key !== 'files' || !Array.isArray(value) || new Set(value).size !== value.length ||
            value.some(file => typeof file !== 'string' || !literalPath.test(file) || !byPath.has(configDirectory + file))) {
            throw new Error('tsconfig accepts only compilerOptions and an exact captured files list.');
        }
    }
    // TypeScript interprets repeated fields from its syntax tree, while JSON.parse discards earlier values.
    const compact = json.replace(/"(?:[^"\\]|\\.)*"|[\t\n\r ]+/g, token =>
        token.startsWith('"') ? JSON.stringify(JSON.parse(token)) : '');
    if (compact !== JSON.stringify(config)) {
        throw new Error('tsconfig must use unique JSON keys.');
    }
}

function assertEnvAllowlist(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 8) {
        throw new Error('envAllowlist must be an array of at most 8 entries.');
    }
    const seen = new Set<string>();
    for (const entry of value) {
        if (typeof entry !== 'string' || !safeEnvEntries.has(entry) || seen.has(entry)) {
            throw new Error('envAllowlist contains an unapproved or duplicate environment entry.');
        }
        seen.add(entry);
    }
    return [...value].sort();
}

/**
 * Builds and validates a canonical `RealProjectProfileV1` bound to an exact captured source manifest.
 * This defines the profile schema and validation only; it grants no execution authority.
 */
export function prepareRealProjectProfile(base: SourceManifest, request: RealProjectProfileRequest): RealProjectProfileV1 {
    const sealed = inspectSources(base, base.sha256).verified;
    if (typeof request.repoRootId !== 'string' || !repoIdPattern.test(request.repoRootId)) {
        throw new Error('repoRootId must be a bounded alphanumeric repository identifier.');
    }
    const imageDigest = assertDigest(request.imageDigest, 'imageDigest');
    const dependencyLayerDigest = assertDigest(request.dependencyLayerDigest, 'dependencyLayerDigest');
    const lockfileSha256 = assertDigest(request.lockfileSha256, 'lockfileSha256');
    const tsconfigSha256 = assertDigest(request.tsconfigSha256, 'tsconfigSha256');

    const byPath = new Map(sealed.files.map(file => [file.path, file]));
    if (sealed.files.some(file => file.path.split('/').some(part => part.toUpperCase() === 'NODE_MODULES'))) {
        throw new Error('Captured source must stay outside the reserved node_modules directory.');
    }
    const lockfile = byPath.get(request.lockfilePath);
    if (!lockfile || !literalPath.test(lockfile.path) || lockfile.sha256 !== lockfileSha256) {
        throw new Error('lockfilePath must exist in the captured source and match lockfileSha256.');
    }
    const tsconfig = byPath.get(request.tsconfigPath);
    if (!tsconfig || tsconfig === lockfile || !literalPath.test(tsconfig.path) || !tsconfig.path.endsWith('.json') ||
        tsconfig.sha256 !== tsconfigSha256) {
        throw new Error('tsconfigPath must name a distinct captured JSON file and match tsconfigSha256.');
    }

    const allowedSourcePaths = sealed.files.map(file => file.path);
    if (request.allowedSourcePaths !== undefined) {
        if (!Array.isArray(request.allowedSourcePaths) ||
            canonicalJson([...request.allowedSourcePaths].sort()) !== canonicalJson(allowedSourcePaths)) {
            throw new Error('allowedSourcePaths must match the exact captured source paths.');
        }
    }

    if (!Array.isArray(request.editablePaths) || !Array.isArray(request.expectedAbsentPaths) ||
        !Array.isArray(request.protectedTestPaths) || request.protectedTestPaths.length === 0) {
        throw new Error('editablePaths, expectedAbsentPaths, and non-empty protectedTestPaths are required.');
    }
    const expectedAbsentPaths = request.expectedAbsentPaths.length
        ? validateSourceCreations(sealed, [...request.expectedAbsentPaths])
        : [];
    const editablePaths = [...request.editablePaths].sort();
    const protectedTestPaths = [...request.protectedTestPaths].sort();
    if (new Set(editablePaths).size !== editablePaths.length ||
        editablePaths.some(file => !byPath.has(file))) {
        throw new Error('editablePaths must name distinct captured source files.');
    }
    if (!editablePaths.length && !expectedAbsentPaths.length) {
        throw new Error('Select at least one editable or expected-absent path.');
    }
    if (new Set(protectedTestPaths).size !== protectedTestPaths.length ||
        protectedTestPaths.some(file => !byPath.has(file) || file === lockfile.path ||
            !literalPath.test(file) || !/(?:\.[cm]?[jt]s|\.oracle\.json)$/.test(file) ||
            editablePaths.includes(file))) {
        throw new Error('protectedTestPaths must be distinct captured literal test files disjoint from writable paths.');
    }
    if (editablePaths.includes(request.lockfilePath) || editablePaths.includes(request.tsconfigPath)) {
        throw new Error('lockfilePath and tsconfigPath must remain read-only.');
    }
    if ([...editablePaths, ...expectedAbsentPaths].some(file => packageMetadata.test(file))) {
        throw new Error('Package metadata and project configuration must remain read-only.');
    }
    assertTsconfig(tsconfig, byPath);

    if (request.cwd !== '/workspace') throw new Error('cwd must be fixed to /workspace.');
    if (request.network !== 'none') throw new Error('network must be fixed to none.');

    const compileArgv = assertArgv(request.compileArgv, [
        pinnedNode, compiler, '--project', `${workspace}/${tsconfig.path}`, '--noEmit', '--incremental', 'false',
    ], 'compileArgv');
    const testArgv = assertArgv(request.testArgv, [
        pinnedNode, '--test', '--test-concurrency=1', ...protectedTestPaths.map(file => `${workspace}/${file}`),
    ], 'testArgv');
    const envAllowlist = assertEnvAllowlist(request.envAllowlist);
    const maxDiagnosticBytes = assertBoundedInt(request.maxDiagnosticBytes, 256, 8192, 'maxDiagnosticBytes');
    const timeoutMs = assertBoundedInt(request.timeoutMs, 1000, 30000, 'timeoutMs');
    const memoryMb = assertBoundedInt(request.memoryMb, 64, 2048, 'memoryMb');
    const pidsLimit = assertBoundedInt(request.pidsLimit, 16, 256, 'pidsLimit');

    const body = {
        schemaVersion: 1 as const,
        repoRootId: request.repoRootId,
        imageDigest,
        dependencyLayerDigest,
        lockfilePath: request.lockfilePath,
        lockfileSha256,
        tsconfigPath: request.tsconfigPath,
        tsconfigSha256,
        allowedSourcePaths,
        editablePaths,
        expectedAbsentPaths,
        protectedTestPaths,
        compileArgv,
        testArgv,
        cwd: '/workspace' as const,
        envAllowlist,
        maxDiagnosticBytes,
        timeoutMs,
        memoryMb,
        pidsLimit,
        network: 'none' as const,
    };
    const profileSha256 = createHash('sha256')
        .update(canonicalJson({ sourceManifestSha256: sealed.sha256, profile: body })).digest('hex');
    return { ...body, profileSha256 };
}

const profileKeys = [
    'schemaVersion', 'profileSha256', 'repoRootId', 'imageDigest', 'dependencyLayerDigest',
    'lockfilePath', 'lockfileSha256', 'tsconfigPath', 'tsconfigSha256', 'allowedSourcePaths',
    'editablePaths', 'expectedAbsentPaths', 'protectedTestPaths', 'compileArgv', 'testArgv',
    'cwd', 'envAllowlist', 'maxDiagnosticBytes', 'timeoutMs', 'memoryMb', 'pidsLimit', 'network',
];

/** Verifies an untrusted `RealProjectProfileV1` against a sealed source manifest and its `profileSha256`. */
export function verifyRealProjectProfile(base: SourceManifest, profile: unknown): RealProjectProfileV1 {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        throw new Error('Invalid RealProjectProfileV1 object.');
    }
    const row = profile as Record<string, unknown>;
    if (Reflect.ownKeys(row).length !== profileKeys.length || profileKeys.some(key => !Object.hasOwn(row, key)) ||
        row.schemaVersion !== 1 || typeof row.profileSha256 !== 'string' || !sha256Pattern.test(row.profileSha256)) {
        throw new Error('RealProjectProfileV1 has unexpected or missing fields.');
    }
    const { schemaVersion: _s, profileSha256, ...request } = row as unknown as RealProjectProfileV1;
    const expected = prepareRealProjectProfile(base, request);
    if (profileSha256 !== expected.profileSha256 || canonicalJson(row) !== canonicalJson(expected)) {
        throw new Error('RealProjectProfileV1 digest or canonical fields mismatch.');
    }
    return expected;
}
