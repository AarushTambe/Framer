import fs from 'node:fs';
import path from 'node:path';
import { captureSources } from '../../v2/runtime/source-manifest';
import { Retriever, SearchResult } from './interface';
import { getDb } from '../indexer/db';

export class FTS5Retriever implements Retriever {
    constructor(private repoRoot: string) {}

    /**
     * V1 Query Normalization:
     * Aggressively strips punctuation and native FTS5 operators (like *, OR, NEAR)
     * for SQL safety. Terms are forced into a quoted AND conjunction.
     * This intentionally limits natural FTS5 semantics to ensure a deterministic
     * and crash-free search experience for basic queries.
     */
    private sanitizeQuery(query: string): string {
        const clean = query.replace(/[^\p{L}\p{N}\s_]/gu, ' ').trim();
        if (!clean) return '';
        return clean.split(/\s+/).map(term => `"${term}"`).join(' AND ');
    }

    // Using 1000 as a technical safeguard against OOM on extremely broad queries,
    // not as a semantic retrieval limit. The Context Engine determines actual usage.
    search(query: string, limit: number = 1000): SearchResult[] {
        const safeQuery = this.sanitizeQuery(query);
        if (!safeQuery) return [];
        const db = getDb(this.repoRoot, { readonly: true });
        if (!db) return [];

        try {
            const stmt = db.prepare(`
                SELECT path, start_line as startLine, end_line as endLine, content, rank as score
                FROM chunks 
                WHERE chunks MATCH ? 
                ORDER BY rank 
                LIMIT ?
            `);
            
            return stmt.all(safeQuery, limit) as SearchResult[];
        } catch (e) {
            console.error("Search error:", e);
            return [];
        } finally {
            db.close();
        }
    }
}

export function readPublicSource(repoRoot: string, relative: string): string {
    const { files: [file] } = captureSources(repoRoot, [relative]);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(file.contentBase64, 'base64'));
}

export function searchPublicCode(repoRoot: string, query: string) {
    const dir = path.join(fs.realpathSync(repoRoot), '.framer');
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(dir) !== dir) return [];
    for (const name of ['index.db', 'index.db-wal', 'index.db-shm', 'index.db-journal']) {
        const info = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
        if (info && (!info.isFile() || info.nlink !== 1)) return [];
    }
    const rows = new FTS5Retriever(repoRoot).search(query, 32);
    const files = new Map<string, string[]>();
    return rows.filter(row => {
        if (row.path.includes('\\') || !Number.isSafeInteger(row.startLine) || !Number.isSafeInteger(row.endLine) ||
            row.startLine < 1 || row.endLine < row.startLine) return false;
        try {
            if (!files.has(row.path)) files.set(row.path, readPublicSource(repoRoot, row.path).replace(/\r\n/g, '\n').split('\n'));
            const lines = files.get(row.path)!;
            if (row.endLine > lines.length) return false;
            const exact = lines.slice(row.startLine - 1, row.endLine).join('\n');
            const retained = row.content.replace(/\r\n/g, '\n');
            return retained === exact || (row.endLine < lines.length && retained === exact + '\n');
        } catch {
            return false;
        }
    });
}
