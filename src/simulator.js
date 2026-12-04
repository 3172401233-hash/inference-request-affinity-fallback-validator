import process from 'node:process';
import { ScenarioError } from './errors.js';
import { indexNodeState, resolveReuse } from './cache.js';
import { routeAttempt } from './router.js';
import { prefixContentHash, expectedSignatureForRequest } from './fingerprint.js';

const DEFAULT_POLICY = {
  fallbackMode: 'auto',
  retrySticksToAffinity: true,
  retryWhenOwnerUnavailable: 'fallback',
  versionMismatch: 'recompute-on-node',
  detectRetryRace: true,
  fallbackNodeIds: [],
  affinityOwners: {},
};

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function toTick(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function normalizeScenario(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScenarioError('场景输入必须是 JSON 对象');
  }

  const rawNodes = asArray(input.nodes);
  if (rawNodes.length === 0) {
    throw new ScenarioError('场景至少需要配置一个 node');
  }

  const nodeIds = new Set();
  const nodes = rawNodes.map((rawNode, index) => {
    if (!rawNode || typeof rawNode !== 'object') {
      throw new ScenarioError(`nodes[${index}] 必须是对象`);
    }
    if (!rawNode.nodeId) {
      throw new ScenarioError(`nodes[${index}].nodeId 缺失`);
    }
    if (nodeIds.has(rawNode.nodeId)) {
      throw new ScenarioError(`节点 id 重复: ${rawNode.nodeId}`);
    }
    nodeIds.add(rawNode.nodeId);

    const shorthandEvents = [];
    if (rawNode.failure) {
      shorthandEvents.push({
        type: 'fail',
        at: rawNode.failure.at ?? 0,
        reason: rawNode.failure.reason ?? 'node-failure',
        failureKind: rawNode.failure.failureKind ?? null,
      });
    }
    if (rawNode.recovery) {
      shorthandEvents.push({
        type: 'recover',
        at: rawNode.recovery.at ?? 0,
        reason: rawNode.recovery.reason ?? 'node-recovery',
        cacheState: rawNode.recovery.cacheState ?? null,
        adapterState: rawNode.recovery.adapterState ?? null,
      });
    }

    const events = [...asArray(rawNode.events), ...shorthandEvents].map((event, eventIndex) => ({
      type: event.type,
      at: toTick(event.at),
      order: event.order ?? null,
      reason: event.reason ?? null,
      failureKind: event.failureKind ?? null,
      cacheState: event.cacheState ?? null,
      adapterState: event.adapterState ?? null,
      index: eventIndex,
    }));

    return {
      nodeId: rawNode.nodeId,
      role: rawNode.role ?? null,
      modelVersion: rawNode.modelVersion ?? null,
      cacheVersion: rawNode.cacheVersion ?? null,
      statusAtStart: rawNode.statusAtStart === 'failed' ? 'failed' : 'healthy',
      blocks: asArray(rawNode.blocks).map((block, blockIndex) => ({
        blockId: block.blockId ?? `${rawNode.nodeId}-blk-${blockIndex}`,
        contentHash: block.contentHash ?? block.blockId ?? null,
        tokens: toTick(block.tokens),
        modelVersion: block.modelVersion ?? null,
        cacheVersion: block.cacheVersion ?? null,
        adapterId: block.adapterId ?? null,
      })),
      adapters: asArray(rawNode.adapters).map((adapter) => ({
        adapterId: adapter.adapterId,
        sessionId: adapter.sessionId ?? null,
        revision: adapter.revision ?? null,
        modelVersion: adapter.modelVersion ?? null,
      })),
      events,
    };
  });

  const sessions = asArray(input.sessions).map((session, index) => {
    if (!session?.sessionId) {
      throw new ScenarioError(`sessions[${index}].sessionId 缺失`);
    }
    if (session.ownerNodeId && !nodeIds.has(session.ownerNodeId)) {
      throw new ScenarioError(`会话 ${session.sessionId} 的 ownerNodeId 不存在: ${session.ownerNodeId}`);
    }
    return {
      sessionId: session.sessionId,
      affinityKey: session.affinityKey ?? `aff:${session.sessionId}`,
      ownerNodeId: session.ownerNodeId ?? null,
      adapterId: session.adapterId ?? null,
      fallbackNodeIds: asArray(session.fallbackNodeIds),
    };
  });

  const adapterRegistry = new Map(
    asArray(input.adapterRegistry).map((adapter) => [
      adapter.adapterId,
      {
        adapterId: adapter.adapterId,
        revision: adapter.revision ?? null,
        modelVersion: adapter.modelVersion ?? null,
      },
    ]),
  );

  const policy = { ...DEFAULT_POLICY, ...(input.policy ?? {}) };
  policy.fallbackNodeIds = asArray(policy.fallbackNodeIds);
  policy.affinityOwners = policy.affinityOwners ?? {};

  const requestIds = new Set();
  const requests = asArray(input.requests).map((rawRequest, requestIndex) => {
    if (!rawRequest?.requestId) {
      throw new ScenarioError(`requests[${requestIndex}].requestId 缺失`);
    }
    if (requestIds.has(rawRequest.requestId)) {
      throw new ScenarioError(`请求 id 重复: ${rawRequest.requestId}`);
    }
    requestIds.add(rawRequest.requestId);
    if (rawRequest.sessionId && !sessions.some((session) => session.sessionId === rawRequest.sessionId)) {
      throw new ScenarioError(`请求 ${rawRequest.requestId} 引用了未知 session: ${rawRequest.sessionId}`);
    }

    const prefix = asArray(rawRequest.prefix).map((block, blockIndex) => {
      const blockId = block.blockId ?? null;
      const contentHash = block.contentHash ?? block.blockId ?? null;
      if (!contentHash) {
        throw new ScenarioError(`请求 ${rawRequest.requestId} 的 prefix[${blockIndex}] 缺少 contentHash/blockId`);
      }
      return { blockId, contentHash, tokens: toTick(block.tokens) };
    });

    const base = {
      requestId: rawRequest.requestId,
      sessionId: rawRequest.sessionId ?? rawRequest.requestId,
      affinityKey: rawRequest.affinityKey ?? `aff:${rawRequest.sessionId ?? rawRequest.requestId}`,
      ownerNodeId: rawRequest.ownerNodeId ?? null,
      modelVersion: rawRequest.modelVersion ?? null,
      cacheVersion: rawRequest.cacheVersion ?? null,
      adapterId: rawRequest.adapterId ?? sessions.find((s) => s.sessionId === rawRequest.sessionId)?.adapterId ?? null,
      adapterRevision: rawRequest.adapterRevision ?? null,
      prefix,
      fallbackNodeIds: asArray(rawRequest.fallbackNodeIds),
      expectedPrefixSignature: rawRequest.expectedPrefixSignature ?? null,
    };

    const attempts = [];
    const rawAttempts = Array.isArray(rawRequest.attempts) && rawRequest.attempts.length > 0
      ? rawRequest.attempts
      : [
          {
            attemptId: `${rawRequest.requestId}-a0`,
            at: rawRequest.at ?? 0,
            kind: 'initial',
            nodeId: rawRequest.nodeId ?? rawRequest.node ?? null,
            forceFallback: rawRequest.forceFallback ?? false,
          },
          ...asArray(rawRequest.retries).map((retry, retryIndex) => ({
            attemptId: retry.attemptId ?? `${rawRequest.requestId}-retry-${retryIndex + 1}`,
            at: retry.at ?? (rawRequest.at ?? 0) + retryIndex + 1,
            kind: 'retry',
            strategy: retry.strategy ?? 'affinity',
            nodeId: retry.nodeId ?? retry.node ?? null,
            forceFallback: retry.forceFallback ?? false,
            endsAt: retry.endsAt ?? null,
            duration: retry.duration ?? null,
            note: retry.note ?? null,
            fallbackNodeIds: retry.fallbackNodeIds ?? null,
            order: retry.order ?? null,
          })),
        ];

    rawAttempts.forEach((rawAttempt, attemptIndex) => {
      const nodeId = rawAttempt.nodeId ?? rawAttempt.targetNodeId ?? null;
      if (nodeId && !nodeIds.has(nodeId)) {
        throw new ScenarioError(
          `请求 ${rawRequest.requestId} 的尝试 ${rawAttempt.attemptId ?? attemptIndex} 引用未知节点: ${nodeId}`,
        );
      }
      const at = toTick(rawAttempt.at);
      const duration = rawAttempt.duration == null ? null : toTick(rawAttempt.duration);
      const endsAt = rawAttempt.endsAt == null ? (duration == null ? at : at + duration) : toTick(rawAttempt.endsAt);
      attempts.push({
        attemptId: rawAttempt.attemptId ?? `${rawRequest.requestId}-a${attemptIndex}`,
        at,
        endsAt,
        kind: rawAttempt.kind ?? (attemptIndex === 0 ? 'initial' : 'retry'),
        strategy: rawAttempt.strategy ?? (rawAttempt.kind === 'retry' ? 'affinity' : 'auto'),
        nodeId,
        forceFallback: rawAttempt.forceFallback === true,
        fallbackNodeIds: rawAttempt.fallbackNodeIds ?? null,
        order: rawAttempt.order ?? null,
        note: rawAttempt.note ?? null,
      });
    });

    return { ...base, at: toTick(rawRequest.at), attempts };
  });

  const confirmations = asArray(input.confirmations).map((confirmation, index) => {
    if (!confirmation?.requestId) {
      throw new ScenarioError(`confirmations[${index}].requestId 缺失`);
    }
    if (!requestIds.has(confirmation.requestId)) {
      throw new ScenarioError(`确认 ${confirmation.confirmationId ?? index} 引用未知请求: ${confirmation.requestId}`);
    }
    return {
      confirmationId: confirmation.confirmationId ?? `conf-${index + 1}`,
      requestId: confirmation.requestId,
      at: toTick(confirmation.at),
      expectedPrefixSignature: confirmation.expectedPrefixSignature ?? null,
      note: confirmation.note ?? null,
    };
  });

  return {
    name: input.name ?? '未命名亲和场景',
    description: input.description ?? '',
    policy,
    nodes,
    sessions,
    adapterRegistry,
    requests,
    confirmations,
  };
}

function buildRecoveryOrder(scenario, attemptsTrace, lifecycleLog) {
  const result = [];
  for (const node of scenario.nodes) {
    const nodeEvents = lifecycleLog.filter((event) => event.nodeId === node.nodeId);
    const fails = nodeEvents.filter((event) => event.eventType === 'fail');
    const recovers = nodeEvents.filter((event) => event.eventType === 'recover');

    if (fails.length === 0) {
      continue;
    }

    for (const fail of fails) {
      const recover = recovers.find((event) => event.at >= fail.at) ?? null;
      const windowEnd = recover ? recover.at : Number.POSITIVE_INFINITY;
      const relatedRequestIds = new Set();
      const awayAttempts = [];

      for (const trace of attemptsTrace) {
        if (trace.targetNodeId === node.nodeId) continue;
        if (trace.at >= fail.at && trace.at < windowEnd) {
          relatedRequestIds.add(trace.requestId);
          awayAttempts.push(trace);
        }
      }

      const earlyReturns = attemptsTrace.filter(
        (trace) =>
          trace.targetNodeId === node.nodeId &&
          trace.at >= fail.at &&
          (!recover || trace.at < recover.at),
      );
      for (const trace of earlyReturns) relatedRequestIds.add(trace.requestId);

      const returnAttempts = recover
        ? attemptsTrace.filter(
            (trace) => trace.targetNodeId === node.nodeId && trace.at >= recover.at,
          )
        : [];
      for (const trace of returnAttempts) {
        if (relatedRequestIds.has(trace.requestId)) relatedRequestIds.add(trace.requestId);
      }

      const outage = {
        nodeId: node.nodeId,
        fail: { at: fail.at, reason: fail.reason, failureKind: fail.failureKind },
        recover: recover
          ? {
              at: recover.at,
              reason: recover.reason,
              cacheState: recover.cacheState,
              adapterState: recover.adapterState,
            }
          : null,
      };

      if (relatedRequestIds.size === 0) {
        result.push({ ...outage, requestId: null, fallback: null, retryReturn: null, order: 'no-related-request' });
        continue;
      }

      for (const requestId of relatedRequestIds) {
        const fallback = awayAttempts.find((trace) => trace.requestId === requestId) ?? null;
        const earlyReturn = earlyReturns.find((trace) => trace.requestId === requestId) ?? null;

        const postRecoveryAttempts = recover
          ? attemptsTrace
              .filter((trace) => trace.requestId === requestId && trace.at >= recover.at)
              .sort((a, b) => a.at - b.at)
          : [];
        const postRecoveryRetry =
          postRecoveryAttempts.find((trace) => trace.kind === 'retry') ?? postRecoveryAttempts[0] ?? null;

        let order;
        let retryReturn;
        let returnedToOwner = false;
        if (earlyReturn) {
          order = 'retry-before-recovery';
          retryReturn = earlyReturn;
        } else if (postRecoveryRetry) {
          order = 'recovery-before-retry';
          retryReturn = postRecoveryRetry;
          returnedToOwner = postRecoveryRetry.targetNodeId === node.nodeId;
        } else {
          order = 'no-retry-return';
          retryReturn = null;
        }

        const summarize = (trace) =>
          trace
            ? {
                attemptId: trace.attemptId,
                at: trace.at,
                targetNodeId: trace.targetNodeId,
                outcome: trace.outcome,
              }
            : null;

        result.push({
          ...outage,
          requestId,
          fallback: summarize(fallback),
          retryReturn: summarize(retryReturn),
          returnedToOwner,
          order,
        });
      }
    }
  }
  return result;
}

function buildRecommendations({ errorFallbacks, duplicatePrefixes, races, recoveryOrder, confirmations }) {
  const recommendations = [];
  if (errorFallbacks.length > 0) {
    recommendations.push({
      id: 'R1',
      trigger: 'error_fallback',
      title: '为亲和组预热或复制前缀缓存与 Adapter 状态',
      detail:
        '故障回退到新节点时，KV 块与会话 Adapter 是节点本地状态；应提供前缀块副本、启动预热或缓存迁移，避免全量重算。',
    });
  }
  if (duplicatePrefixes.some((entry) => entry.lineageDiverged)) {
    recommendations.push({
      id: 'R2',
      trigger: 'prefix-lineage-diverged',
      title: '统一模型/缓存版本并增加前缀谱系栅栏',
      detail:
        '同一逻辑前缀在不同节点上解析出不同 modelVersion/cacheVersion/adapter 谱系，客户端会收到前缀不一致输出；亲和组内应统一版本，或在路由层拒绝跨版本复用。',
    });
  }
  if (recoveryOrder.some((entry) => entry.order === 'recovery-before-retry' && entry.fallback)) {
    recommendations.push({
      id: 'R3',
      trigger: 'late-recovery-affinity-return',
      title: '重试继承首次回退的目标与前缀谱系',
      detail:
        '旧节点晚恢复后，基于 affinity key 的重试会回到旧节点并复用旧缓存；重试应绑定首次决策的回退节点/前缀签名，或在客户端合并响应前校验 prefixSignature。',
    });
  }
  if (races.some((race) => race.kind === 'retry-competition')) {
    recommendations.push({
      id: 'R4',
      trigger: 'retry-race',
      title: '对重试做请求合并与幂等去重',
      detail:
        '重叠在途的重试会在两个节点重复计算同一前缀；应使用幂等键、单飞合并或对冲重试策略，确保同一 requestId 只有一条前缀谱系生效。',
    });
  }
  if (confirmations.some((confirmation) => confirmation.status === 'prefix-mismatch')) {
    recommendations.push({
      id: 'R5',
      trigger: 'client-prefix-mismatch',
      title: '客户端确认携带 prefixSignature 并拒绝不一致响应',
      detail:
        '客户端应比对各次响应的前缀指纹；发现分叉时丢弃后到/旧谱系响应并触发一致性修复，而不是采用最后一次输出。',
    });
  }
  if (recommendations.length === 0) {
    recommendations.push({
      id: 'R0',
      trigger: 'no-incident',
      title: '未发现亲和一致性问题',
      detail: '当前时间线中的路由目标、缓存复用与客户端确认保持一致；仍建议保留故障演练与版本栅栏。',
    });
  }
  return recommendations;
}

export function runScenario(input) {
  const scenario = normalizeScenario(input);

  const nodesById = new Map(scenario.nodes.map((node) => [node.nodeId, node]));
  const nodeOrder = scenario.nodes.map((node) => node.nodeId);
  const nodeStates = new Map(scenario.nodes.map((node) => [node.nodeId, indexNodeState(node)]));
  const sessionsById = new Map(scenario.sessions.map((session) => [session.sessionId, session]));

  const affinityByKey = new Map();
  for (const session of scenario.sessions) {
    if (session.ownerNodeId) affinityByKey.set(session.affinityKey, session.ownerNodeId);
  }
  for (const [key, owner] of Object.entries(scenario.policy.affinityOwners)) {
    affinityByKey.set(key, owner);
  }

  const statusMap = new Map(scenario.nodes.map((node) => [node.nodeId, node.statusAtStart]));
  const statusAt = (nodeId) => statusMap.get(nodeId) ?? 'healthy';

  const timeline = [];
  let timelineIndex = 0;
  for (const node of scenario.nodes) {
    for (const event of node.events) {
      timeline.push({
        index: timelineIndex++,
        rank: 0,
        at: event.at,
        order: event.order ?? 0,
        kind: 'lifecycle',
        nodeId: node.nodeId,
        event,
      });
    }
  }
  for (const request of scenario.requests) {
    for (const attempt of request.attempts) {
      timeline.push({
        index: timelineIndex++,
        rank: 10,
        at: attempt.at,
        order: attempt.order ?? 10,
        kind: 'attempt',
        request,
        attempt,
      });
    }
  }
  for (const confirmation of scenario.confirmations) {
    timeline.push({
      index: timelineIndex++,
      rank: 20,
      at: confirmation.at,
      order: confirmation.order ?? 20,
      kind: 'confirmation',
      confirmation,
    });
  }
  timeline.sort((a, b) => a.at - b.at || a.order - b.order || a.rank - b.rank || a.index - b.index);

  const lifecycleLog = [];
  const timelineEntries = [];
  const attemptsTrace = [];
  const confirmationResults = [];
  const errorFallbacks = [];
  const forcedFallbacks = [];
  const findings = [];
  let findingSequence = 0;
  const addFinding = (code, severity, message, refs = {}) => {
    findings.push({
      id: `F-${String(++findingSequence).padStart(3, '0')}`,
      code,
      severity,
      message,
      ...refs,
    });
  };

  for (const item of timeline) {
    if (item.kind === 'lifecycle') {
      const { nodeId, event } = item;
      if (event.type === 'fail') statusMap.set(nodeId, 'failed');
      if (event.type === 'recover') statusMap.set(nodeId, 'healthy');

      const entry = {
        seq: item.index,
        at: event.at,
        type: 'lifecycle',
        nodeId,
        eventType: event.type,
        reason: event.reason,
        failureKind: event.failureKind,
        cacheState: event.cacheState,
        adapterState: event.adapterState,
      };
      lifecycleLog.push(entry);
      timelineEntries.push(entry);
      continue;
    }

    if (item.kind === 'attempt') {
      const { request, attempt } = item;
      const session = sessionsById.get(request.sessionId) ?? null;
      const routing = routeAttempt({
        attempt,
        request,
        session,
        policy: scenario.policy,
        nodes: scenario.nodes,
        nodesById,
        statusAt,
      });

      const trace = {
        attemptId: attempt.attemptId,
        requestId: request.requestId,
        sessionId: request.sessionId,
        kind: attempt.kind,
        strategy: attempt.strategy,
        at: attempt.at,
        startedAt: attempt.at,
        endedAt: attempt.endsAt,
        durationTicks: attempt.endsAt - attempt.at,
        affinityKey: request.affinityKey,
        affinityOwnerNodeId: routing.ownerNodeId ?? affinityByKey.get(request.affinityKey) ?? null,
        affinityOwnerStatus: routing.ownerStatus,
        targetNodeId: routing.targetNodeId,
        targetStatus: routing.targetStatus,
        routingKind: routing.routingKind,
        decisionReason: routing.decisionReason,
        forced: routing.forced,
        dispatchable: routing.dispatchable,
        note: attempt.note,
        outcome: null,
        error: null,
        reusableState: null,
      };

      if (!routing.dispatchable || !routing.targetNodeId) {
        trace.outcome = 'failed';
        trace.error = routing.error;
        attemptsTrace.push(trace);
        if (trace.routingKind === 'fallback') {
          errorFallbacks.push({
            requestId: request.requestId,
            attemptId: attempt.attemptId,
            at: attempt.at,
            affinityKey: request.affinityKey,
            ownerNodeId: trace.affinityOwnerNodeId,
            ownerStatusAtDispatch: trace.affinityOwnerStatus,
            targetNodeId: trace.targetNodeId,
            reason: trace.decisionReason,
            outcome: 'failed',
            reusable: null,
          });
        }
        timelineEntries.push({
          seq: item.index,
          at: attempt.at,
          type: 'attempt',
          attemptId: attempt.attemptId,
          requestId: request.requestId,
          targetNodeId: routing.targetNodeId,
          routingKind: routing.routingKind,
          outcome: 'failed',
          error: routing.error,
        });
        addFinding(
          'request_attempt_failed',
          'error',
          `请求 ${request.requestId} 的尝试 ${attempt.attemptId} 无法调度: ${routing.error}`,
          { requestId: request.requestId, attemptId: attempt.attemptId, errorCode: routing.error, targetNodeId: routing.targetNodeId },
        );
        continue;
      }

      const reuse = resolveReuse(nodeStates.get(routing.targetNodeId), request, scenario.adapterRegistry);
      trace.reusableState = reuse;

      if (scenario.policy.versionMismatch === 'fail'
        && request.modelVersion
        && reuse.nodeModelVersion
        && reuse.nodeModelVersion !== request.modelVersion) {
        trace.outcome = 'failed';
        trace.error = 'model-version-incompatible';
        addFinding(
          'version_mismatch',
          'error',
          `目标节点 ${routing.targetNodeId} 模型版本 ${reuse.nodeModelVersion} 与请求要求 ${request.modelVersion} 不兼容（严格策略拒绝）`,
          { requestId: request.requestId, attemptId: attempt.attemptId, nodeId: routing.targetNodeId },
        );
      } else if (!reuse.adapter.available) {
        trace.outcome = 'failed';
        trace.error = `adapter-${reuse.adapter.reason}`;
        addFinding(
          'adapter_unavailable',
          'error',
          `目标节点 ${routing.targetNodeId} 无法提供 Adapter ${request.adapterId}: ${reuse.adapter.reason}`,
          { requestId: request.requestId, attemptId: attempt.attemptId, nodeId: routing.targetNodeId, adapterId: request.adapterId },
        );
      } else {
        trace.outcome = 'served';
      }

      if (trace.routingKind === 'fallback') {
        const record = {
          requestId: request.requestId,
          attemptId: attempt.attemptId,
          at: attempt.at,
          affinityKey: request.affinityKey,
          ownerNodeId: trace.affinityOwnerNodeId,
          ownerStatusAtDispatch: trace.affinityOwnerStatus,
          targetNodeId: trace.targetNodeId,
          reason: trace.decisionReason,
          outcome: trace.outcome,
          reusable: {
            kvHitCount: reuse.kv.hitCount,
            kvMissCount: reuse.kv.missCount,
            recomputeTokens: reuse.kv.recomputeTokens,
            adapterResident: reuse.adapter.resident,
            adapterColdLoad: reuse.adapter.coldLoad,
            prefixSignature: reuse.prefixSignature,
          },
        };
        errorFallbacks.push(record);
        addFinding(
          'error_fallback',
          'error',
          `亲和节点 ${trace.affinityOwnerNodeId ?? '?'} 状态 ${trace.affinityOwnerStatus ?? '?'}，尝试 ${attempt.attemptId} 错误回退到 ${trace.targetNodeId}`,
          { requestId: request.requestId, attemptId: attempt.attemptId, ownerNodeId: trace.affinityOwnerNodeId, targetNodeId: trace.targetNodeId },
        );
      }

      if (trace.routingKind === 'forced-fallback') {
        const record = {
          requestId: request.requestId,
          attemptId: attempt.attemptId,
          at: attempt.at,
          affinityKey: request.affinityKey,
          ownerNodeId: trace.affinityOwnerNodeId,
          ownerStatusAtDispatch: trace.affinityOwnerStatus,
          targetNodeId: trace.targetNodeId,
          reason: trace.decisionReason,
          outcome: trace.outcome,
        };
        forcedFallbacks.push(record);
        addFinding(
          'forced_fallback',
          'warn',
          `尝试 ${attempt.attemptId} 触发强制回退到 ${trace.targetNodeId}（原因: ${trace.decisionReason}）`,
          { requestId: request.requestId, attemptId: attempt.attemptId, targetNodeId: trace.targetNodeId },
        );
      }

      if (reuse.kv.missCount > 0) {
        const mismatchItems = reuse.kv.misses.filter((block) => block.reason.includes('version-mismatch'));
        addFinding(
          'cache_miss',
          reuse.kv.hitCount === 0 ? 'warn' : 'info',
          `尝试 ${attempt.attemptId} 在 ${trace.targetNodeId} 上 ${reuse.kv.missCount}/${reuse.kv.totalBlocks} 个前缀块不可复用，需重算 ${reuse.kv.recomputeTokens} tokens`,
          {
            requestId: request.requestId,
            attemptId: attempt.attemptId,
            nodeId: trace.targetNodeId,
            missReasons: reuse.kv.misses.map((block) => ({ blockId: block.resolvedBlockId ?? block.blockId, reason: block.reason })),
          },
        );
        if (mismatchItems.length > 0) {
          addFinding(
            'version_mismatch',
            'warn',
            `尝试 ${attempt.attemptId} 有 ${mismatchItems.length} 个缓存块模型/缓存版本不匹配，已按未命中处理`,
            {
              requestId: request.requestId,
              attemptId: attempt.attemptId,
              nodeId: trace.targetNodeId,
              mismatches: mismatchItems.map((block) => ({
                blockId: block.resolvedBlockId ?? block.blockId,
                reason: block.reason,
                blockModelVersion: block.blockModelVersion,
                blockCacheVersion: block.blockCacheVersion,
              })),
            },
          );
        }
      }

      if (reuse.adapter.required) {
        if (reuse.adapter.coldLoad) {
          addFinding(
            'adapter_cold_load',
            'info',
            `尝试 ${attempt.attemptId} 在 ${trace.targetNodeId} 冷加载 Adapter ${reuse.adapter.adapterId}@${reuse.adapter.revision}`,
            { requestId: request.requestId, attemptId: attempt.attemptId, nodeId: trace.targetNodeId, adapterId: reuse.adapter.adapterId },
          );
        } else if (!reuse.adapter.available && trace.outcome === 'served') {
          addFinding('adapter_unavailable', 'error', `Adapter ${request.adapterId} 状态不可用`, {
            requestId: request.requestId,
            attemptId: attempt.attemptId,
          });
        }
      }

      attemptsTrace.push(trace);
      timelineEntries.push({
        seq: item.index,
        at: attempt.at,
        type: 'attempt',
        attemptId: attempt.attemptId,
        requestId: request.requestId,
        targetNodeId: trace.targetNodeId,
        routingKind: trace.routingKind,
        outcome: trace.outcome,
        kvHits: reuse.kv.hitCount,
        kvMisses: reuse.kv.missCount,
        recomputeTokens: reuse.kv.recomputeTokens,
        prefixSignature: reuse.prefixSignature,
      });
      continue;
    }

    const confirmation = item.confirmation;
    const request = scenario.requests.find((candidate) => candidate.requestId === confirmation.requestId);
    const expectedSignature =
      confirmation.expectedPrefixSignature ?? request.expectedPrefixSignature ?? expectedSignatureForRequest(request);
    const delivered = attemptsTrace.filter(
      (trace) =>
        trace.requestId === confirmation.requestId &&
        trace.outcome === 'served' &&
        trace.endedAt <= confirmation.at,
    );
    const observed = delivered.map((trace) => ({
      attemptId: trace.attemptId,
      nodeId: trace.targetNodeId,
      at: trace.at,
      endedAt: trace.endedAt,
      prefixSignature: trace.reusableState.prefixSignature,
      matchesExpected: trace.reusableState.prefixSignature === expectedSignature,
    }));
    const observedSignatures = [...new Set(observed.map((entry) => entry.prefixSignature))];
    const consistent =
      observed.length > 0 && observed.every((entry) => entry.matchesExpected) && observedSignatures.length === 1;

    const result = {
      confirmationId: confirmation.confirmationId,
      requestId: confirmation.requestId,
      at: confirmation.at,
      note: confirmation.note,
      expectedPrefixSignature: expectedSignature,
      observed,
      observedSignatures,
      status: consistent ? 'consistent' : 'prefix-mismatch',
    };
    confirmationResults.push(result);
    timelineEntries.push({
      seq: item.index,
      at: confirmation.at,
      type: 'confirmation',
      confirmationId: confirmation.confirmationId,
      requestId: confirmation.requestId,
      status: result.status,
    });

    if (!consistent) {
      addFinding(
        'client_prefix_mismatch',
        'error',
        `客户端确认 ${confirmation.confirmationId} 检测到前缀不一致: 期望 ${expectedSignature}，实际谱系 ${observedSignatures.join(', ')}`,
        {
          requestId: confirmation.requestId,
          confirmationId: confirmation.confirmationId,
          expectedPrefixSignature: expectedSignature,
          observedSignatures,
        },
      );
    }
  }

  const races = [];
  if (scenario.policy.detectRetryRace) {
    for (const request of scenario.requests) {
      const traces = attemptsTrace.filter((trace) => trace.requestId === request.requestId);
      for (let i = 0; i < traces.length; i += 1) {
        for (let j = i + 1; j < traces.length; j += 1) {
          const first = traces[i];
          const second = traces[j];
          const overlapStart = Math.max(first.startedAt, second.startedAt);
          const overlapEnd = Math.min(first.endedAt, second.endedAt);
          if (overlapStart >= overlapEnd) continue;
          const distinctNodes = first.targetNodeId !== second.targetNodeId;
          const race = {
            raceId: `RACE-${String(races.length + 1).padStart(2, '0')}`,
            requestId: request.requestId,
            kind: distinctNodes ? 'retry-competition' : 'same-node-concurrent',
            attemptIds: [first.attemptId, second.attemptId],
            nodeIds: [first.targetNodeId, second.targetNodeId],
            overlapWindow: [overlapStart, overlapEnd],
            overlapTicks: overlapEnd - overlapStart,
          };
          races.push(race);
          addFinding(
            'retry_race',
            'error',
            `请求 ${request.requestId} 的尝试 ${race.attemptIds.join(' 与 ')} 在 tick ${overlapStart}..${overlapEnd} 重叠（${race.kind}）`,
            { requestId: request.requestId, raceId: race.raceId, attemptIds: race.attemptIds, nodeIds: race.nodeIds },
          );
        }
      }
    }
  }

  const duplicatePrefixes = [];
  for (const request of scenario.requests) {
    const served = attemptsTrace.filter(
      (trace) => trace.requestId === request.requestId && trace.outcome === 'served' && trace.reusableState,
    );
    const nodeIds = [...new Set(served.map((trace) => trace.targetNodeId))];
    if (nodeIds.length < 2) continue;

    const signatures = [...new Set(served.map((trace) => trace.reusableState.prefixSignature))];
    const lineageDiverged = signatures.length > 1;
    const entry = {
      requestId: request.requestId,
      prefixContentHash: served[0].reusableState.prefixContentHash ?? prefixContentHash(request.prefix),
      nodeIds,
      lineageDiverged,
      signatureLineage: lineageDiverged ? 'diverged' : 'consistent',
      attempts: served.map((trace) => ({
        attemptId: trace.attemptId,
        nodeId: trace.targetNodeId,
        at: trace.at,
        prefixSignature: trace.reusableState.prefixSignature,
        kvHitCount: trace.reusableState.kv.hitCount,
        kvMissCount: trace.reusableState.kv.missCount,
        recomputeTokens: trace.reusableState.kv.recomputeTokens,
        adapterResident: trace.reusableState.adapter.resident,
      })),
      totalRecomputeTokens: served.reduce((sum, trace) => sum + trace.reusableState.kv.recomputeTokens, 0),
      raceIds: races.filter((race) => race.requestId === request.requestId).map((race) => race.raceId),
    };
    duplicatePrefixes.push(entry);
    addFinding(
      'duplicate_prefix',
      lineageDiverged ? 'error' : 'warn',
      lineageDiverged
        ? `请求 ${request.requestId} 的同一前缀在节点 ${nodeIds.join(', ')} 形成分叉 KV/Adapter 谱系`
        : `请求 ${request.requestId} 的同一前缀在节点 ${nodeIds.join(', ')} 被重复解析/计算`,
      { requestId: request.requestId, nodeIds, lineageDiverged, signatures },
    );
  }

  const recoveryOrder = buildRecoveryOrder(scenario, attemptsTrace, lifecycleLog);
  for (const order of recoveryOrder) {
    if (
      order.order === 'recovery-before-retry' &&
      order.returnedToOwner &&
      order.fallback &&
      order.retryReturn?.outcome === 'served'
    ) {
      addFinding(
        'late_recovery_affinity_return',
        'warn',
        `节点 ${order.nodeId} 晚恢复后，请求 ${order.requestId} 的亲和重试回到旧节点 ${order.nodeId}，与回退节点 ${order.fallback.targetNodeId} 形成两套前缀状态`,
        { requestId: order.requestId, nodeId: order.nodeId, fallbackAttemptId: order.fallback.attemptId, retryAttemptId: order.retryReturn.attemptId },
      );
    }
    if (order.order === 'retry-before-recovery') {
      addFinding(
        'retry-before-recovery',
        'warn',
        `请求 ${order.requestId} 在节点 ${order.nodeId} 恢复前发起重试（tick ${order.retryReturn?.at} < ${order.recover.at}）`,
        { requestId: order.requestId, nodeId: order.nodeId },
      );
    }
  }

  const findingsByCode = {};
  for (const finding of findings) {
    findingsByCode[finding.code] = (findingsByCode[finding.code] ?? 0) + 1;
  }

  const incidentDetected =
    confirmationResults.some((confirmation) => confirmation.status === 'prefix-mismatch') ||
    duplicatePrefixes.some((entry) => entry.lineageDiverged) ||
    races.some((race) => race.kind === 'retry-competition');

  const summary = {
    scenarioName: scenario.name,
    nodeCount: scenario.nodes.length,
    sessionCount: scenario.sessions.length,
    requestCount: scenario.requests.length,
    attemptCount: attemptsTrace.length,
    confirmationCount: confirmationResults.length,
    routing: {
      affinityHit: attemptsTrace.filter((trace) => trace.routingKind === 'affinity-hit').length,
      affinityReturn: attemptsTrace.filter((trace) => trace.routingKind === 'affinity-return').length,
      fallback: errorFallbacks.length,
      forcedFallback: forcedFallbacks.length,
      crossNode: attemptsTrace.filter((trace) => trace.routingKind === 'cross-node').length,
      failedAttempts: attemptsTrace.filter((trace) => trace.outcome === 'failed').length,
    },
    cache: {
      kvHits: attemptsTrace.reduce((sum, trace) => sum + (trace.reusableState?.kv.hitCount ?? 0), 0),
      kvMisses: attemptsTrace.reduce((sum, trace) => sum + (trace.reusableState?.kv.missCount ?? 0), 0),
      versionMismatches: findingsByCode.version_mismatch ?? 0,
      recomputeTokens: attemptsTrace.reduce(
        (sum, trace) => sum + (trace.reusableState?.kv.recomputeTokens ?? 0),
        0,
      ),
      adapterColdLoads: findingsByCode.adapter_cold_load ?? 0,
      adapterUnavailable: findingsByCode.adapter_unavailable ?? 0,
    },
    errorFallbackCount: errorFallbacks.length,
    forcedFallbackCount: forcedFallbacks.length,
    duplicatePrefixCount: duplicatePrefixes.length,
    divergentLineageCount: duplicatePrefixes.filter((entry) => entry.lineageDiverged).length,
    raceCount: races.length,
    recoveryOrderCount: recoveryOrder.filter((entry) => entry.requestId !== null).length,
    confirmationMismatchCount: confirmationResults.filter((confirmation) => confirmation.status === 'prefix-mismatch').length,
    findingsByCode,
    incidentDetected,
  };

  return {
    meta: {
      tool: 'inference-request-affinity-fallback-validator',
      schemaVersion: 1,
      mode: 'deterministic-simulation',
      nodeVersion: process.version,
      noInferenceEngine: true,
      note: '本报告仅做路由与缓存状态的确定性核算，不加载模型、不发起推理、不访问网络。',
    },
    scenario: {
      name: scenario.name,
      description: scenario.description,
      policy: scenario.policy,
    },
    timeline: timelineEntries,
    attempts: attemptsTrace,
    errorFallbacks,
    forcedFallbacks,
    duplicatePrefixes,
    recoveryOrder,
    races,
    confirmations: confirmationResults,
    findings,
    recommendations: buildRecommendations({
      errorFallbacks,
      duplicatePrefixes,
      races,
      recoveryOrder,
      confirmations: confirmationResults,
    }),
    summary,
    verdict: {
      incidentDetected,
      status: incidentDetected ? 'prefix-affinity-incident-detected' : 'consistent',
    },
  };
}
