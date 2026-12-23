import type {
  ChainStep,
  DependencyChain,
  DependencyKind,
  DependentInfo,
  GraphAnalysis,
  InstalledInstance,
  InstanceBlastRadius,
  LockfileGraph,
  LockfileNode,
} from '../types.js';

interface ReverseEdge {
  parentId: string;
  kind: DependencyKind;
}

/**
 * Build a reverse-adjacency map: targetNodeId -> list of parent edges.
 */
function buildReverseIndex(graph: LockfileGraph): Map<string, ReverseEdge[]> {
  const reverse = new Map<string, ReverseEdge[]>();
  for (const node of graph.nodes.values()) {
    for (const edge of node.edges) {
      const list = reverse.get(edge.targetId) ?? [];
      list.push({ parentId: node.id, kind: edge.kind });
      reverse.set(edge.targetId, list);
    }
  }
  return reverse;
}

/**
 * Find the shortest path from root ("") to `targetId` using BFS.
 * Outgoing edges are sorted alphabetically for deterministic tie-breaking.
 */
function findShortestChain(graph: LockfileGraph, targetId: string): DependencyChain {
  const rootNode = graph.nodes.get('');
  const targetNode = graph.nodes.get(targetId);

  if (!rootNode || !targetNode) {
    return { steps: [], rootKind: 'prod' };
  }

  const queue: string[] = [''];
  const visited = new Set<string>(['']);
  const parentMap = new Map<string, { parentId: string; kind: DependencyKind }>();

  let found = false;
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    if (currentId === targetId) {
      found = true;
      break;
    }

    const currentNode = graph.nodes.get(currentId);
    if (!currentNode) continue;

    const sortedEdges = [...currentNode.edges].sort(
      (a, b) => a.name.localeCompare(b.name) || a.targetId.localeCompare(b.targetId),
    );

    for (const edge of sortedEdges) {
      if (!visited.has(edge.targetId)) {
        visited.add(edge.targetId);
        parentMap.set(edge.targetId, { parentId: currentId, kind: edge.kind });
        queue.push(edge.targetId);
      }
    }
  }

  if (!found) {
    return {
      steps: [
        {
          nodeId: targetNode.id,
          name: targetNode.name,
          alias: targetNode.alias,
          version: targetNode.version,
        },
      ],
      rootKind: targetNode.dev ? 'dev' : targetNode.optional ? 'optional' : targetNode.peer ? 'peer' : 'prod',
    };
  }

  const steps: ChainStep[] = [];
  let cursor: string | undefined = targetId;
  while (cursor !== undefined) {
    const node = graph.nodes.get(cursor)!;
    const link = parentMap.get(cursor);
    steps.push({
      nodeId: node.id,
      name: node.name,
      alias: node.alias,
      version: node.version,
      kind: link?.kind,
    });
    cursor = link?.parentId;
  }

  steps.reverse();
  const rootKind = steps[1]?.kind ?? 'prod';
  return { steps, rootKind };
}

/** Upper bound on chains enumerated per instance by findAllChains. */
export const MAX_ALL_CHAINS = 100;

/**
 * Find every simple path from root ("") to `targetId` with a cycle-safe DFS
 * (a node already on the current path is never revisited). Edges are walked
 * in the same deterministic order as the BFS above. Enumeration stops after
 * MAX_ALL_CHAINS chains so dense graphs cannot blow up the output.
 */
function findAllChains(graph: LockfileGraph, targetId: string): DependencyChain[] {
  const rootNode = graph.nodes.get('');
  if (!rootNode || !graph.nodes.has(targetId)) return [];

  const chains: DependencyChain[] = [];
  const visited = new Set<string>(['']);
  const steps: ChainStep[] = [
    { nodeId: rootNode.id, name: rootNode.name, alias: rootNode.alias, version: rootNode.version },
  ];

  const walk = (currentId: string): void => {
    if (chains.length >= MAX_ALL_CHAINS) return;
    if (currentId === targetId) {
      chains.push({ steps: [...steps], rootKind: steps[1]?.kind ?? 'prod' });
      return;
    }
    const currentNode = graph.nodes.get(currentId);
    if (!currentNode) return;
    const sortedEdges = [...currentNode.edges].sort(
      (a, b) => a.name.localeCompare(b.name) || a.targetId.localeCompare(b.targetId),
    );
    for (const edge of sortedEdges) {
      if (chains.length >= MAX_ALL_CHAINS) return;
      if (visited.has(edge.targetId)) continue;
      const targetNode = graph.nodes.get(edge.targetId);
      if (!targetNode) continue;
      visited.add(edge.targetId);
      steps.push({
        nodeId: targetNode.id,
        name: targetNode.name,
        alias: targetNode.alias,
        version: targetNode.version,
        kind: edge.kind,
      });
      walk(edge.targetId);
      steps.pop();
      visited.delete(edge.targetId);
    }
  };

  walk('');
  return chains;
}

export interface AnalyzeGraphOptions {
  /** Enumerate every simple root-to-instance chain into `allChains`. */
  allPaths?: boolean;
}

/**
 * Compute blast radius isolated to a single installed instance (`nodeId`).
 */
function computeInstanceBlastRadius(
  nodeId: string,
  dependents: DependentInfo[],
  rootNode: LockfileNode | undefined,
  reverse: Map<string, ReverseEdge[]>,
): InstanceBlastRadius {
  const directDependents = [...new Set(dependents.map((d) => d.name))].sort();
  const requiredByPeer = [...new Set(dependents.filter((d) => d.requiredByPeer).map((d) => d.name))].sort();

  const walkAncestors = (includePeer: boolean): Set<string> => {
    const ancestors = new Set<string>([nodeId]);
    const revQueue = [nodeId];
    while (revQueue.length > 0) {
      const curr = revQueue.shift()!;
      const parents = reverse.get(curr) ?? [];
      for (const p of parents) {
        if (!includePeer && p.kind === 'peer') continue;
        if (p.parentId !== '' && !ancestors.has(p.parentId)) {
          ancestors.add(p.parentId);
          revQueue.push(p.parentId);
        }
      }
    }
    return ancestors;
  };

  const nonPeerAncestors = walkAncestors(false);
  const allAncestors = walkAncestors(true);

  const affectedRootDeps: string[] = [];
  const peerAffectedRootDeps: string[] = [];
  if (rootNode) {
    for (const edge of rootNode.edges) {
      if (edge.targetId === nodeId) continue;
      if (nonPeerAncestors.has(edge.targetId)) {
        affectedRootDeps.push(edge.name);
      } else if (allAncestors.has(edge.targetId)) {
        peerAffectedRootDeps.push(edge.name);
      }
    }
  }

  return {
    directDependents,
    affectedRootDeps: [...new Set(affectedRootDeps)].sort(),
    peerAffectedRootDeps: [...new Set(peerAffectedRootDeps)].sort(),
    requiredByPeer,
  };
}

/**
 * Analyze why `packageName` is in `graph`: its installed instances, shortest chains
 * back to the root app, direct dependents, and per-instance + aggregated blast radius.
 */
export function analyzeGraph(
  graph: LockfileGraph,
  packageName: string,
  options: AnalyzeGraphOptions = {},
): GraphAnalysis {
  const instanceIds = graph.byName.get(packageName) ?? [];
  const reverse = buildReverseIndex(graph);
  const rootNode = graph.nodes.get('');

  const rootDirectEdges = new Map<string, DependencyKind>();
  if (rootNode) {
    for (const edge of rootNode.edges) {
      rootDirectEdges.set(edge.targetId, edge.kind);
    }
  }

  const directKindsSet = new Set<DependencyKind>();
  const allDirectDependents = new Set<string>();
  const allAffectedRootDeps = new Set<string>();
  const allPeerAffectedRootDeps = new Set<string>();
  const allRequiredByPeer = new Set<string>();
  const instances: InstalledInstance[] = [];

  for (const nodeId of instanceIds) {
    const node = graph.nodes.get(nodeId);
    if (!node) continue;

    const rawDirectKind = rootDirectEdges.get(nodeId);
    // An aliased package (e.g. "my-ms": "npm:ms@2.1.3") is a direct dep as "my-ms", not as "ms"
    const isDirect = rawDirectKind !== undefined && (node.alias === undefined || node.alias === packageName);
    const directKind = isDirect ? rawDirectKind : undefined;
    if (directKind) {
      directKindsSet.add(directKind);
    }

    const shortestChain = findShortestChain(graph, nodeId);
    let allChains: DependencyChain[] | undefined;
    if (options.allPaths) {
      const found = findAllChains(graph, nodeId);
      allChains = found.length > 0 ? found : [shortestChain];
    }

    const revEdges = reverse.get(nodeId) ?? [];
    const dependents: DependentInfo[] = [];
    for (const rev of revEdges) {
      if (rev.parentId === '') continue;
      const parentNode = graph.nodes.get(rev.parentId);
      if (!parentNode) continue;
      dependents.push({
        nodeId: parentNode.id,
        name: parentNode.name,
        version: parentNode.version,
        kind: rev.kind,
        requiredByPeer: rev.kind === 'peer',
      });
    }
    dependents.sort((a, b) => a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId));

    const instanceBlast = computeInstanceBlastRadius(nodeId, dependents, rootNode, reverse);
    for (const d of instanceBlast.directDependents) allDirectDependents.add(d);
    for (const r of instanceBlast.affectedRootDeps) allAffectedRootDeps.add(r);
    for (const pr of instanceBlast.peerAffectedRootDeps) allPeerAffectedRootDeps.add(pr);
    for (const p of instanceBlast.requiredByPeer) allRequiredByPeer.add(p);

    instances.push({
      nodeId,
      name: node.name,
      alias: node.alias,
      version: node.version,
      isDirect,
      directKind,
      optional: node.optional,
      shortestChain,
      allChains,
      dependents,
      blastRadius: instanceBlast,
    });
  }

  const peerOnlyRootDeps = [...allPeerAffectedRootDeps]
    .filter((d) => !allAffectedRootDeps.has(d))
    .sort();

  return {
    lockfileType: graph.lockfileType,
    packageName,
    rootName: graph.rootName,
    found: instances.length > 0,
    instances,
    blastRadius: {
      isDirectDependency: directKindsSet.size > 0,
      directKinds: [...directKindsSet].sort(),
      directDependents: [...allDirectDependents].sort(),
      affectedRootDeps: [...allAffectedRootDeps].sort(),
      peerAffectedRootDeps: peerOnlyRootDeps,
      requiredByPeer: [...allRequiredByPeer].sort(),
    },
  };
}
