import { prefixContentHash, prefixSignature, adapterKeyOf } from './fingerprint.js';

export function indexNodeState(node) {
  const blocksById = new Map();
  const blocksByContent = new Map();
  for (const block of node.blocks ?? []) {
    blocksById.set(block.blockId, block);
    const list = blocksByContent.get(block.contentHash) ?? [];
    list.push(block);
    blocksByContent.set(block.contentHash, list);
  }
  const adaptersById = new Map((node.adapters ?? []).map((adapter) => [adapter.adapterId, adapter]));
  return { node, blocksById, blocksByContent, adaptersById };
}

function resolveKvBlocks(nodeState, request) {
  const misses = [];
  const hits = [];

  for (const item of request.prefix ?? []) {
    const identity = {
      blockId: item.blockId ?? null,
      contentHash: item.contentHash ?? null,
      requestedTokens: item.tokens ?? 0,
    };

    let block = item.blockId ? nodeState.blocksById.get(item.blockId) : undefined;
    if (!block && item.contentHash) {
      const candidates = nodeState.blocksByContent.get(item.contentHash) ?? [];
      block =
        candidates.find(
          (candidate) =>
            candidate.modelVersion === request.modelVersion &&
            candidate.cacheVersion === request.cacheVersion,
        ) ?? candidates[0];
    }

    if (!block) {
      misses.push({ ...identity, status: 'miss', reason: 'block-absent', tokens: identity.requestedTokens });
      continue;
    }

    const base = {
      ...identity,
      resolvedBlockId: block.blockId,
      blockModelVersion: block.modelVersion ?? null,
      blockCacheVersion: block.cacheVersion ?? null,
      blockAdapterId: block.adapterId ?? null,
      tokens: block.tokens ?? identity.requestedTokens,
    };

    if (block.contentHash !== item.contentHash) {
      misses.push({ ...base, status: 'miss', reason: 'content-hash-mismatch' });
      continue;
    }
    if (request.modelVersion && block.modelVersion !== request.modelVersion) {
      misses.push({ ...base, status: 'miss', reason: 'model-version-mismatch' });
      continue;
    }
    if (request.cacheVersion && block.cacheVersion !== request.cacheVersion) {
      misses.push({ ...base, status: 'miss', reason: 'cache-version-mismatch' });
      continue;
    }
    if (request.adapterId && block.adapterId && block.adapterId !== request.adapterId) {
      misses.push({ ...base, status: 'miss', reason: 'adapter-binding-mismatch' });
      continue;
    }

    hits.push({ ...base, status: 'hit', reason: null });
  }

  return { hits, misses };
}

export function resolveAdapter(nodeState, request, adapterRegistry) {
  if (!request.adapterId) {
    return {
      required: false,
      available: true,
      resident: false,
      coldLoad: false,
      adapterId: null,
      revision: null,
      reason: null,
    };
  }

  const node = nodeState.node;
  const resident = nodeState.adaptersById.get(request.adapterId);
  const compatibleWithNode = (entry) =>
    (!node.modelVersion || !entry.modelVersion || entry.modelVersion === node.modelVersion) &&
    (!request.adapterRevision || !entry.revision || entry.revision === request.adapterRevision);

  if (resident) {
    if (compatibleWithNode(resident)) {
      return {
        required: true,
        available: true,
        resident: true,
        coldLoad: false,
        adapterId: request.adapterId,
        revision: resident.revision ?? request.adapterRevision ?? null,
        reason: null,
      };
    }
    return {
      required: true,
      available: false,
      resident: true,
      coldLoad: false,
      adapterId: request.adapterId,
      revision: resident.revision ?? null,
      reason: resident.modelVersion !== node.modelVersion
        ? 'adapter-model-version-mismatch'
        : 'adapter-revision-mismatch',
    };
  }

  const artifact = adapterRegistry.get(request.adapterId);
  if (artifact && compatibleWithNode(artifact)) {
    return {
      required: true,
      available: true,
      resident: false,
      coldLoad: true,
      adapterId: request.adapterId,
      revision: artifact.revision ?? request.adapterRevision ?? null,
      reason: null,
    };
  }

  return {
    required: true,
    available: false,
    resident: false,
    coldLoad: false,
    adapterId: request.adapterId,
    revision: request.adapterRevision ?? null,
    reason: artifact ? 'adapter-artifact-incompatible' : 'adapter-not-deployed',
  };
}

export function resolveReuse(nodeState, request, adapterRegistry) {
  const { hits, misses } = resolveKvBlocks(nodeState, request);
  const adapter = resolveAdapter(nodeState, request, adapterRegistry);
  const contentHash = prefixContentHash(request.prefix);
  const recomputeTokens = misses.reduce((sum, block) => sum + (block.tokens ?? 0), 0);
  const reusedTokens = hits.reduce((sum, block) => sum + (block.tokens ?? 0), 0);

  const prefixSignatureValue = prefixSignature({
    contentHash,
    modelVersion: nodeState.node.modelVersion ?? request.modelVersion,
    cacheVersion: nodeState.node.cacheVersion ?? request.cacheVersion,
    adapterKey: adapter.available ? adapterKeyOf(adapter.adapterId, adapter.revision) : null,
  });

  return {
    targetNodeId: nodeState.node.nodeId,
    nodeModelVersion: nodeState.node.modelVersion ?? null,
    nodeCacheVersion: nodeState.node.cacheVersion ?? null,
    prefixContentHash: contentHash,
    prefixSignature: prefixSignatureValue,
    kv: {
      totalBlocks: hits.length + misses.length,
      hitCount: hits.length,
      missCount: misses.length,
      hitTokens: reusedTokens,
      recomputeTokens,
      hits,
      misses,
    },
    adapter,
  };
}
