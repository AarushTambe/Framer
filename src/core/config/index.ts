// src/core/config/index.ts
import fs from 'fs';
import path from 'path';

export interface FramerConfig {
    tokenBudget: number;
    ignore: string[];
    tokenProfiles?: Record<string, {bytesPerToken: number; promptOverheadTokens: number; toolOverheadTokens: number}>;
}

export function getConfig(repoRoot: string, readFile = (relative: string) => {
    const file = path.join(repoRoot, relative);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined;
}): FramerConfig {
    const defaultConfig: FramerConfig = { tokenBudget: 12000, ignore: [] };
    try {
        const content = readFile('.framer/config.json');
        if (content !== undefined) {
            const parsed = JSON.parse(content);
            return { ...defaultConfig, ...parsed };
        }
    } catch (e) {
        // Fallback to default if config is missing or malformed
    }
    return defaultConfig;
}
