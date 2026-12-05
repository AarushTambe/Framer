// src/core/state/index.ts
import fs from 'fs';
import path from 'path';

export interface ProjectDecisionRecord {
    idOrHeading: string;
    decisionText: string;
    sourceFile: '.framer/decisions.md';
}

export interface PersistentStateInspection {
    framerDirExists: boolean;
    availableStateFiles: string[];
    decisions: ProjectDecisionRecord[];
    projectConstraints: string[];
    activeTasks: string[];
}

const DEFAULT_INIT_TEMPLATES: Record<string, string> = {
    'project.md': '# Project\n\nHigh-level architecture and purpose.',
    'tasks.md': '# Tasks\n\n## Current\n\n## Next',
    'decisions.md': '# Decisions\n\nArchitectural decisions log.',
};

export function getProjectState(repoRoot: string, readFile = (relative: string) => {
    const file = path.join(repoRoot, relative);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined;
}): string {
    const stateFiles = ['project.md', 'tasks.md', 'decisions.md'];
    return stateFiles
        .map(f => {
            const text = readFile(`.framer/${f}`);
            return text === undefined ? '' : `### ${f}\n${text}`;
        })
        .filter(Boolean)
        .join('\n\n');
}

/**
 * Deterministically inspects `.framer/*` persistent repository state without
 * treating default `framer init` placeholder text as authoritative decisions.
 */
export function inspectPersistentProjectState(repoRoot: string): PersistentStateInspection {
    const framerDir = path.join(repoRoot, '.framer');
    if (!fs.existsSync(framerDir)) {
        return {
            framerDirExists: false,
            availableStateFiles: [],
            decisions: [],
            projectConstraints: [],
            activeTasks: [],
        };
    }

    const trackedNames = ['project.md', 'decisions.md', 'tasks.md', 'config.json'];
    const availableStateFiles: string[] = [];
    for (const name of trackedNames) {
        if (fs.existsSync(path.join(framerDir, name))) {
            availableStateFiles.push(`.framer/${name}`);
        }
    }

    const decisions: ProjectDecisionRecord[] = [];
    const decisionsPath = path.join(framerDir, 'decisions.md');
    if (fs.existsSync(decisionsPath)) {
        const raw = fs.readFileSync(decisionsPath, 'utf-8').trim();
        if (raw && raw !== DEFAULT_INIT_TEMPLATES['decisions.md']) {
            const lines = raw.split(/\r?\n/);
            let currentHeading = 'Decision';
            let currentLines: string[] = [];

            const flushSection = () => {
                const body = currentLines
                    .join('\n')
                    .trim()
                    .replace(/^Architectural decisions log\.$/i, '')
                    .trim();
                if (!body) return;

                const bulletItems = body
                    .split(/\r?\n/)
                    .map(l => l.trim())
                    .filter(l => /^[-*]\s+/.test(l));

                if (bulletItems.length > 0 && currentHeading === 'Decision') {
                    bulletItems.forEach((b, idx) => {
                        const clean = b.replace(/^[-*]\s+/, '').trim();
                        if (clean) {
                            decisions.push({
                                idOrHeading: `Decision-${idx + 1}`,
                                decisionText: clean,
                                sourceFile: '.framer/decisions.md',
                            });
                        }
                    });
                } else {
                    decisions.push({
                        idOrHeading: currentHeading,
                        decisionText: body,
                        sourceFile: '.framer/decisions.md',
                    });
                }
            };

            for (const line of lines) {
                const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
                if (headingMatch) {
                    const title = headingMatch[1].trim();
                    if (title.toLowerCase() === 'decisions') continue;
                    flushSection();
                    currentHeading = title;
                    currentLines = [];
                } else {
                    currentLines.push(line);
                }
            }
            flushSection();
        }
    }

    const projectConstraints: string[] = [];
    const projectPath = path.join(framerDir, 'project.md');
    if (fs.existsSync(projectPath)) {
        const raw = fs.readFileSync(projectPath, 'utf-8').trim();
        if (raw && raw !== DEFAULT_INIT_TEMPLATES['project.md']) {
            for (const line of raw.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || /^#\s+Project$/i.test(trimmed)) continue;
                if (trimmed === 'High-level architecture and purpose.') continue;
                projectConstraints.push(trimmed.replace(/^[-*]\s+/, ''));
            }
        }
    }

    const activeTasks: string[] = [];
    const tasksPath = path.join(framerDir, 'tasks.md');
    if (fs.existsSync(tasksPath)) {
        const raw = fs.readFileSync(tasksPath, 'utf-8').trim();
        if (raw && raw !== DEFAULT_INIT_TEMPLATES['tasks.md']) {
            for (const line of raw.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed || /^#{1,3}\s+(Tasks|Current|Next)$/i.test(trimmed)) continue;
                activeTasks.push(trimmed.replace(/^[-*]\s+/, ''));
            }
        }
    }

    return {
        framerDirExists: true,
        availableStateFiles,
        decisions,
        projectConstraints,
        activeTasks,
    };
}
