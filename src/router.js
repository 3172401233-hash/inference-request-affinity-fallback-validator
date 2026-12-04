import { ScenarioError } from './errors.js';

function resolveFallbackIds(attempt, request, session, policy, nodes, ownerNodeId) {
  const explicit =
    attempt.fallbackNodeIds ??
    request.fallbackNodeIds ??
    session?.fallbackNodeIds ??
    policy.fallbackNodeIds ??
    [];
  const ids = [...explicit];
  for (const node of nodes) {
    if (node.nodeId !== ownerNodeId && !ids.includes(node.nodeId)) {
      ids.push(node.nodeId);
    }
  }
  return ids;
}

export function routeAttempt({ attempt, request, session, policy, nodes, nodesById, statusAt }) {
  const ownerNodeId = request.ownerNodeId ?? session?.ownerNodeId ?? null;
  if (ownerNodeId && !nodesById.has(ownerNodeId)) {
    throw new ScenarioError(`亲和归属节点不存在: ${ownerNodeId}`, {
      requestId: request.requestId,
      attemptId: attempt.attemptId,
    });
  }

  const ownerStatus = ownerNodeId ? statusAt(ownerNodeId) : null;
  const forced = attempt.forceFallback === true || policy.fallbackMode === 'forced';
  const fallbackNodeIds = resolveFallbackIds(attempt, request, session, policy, nodes, ownerNodeId);
  const fallbackCandidates = fallbackNodeIds
    .map((id) => nodesById.get(id))
    .filter(Boolean);
  const healthyFallback = fallbackCandidates.find((node) => statusAt(node.nodeId) === 'healthy') ?? null;

  const base = {
    ownerNodeId,
    ownerStatus,
    forced,
    fallbackNodeIds,
  };

  if (attempt.nodeId) {
    const target = nodesById.get(attempt.nodeId);
    if (!target) {
      throw new ScenarioError(`尝试引用了不存在的节点: ${attempt.nodeId}`, {
        requestId: request.requestId,
        attemptId: attempt.attemptId,
      });
    }
    const targetStatus = statusAt(target.nodeId);
    let routingKind;
    let decisionReason;

    if (target.nodeId === ownerNodeId) {
      routingKind = attempt.kind === 'retry' ? 'affinity-return' : 'affinity-hit';
      decisionReason = 'explicit-node-is-affinity-owner';
    } else if (ownerStatus === 'failed') {
      routingKind = 'fallback';
      decisionReason = `affinity-owner-${ownerStatus}`;
    } else if (forced) {
      routingKind = 'forced-fallback';
      decisionReason = attempt.forceFallback ? 'attempt-force-flag' : 'policy-forced-mode';
    } else if (attempt.kind === 'retry') {
      routingKind = 'retry-to-alternative';
      decisionReason = 'explicit-retry-target-alternative';
    } else {
      routingKind = 'cross-node';
      decisionReason = 'explicit-node-diverges-from-affinity';
    }

    return {
      ...base,
      targetNodeId: target.nodeId,
      targetStatus,
      routingKind,
      decisionReason,
      dispatchable: targetStatus === 'healthy',
      error: targetStatus === 'healthy' ? null : `target-node-${targetStatus}`,
    };
  }

  if (forced) {
    const target = healthyFallback ?? fallbackCandidates[0] ?? null;
    if (!target) {
      return {
        ...base,
        targetNodeId: null,
        targetStatus: null,
        routingKind: 'forced-fallback',
        decisionReason: 'forced-but-no-fallback-node',
        dispatchable: false,
        error: 'forced-fallback-no-target',
      };
    }
    const targetStatus = statusAt(target.nodeId);
    return {
      ...base,
      targetNodeId: target.nodeId,
      targetStatus,
      routingKind: 'forced-fallback',
      decisionReason: attempt.forceFallback ? 'attempt-force-flag' : 'policy-forced-mode',
      dispatchable: targetStatus === 'healthy',
      error: targetStatus === 'healthy' ? null : `target-node-${targetStatus}`,
    };
  }

  if (ownerNodeId) {
    if (ownerStatus === 'healthy') {
      return {
        ...base,
        targetNodeId: ownerNodeId,
        targetStatus: 'healthy',
        routingKind: attempt.kind === 'retry' ? 'affinity-return' : 'affinity-hit',
        decisionReason: 'affinity-owner-healthy',
        dispatchable: true,
        error: null,
      };
    }

    if (policy.retryWhenOwnerUnavailable === 'fail') {
      return {
        ...base,
        targetNodeId: ownerNodeId,
        targetStatus: ownerStatus,
        routingKind: 'affinity-unavailable',
        decisionReason: 'strict-affinity-policy',
        dispatchable: false,
        error: `affinity-owner-${ownerStatus}`,
      };
    }

    const target = healthyFallback ?? fallbackCandidates[0] ?? null;
    if (!target) {
      return {
        ...base,
        targetNodeId: null,
        targetStatus: null,
        routingKind: 'fallback',
        decisionReason: `affinity-owner-${ownerStatus}-no-fallback`,
        dispatchable: false,
        error: 'no-fallback-node',
      };
    }
    const targetStatus = statusAt(target.nodeId);
    return {
      ...base,
      targetNodeId: target.nodeId,
      targetStatus,
      routingKind: 'fallback',
      decisionReason: `affinity-owner-${ownerStatus}`,
      dispatchable: targetStatus === 'healthy',
      error: targetStatus === 'healthy' ? null : `target-node-${targetStatus}`,
    };
  }

  const healthyNode = nodes.find((node) => statusAt(node.nodeId) === 'healthy');
  const target = healthyNode ?? nodes[0] ?? null;
  if (!target) {
    return {
      ...base,
      targetNodeId: null,
      targetStatus: null,
      routingKind: 'unaffinitized',
      decisionReason: 'no-nodes-configured',
      dispatchable: false,
      error: 'no-nodes',
    };
  }
  const targetStatus = statusAt(target.nodeId);
  return {
    ...base,
    targetNodeId: target.nodeId,
    targetStatus,
    routingKind: 'unaffinitized',
    decisionReason: 'no-affinity-owner',
    dispatchable: targetStatus === 'healthy',
    error: targetStatus === 'healthy' ? null : `target-node-${targetStatus}`,
  };
}
