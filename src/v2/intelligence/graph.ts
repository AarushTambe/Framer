import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateSafePath } from '../../core/repository/paths';
import { TreeSitterSyntaxAdapter } from '../providers/syntax/TreeSitterSyntaxAdapter';
import { RepositoryIntelligenceService } from './index';

type Relation = 'contains' | 'imports';
type Direction = 'outgoing' | 'incoming' | 'both';
const identifier = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;
interface Source {
    path: string;
    contentHash?: string;
    line?: number;
    endLine?: number;
}
interface GraphNode {
    id: string;
    kind: 'repository' | 'folder' | 'file' | 'symbol';
    label: string;
    source?: Source;
}
interface GraphEdge {
    from: string;
    to: string;
    relation: Relation;
    provenance: 'observed';
    source: Source;
    typeOnly?: boolean;
}

export function repositoryGraph(repoRoot: string, options: {
    root?: string;
    depth: number;
    limit: number;
    direction: Direction;
    relation?: Relation;
    find?: string;
    catalogPaths?: readonly string[];
}) {
    const intelligence = new RepositoryIntelligenceService(repoRoot);
    const catalogs = new Set(options.catalogPaths ?? []);
    const discovered = [...new Set([...intelligence.discoverRepositoryFiles(), ...catalogs])].sort();
    const selected = new Set(discovered.slice(0, 200));
    const parser = new TreeSitterSyntaxAdapter(repoRoot);
    const sourceBuffer = Buffer.alloc(256 * 1024 + 1);
    const nodes = new Map<string, GraphNode>();
    const edges: GraphEdge[] = [];
    const revision = createHash('sha256').update('framer:observed-repository-graph:v2\n');
    const contain = (from: string, to: string, source: Source) => {
        edges.push({ from, to, relation: 'contains', provenance: 'observed', source });
    };
    nodes.set('repository', { id: 'repository', kind: 'repository', label: path.basename(repoRoot) });

    let partial = discovered.length > selected.size;
    for (const filePath of selected) {
        const fd = fs.openSync(validateSafePath(repoRoot, filePath), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        let size = 0;
        try {
            if (fs.fstatSync(fd).isFile()) {
                while (size < sourceBuffer.length) {
                    const count = fs.readSync(fd, sourceBuffer, size, sourceBuffer.length - size, null);
                    if (!count) break;
                    size += count;
                }
            } else {
                size = sourceBuffer.length;
            }
        } finally {
            fs.closeSync(fd);
        }
        if (size === sourceBuffer.length) {
            partial = true;
            continue;
        }
        const bytes = sourceBuffer.subarray(0, size);
        const contentHash = createHash('sha256').update(bytes).digest('hex');
        const file = catalogs.has(filePath) ? { symbols: [], imports: [] } : parser.analyzeSource(filePath, bytes.toString('utf8'));
        revision.update(JSON.stringify([filePath, contentHash]) + '\n');
        const source = { path: filePath, contentHash };
        const segments = filePath.split('/');
        let parent = 'repository';
        for (let i = 1; i < segments.length; i++) {
            const folder = segments.slice(0, i).join('/');
            const id = `folder:${folder}`;
            if (!nodes.has(id)) {
                nodes.set(id, { id, kind: 'folder', label: segments[i - 1], source: { path: folder } });
                contain(parent, id, { path: folder });
            }
            parent = id;
        }
        const fileId = `file:${filePath}`;
        nodes.set(fileId, { id: fileId, kind: 'file', label: segments.at(-1)!, source });
        contain(parent, fileId, source);
        for (const symbol of file.symbols) {
            // Computed, destructured and quoted declarations can contain arbitrary source expressions.
            const names = symbol.id.slice(filePath.length + 1).split('.');
            if (!symbol.id.startsWith(filePath + '#') || names.length > 2 ||
                names.at(-1) !== symbol.name || names.some((name) => name.length > 255 || !identifier.test(name))) {
                partial = true;
                continue;
            }
            const id = `symbol:${symbol.id}`;
            if (nodes.has(id)) continue;
            const location = { ...source, line: symbol.startLine, endLine: symbol.endLine };
            nodes.set(id, { id, kind: 'symbol', label: symbol.name, source: location });
            contain(fileId, id, location);
        }
        for (const edge of file.imports) {
            if (!edge.isExternal && edge.resolvedFile && selected.has(edge.resolvedFile)) {
                edges.push({
                    from: fileId, to: `file:${edge.resolvedFile}`, relation: 'imports',
                    provenance: 'observed', source: { ...source, line: edge.line },
                    typeOnly: edge.isTypeOnly,
                });
            }
        }
    }

    const root = options.root ?? 'repository';
    if (!nodes.has(root)) throw new Error('Graph root was not found in the inspected repository.');
    const adjacency = new Map<string, string[]>();
    const link = (from: string, to: string) => {
        const neighbors = adjacency.get(from) ?? [];
        neighbors.push(to);
        adjacency.set(from, neighbors);
    };
    const topology = edges.filter(({ from, to }) => nodes.has(from) && nodes.has(to));
    // The root's basename is a display label. Independently restored copies have different basenames.
    const revisionNodes = [...nodes.values()].map(node =>
        node.kind === 'repository' ? { id: node.id, kind: node.kind } : node);
    revision.update(JSON.stringify({ nodes: revisionNodes, edges: topology }));
    const usableEdges = topology.filter(({ relation }) => !options.relation || options.relation === relation);
    for (const edge of usableEdges) {
        if (options.direction !== 'incoming') link(edge.from, edge.to);
        if (options.direction !== 'outgoing') link(edge.to, edge.from);
    }
    const queue = [{ id: root, depth: 0 }];
    const visited = new Set([root]);
    for (const current of queue) {
        for (const neighbor of adjacency.get(current.id) ?? []) {
            if (visited.has(neighbor)) continue;
            if (current.depth >= options.depth || visited.size >= options.limit) {
                partial = true;
                continue;
            }
            visited.add(neighbor);
            queue.push({ id: neighbor, depth: current.depth + 1 });
        }
    }
    const induced = usableEdges.filter(({ from, to }) => visited.has(from) && visited.has(to));
    const needle = options.find?.toLowerCase();
    const matches = needle
        ? [...nodes.values()].filter((node) => node.id.toLowerCase().includes(needle)).slice(0, 20)
        : undefined;
    return {
        schemaVersion: 1,
        revision: revision.digest('hex'),
        capturedAt: new Date().toISOString(),
        root,
        partial: partial || induced.length > 400,
        inspectedFiles: selected.size,
        nodes: [...visited].map((id) => nodes.get(id)!),
        edges: induced.slice(0, 400),
        ...(matches ? { matches } : {}),
    };
}
