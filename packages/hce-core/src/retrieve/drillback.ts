/**
 * Provenance Drill API
 *
 * Recursively traverses the atom_links table downward from any level (L4/L3/L2/L1)
 * to build a full provenance tree back to L0 source messages.
 *
 * Usage:
 *   drill(store, someL4Id) → ProvenanceNode tree + formatted string
 */

import type { HCEStore } from '../store.ts';
import type { ProvenanceNode, DrillResult } from '../types.ts';

// ── Level Names ───────────────────────────────────────────────

const LEVEL_NAMES: Record<number, string> = {
  0: 'L0 Message',
  1: 'L1 Atom',
  2: 'L2 Cluster',
  3: 'L3 Entity State',
  4: 'L4 World Model',
};

// ── Level Detection ───────────────────────────────────────────

/**
 * Detect which level an ID belongs to by checking tables in order: L4, L3, L2, L1.
 * Returns the level number and a summary string, or null if not found.
 */
function detectLevel(store: HCEStore, id: string): { level: number; type: ProvenanceNode['type']; summary: string } | null {
  // Check L4
  const wm = store.getWorldModelEntry(id);
  if (wm) {
    return { level: 4, type: 'world_model', summary: `[${wm.theme}] ${wm.summary}` };
  }

  // Check L3
  const es = store.getEntityStateEntry(id);
  if (es) {
    return { level: 3, type: 'entity_state', summary: `[${es.entity_id}] ${es.summary}` };
  }

  // Check L2
  const cl = store.getClusterEntry(id);
  if (cl) {
    return { level: 2, type: 'cluster', summary: `[${cl.cluster_type}] ${cl.summary}` };
  }

  // Check L1
  const atom = store.getAtom(id);
  if (atom) {
    return { level: 1, type: 'atom', summary: `${atom.subject} ${atom.predicate} ${atom.object}` };
  }

  // Check L0
  const msg = store.getMessage(id);
  if (msg) {
    return { level: 0, type: 'message', summary: `[${msg.role}] ${msg.content.slice(0, 120)}` };
  }

  return null;
}

// ── Recursive Tree Builder ────────────────────────────────────

/**
 * Build a provenance tree by recursively following atom_links downward.
 * At L1 atoms, follows message_atoms to reach L0 messages.
 */
function buildTree(store: HCEStore, id: string, visited: Set<string>): ProvenanceNode | null {
  // Prevent infinite loops
  if (visited.has(id)) return null;
  visited.add(id);

  const detected = detectLevel(store, id);
  if (!detected) return null;

  const node: ProvenanceNode = {
    level: detected.level,
    id,
    type: detected.type,
    summary: detected.summary,
    children: [],
  };

  if (detected.level === 0) {
    // L0 messages are leaf nodes — no further traversal
    return node;
  }

  if (detected.level === 1) {
    // L1 atoms: follow message_atoms junction to L0 messages
    const messages = store.traceToMessages(id);
    for (const msg of messages) {
      if (visited.has(msg.id)) continue;
      visited.add(msg.id);
      node.children.push({
        level: 0,
        id: msg.id,
        type: 'message',
        summary: `[${msg.role}] ${msg.content.slice(0, 120)}`,
        linkType: 'source',
        children: [],
      });
    }
    return node;
  }

  // L2, L3, L4: follow atom_links downward
  const childLinks = store.getChildLinks(id);
  for (const link of childLinks) {
    const childNode = buildTree(store, link.child_id, visited);
    if (childNode) {
      childNode.linkType = link.link_type;
      node.children.push(childNode);
    }
  }

  return node;
}

// ── Tree Formatting ───────────────────────────────────────────

/**
 * Count all message (L0) nodes in a provenance tree.
 */
function countMessages(node: ProvenanceNode): number {
  if (node.type === 'message') return 1;
  let count = 0;
  for (const child of node.children) {
    count += countMessages(child);
  }
  return count;
}

/**
 * Compute the maximum depth of the tree.
 */
function treeDepth(node: ProvenanceNode): number {
  if (node.children.length === 0) return 1;
  let maxChildDepth = 0;
  for (const child of node.children) {
    const d = treeDepth(child);
    if (d > maxChildDepth) maxChildDepth = d;
  }
  return 1 + maxChildDepth;
}

/**
 * Format a provenance tree as a human-readable indented string.
 */
function formatTree(node: ProvenanceNode, indent: number = 0): string {
  const prefix = '  '.repeat(indent);
  const levelLabel = LEVEL_NAMES[node.level] ?? `L${node.level}`;
  const linkLabel = node.linkType ? ` (${node.linkType})` : '';
  const idShort = node.id.slice(0, 12);

  let line = `${prefix}${levelLabel} [${idShort}…]${linkLabel}\n`;
  line += `${prefix}  "${node.summary}"\n`;

  for (const child of node.children) {
    line += formatTree(child, indent + 1);
  }

  return line;
}

// ── Public API ────────────────────────────────────────────────

/**
 * Drill into the provenance chain for any ID (L4, L3, L2, or L1).
 * Returns a full tree with formatted human-readable output.
 *
 * @param store - HCEStore instance
 * @param id - The ID of an L4, L3, L2, or L1 item
 * @returns DrillResult with tree, depth, message count, and formatted string
 * @throws Error if the ID is not found in any level
 */
export function drill(store: HCEStore, id: string): DrillResult {
  const root = buildTree(store, id, new Set());

  if (!root) {
    throw new Error(`ID not found in any level: ${id}`);
  }

  const depth = treeDepth(root);
  const msgCount = countMessages(root);

  // Build formatted output
  let formatted = `═══ PROVENANCE DRILL ═══\n`;
  formatted += `Root: ${LEVEL_NAMES[root.level] ?? `L${root.level}`} [${root.id.slice(0, 12)}…]\n`;
  formatted += `Depth: ${depth} levels\n`;
  formatted += `Source messages: ${msgCount}\n`;
  formatted += `───────────────────────\n`;
  formatted += formatTree(root);

  return {
    root,
    depth,
    messageCount: msgCount,
    formatted,
  };
}