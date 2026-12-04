import { createHash } from 'node:crypto';

export function shortHash(input, length = 12) {
  const canonical = typeof input === 'string' ? input : JSON.stringify(input);
  return createHash('sha256').update(canonical).digest('hex').slice(0, length);
}

export function prefixContentHash(prefix) {
  const canonical = (prefix ?? [])
    .map((block) => `${block.contentHash ?? block.blockId ?? ''}:${block.tokens ?? 0}`)
    .join('|');
  return `ch-${shortHash(canonical, 16)}`;
}

export function adapterKeyOf(adapterId, revision) {
  if (!adapterId) return null;
  return revision ? `${adapterId}@${revision}` : adapterId;
}

export function prefixSignature({ contentHash, modelVersion, cacheVersion, adapterKey }) {
  const canonical = JSON.stringify({
    contentHash: contentHash ?? null,
    modelVersion: modelVersion ?? null,
    cacheVersion: cacheVersion ?? null,
    adapterKey: adapterKey ?? null,
  });
  return `sig-${shortHash(canonical, 16)}`;
}

export function expectedSignatureForRequest(request) {
  const contentHash = prefixContentHash(request.prefix);
  return prefixSignature({
    contentHash,
    modelVersion: request.modelVersion,
    cacheVersion: request.cacheVersion,
    adapterKey: adapterKeyOf(request.adapterId, request.adapterRevision),
  });
}
