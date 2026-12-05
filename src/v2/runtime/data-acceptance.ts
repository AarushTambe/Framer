import { readFileSync } from 'node:fs';
import { validateSafePath } from '../../core/repository/paths';
import type { captureSources } from './source-manifest';

/** A fixed test tool for string-valued JSON catalog entries. Never evaluates project code. */
export function runDataAcceptance(root: string | ReturnType<typeof captureSources>, specPath: string, approvedPaths: readonly string[]) {
    const load = (relative: string) => {
        const source = typeof root === 'string' ? undefined : root.files.find(file => file.path === relative);
        if (typeof root !== 'string' && !source) throw new Error('Acceptance input is outside the captured scope.');
        const bytes = typeof root === 'string' ? readFileSync(validateSafePath(root, relative)) : Buffer.from(source!.contentBase64,'base64');
        if (bytes.length > 256 * 1024) throw new Error('Acceptance input exceeds the size limit.');
        return JSON.parse(bytes.toString('utf8'));
    };
    const spec = load(specPath);
    if (spec?.schemaVersion !== 1 || !Array.isArray(spec.checks) || spec.checks.length < 1 || spec.checks.length > 32 ||
        spec.checks.some((c: {path?: unknown; key?: unknown; equals?: unknown} | null) =>
            !c || typeof c.path !== 'string' || !approvedPaths.includes(c.path) || !c.path.endsWith('.json') ||
            typeof c.key !== 'string' || !c.key.length || c.key.length > 128 || typeof c.equals !== 'string')) {
        throw new Error('Invalid fixed catalog acceptance specification.');
    }
    const checks = spec.checks.map((c: {path: string; key: string; equals: string}) => {
        let passed = false;
        try {
            const value = load(c.path);
            passed = value !== null && typeof value === 'object' && !Array.isArray(value) &&
                Object.hasOwn(value, c.key) && value[c.key] === c.equals;
        } catch { /* A malformed catalog fails its original assertion. */ }
        return {path:c.path, key:c.key, passed};
    }) as {path:string; key:string; passed:boolean}[];
    return {tool:'json-catalog-equality-v1', passed:checks.every(c => c.passed), checks};
}
