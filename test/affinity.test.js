import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { runScenario } from '../src/simulator.js';
import { renderText } from '../src/report.js';
import { expectedSignatureForRequest } from '../src/fingerprint.js';

const PREFIX = [
  { blockId: 'b1', contentHash: 'ch-one', tokens: 100 },
  { blockId: 'b2', contentHash: 'ch-two', tokens: 200 },
];

function warmBlocks(cacheVersion = 'kv-1', modelVersion = 'm-1') {
  return [
    { blockId: 'b1', contentHash: 'ch-one', tokens: 100, modelVersion, cacheVersion },
    { blockId: 'b2', contentHash: 'ch-two', tokens: 200, modelVersion, cacheVersion },
  ];
}

function nodeA(overrides = {}) {
  return {
    nodeId: 'node-a',
    modelVersion: 'm-1',
    cacheVersion: 'kv-1',
    statusAtStart: 'healthy',
    blocks: warmBlocks(),
    adapters: [],
    events: [],
    ...overrides,
  };
}

function nodeB(overrides = {}) {
  return {
    nodeId: 'node-b',
    modelVersion: 'm-1',
    cacheVersion: 'kv-1',
    statusAtStart: 'healthy',
    blocks: [],
    adapters: [],
    events: [],
    ...overrides,
  };
}

function baseRequest(overrides = {}) {
  return {
    requestId: 'r1',
    sessionId: 's1',
    affinityKey: 'aff-s1',
    at: 1,
    modelVersion: 'm-1',
    cacheVersion: 'kv-1',
    prefix: PREFIX,
    attempts: [{ attemptId: 'r1-a0', at: 1, nodeId: 'node-a' }],
    ...overrides,
  };
}

function buildScenario(overrides = {}) {
  return {
    name: 'unit-scenario',
    policy: { fallbackNodeIds: ['node-b'], ...(overrides.policy ?? {}) },
    nodes: overrides.nodes ?? [nodeA(), nodeB()],
    sessions: overrides.sessions ?? [
      { sessionId: 's1', affinityKey: 'aff-s1', ownerNodeId: 'node-a', fallbackNodeIds: ['node-b'] },
    ],
    adapterRegistry: overrides.adapterRegistry ?? [],
    requests: overrides.requests ?? [baseRequest()],
    confirmations: overrides.confirmations ?? [],
  };
}

function codes(report) {
  return report.findings.map((finding) => finding.code);
}

describe('亲和路由与缓存复用', () => {
  test('初始请求命中亲和 owner，复用全部 KV 块', () => {
    const input = buildScenario();
    const report = runScenario(input);
    const attempt = report.attempts[0];

    assert.equal(attempt.targetNodeId, 'node-a');
    assert.equal(attempt.routingKind, 'affinity-hit');
    assert.equal(attempt.outcome, 'served');
    assert.equal(attempt.reusableState.kv.hitCount, 2);
    assert.equal(attempt.reusableState.kv.missCount, 0);
    assert.equal(attempt.reusableState.kv.recomputeTokens, 0);
    assert.equal(attempt.reusableState.adapter.required, false);
    assert.equal(attempt.reusableState.prefixSignature, expectedSignatureForRequest(input.requests[0]));
    assert.equal(report.errorFallbacks.length, 0);
    assert.equal(report.summary.routing.affinityHit, 1);
    assert.equal(report.verdict.incidentDetected, false);
  });

  test('会话 Adapter 驻留时直接复用', () => {
    const input = buildScenario({
      nodes: [
        nodeA({
          adapters: [{ adapterId: 'adp-s1', revision: 'r3', modelVersion: 'm-1', sessionId: 's1' }],
        }),
        nodeB(),
      ],
      requests: [
        baseRequest({ adapterId: 'adp-s1', adapterRevision: 'r3' }),
      ],
    });
    const report = runScenario(input);
    const adapter = report.attempts[0].reusableState.adapter;
    assert.equal(adapter.required, true);
    assert.equal(adapter.resident, true);
    assert.equal(adapter.available, true);
    assert.equal(adapter.revision, 'r3');
  });
});

describe('节点故障', () => {
  test('owner 故障后计算路由到备用节点并记录 error_fallback', () => {
    const input = buildScenario({
      nodes: [nodeA({ events: [{ type: 'fail', at: 1, reason: 'process-crash' }] }), nodeB()],
      requests: [
        baseRequest({
          at: 2,
          attempts: [{ attemptId: 'r1-fallback', at: 2, kind: 'initial' }],
        }),
      ],
    });

    const report = runScenario(input);
    const attempt = report.attempts[0];

    assert.equal(attempt.routingKind, 'fallback');
    assert.equal(attempt.targetNodeId, 'node-b');
    assert.equal(attempt.affinityOwnerNodeId, 'node-a');
    assert.equal(attempt.affinityOwnerStatus, 'failed');
    assert.equal(report.errorFallbacks.length, 1);
    assert.equal(report.errorFallbacks[0].ownerStatusAtDispatch, 'failed');
    assert.equal(report.errorFallbacks[0].targetNodeId, 'node-b');
    assert.ok(codes(report).includes('error_fallback'));
    assert.equal(report.summary.routing.fallback, 1);
  });

  test('显式把请求发给故障旧节点时尝试失败并可被恢复顺序捕获', () => {
    const input = buildScenario({
      nodes: [
        nodeA({ events: [{ type: 'fail', at: 1 }, { type: 'recover', at: 5 }] }),
        nodeB(),
      ],
      requests: [
        baseRequest({
          at: 2,
          attempts: [
            { attemptId: 'a1', at: 2, nodeId: 'node-b' },
            { attemptId: 'a2-retry-old', at: 3, kind: 'retry', strategy: 'affinity', nodeId: 'node-a' },
          ],
        }),
      ],
    });

    const report = runScenario(input);
    const retry = report.attempts[1];
    assert.equal(retry.outcome, 'failed');
    assert.equal(retry.error, 'target-node-failed');

    const order = report.recoveryOrder.find((entry) => entry.requestId === 'r1');
    assert.equal(order.order, 'retry-before-recovery');
    assert.equal(order.retryReturn.attemptId, 'a2-retry-old');
    assert.ok(codes(report).includes('retry-before-recovery'));
  });
});

describe('缓存缺失', () => {
  test('新节点无缓存块时全部未命中并核算重算 token', () => {
    const input = buildScenario({
      nodes: [nodeA({ events: [{ type: 'fail', at: 1 }] }), nodeB()],
      requests: [
        baseRequest({
          at: 2,
          attempts: [{ attemptId: 'r1-cold', at: 2, nodeId: 'node-b' }],
        }),
      ],
    });

    const report = runScenario(input);
    const reuse = report.attempts[0].reusableState;

    assert.equal(reuse.kv.hitCount, 0);
    assert.equal(reuse.kv.missCount, 2);
    assert.deepEqual(reuse.kv.misses.map((miss) => miss.reason), ['block-absent', 'block-absent']);
    assert.equal(reuse.kv.recomputeTokens, 300);
    assert.equal(report.summary.cache.kvMisses, 2);
    assert.ok(codes(report).includes('cache_miss'));
  });

  test('目标节点缺少 Adapter 制品时尝试失败', () => {
    const input = buildScenario({
      nodes: [nodeA(), nodeB()],
      requests: [baseRequest({ adapterId: 'adp-missing', adapterRevision: 'r1' })],
    });
    const report = runScenario(input);
    assert.equal(report.attempts[0].outcome, 'failed');
    assert.match(report.attempts[0].error, /adapter-not-deployed/);
    assert.ok(codes(report).includes('adapter_unavailable'));
  });
});

describe('缓存与模型版本不匹配', () => {
  test('cacheVersion 不一致的块按未命中处理并报告 version_mismatch', () => {
    const staleBlocks = warmBlocks('kv-old', 'm-1');
    const input = buildScenario({
      nodes: [nodeA(), nodeB({ cacheVersion: 'kv-1', blocks: staleBlocks })],
      requests: [
        baseRequest({ attempts: [{ attemptId: 'r1-stale-kv', at: 1, nodeId: 'node-b' }] }),
      ],
    });

    const report = runScenario(input);
    const missReasons = report.attempts[0].reusableState.kv.misses.map((miss) => miss.reason);
    assert.deepEqual(missReasons, ['cache-version-mismatch', 'cache-version-mismatch']);
    const mismatchFinding = report.findings.find((finding) => finding.code === 'version_mismatch');
    assert.ok(mismatchFinding);
    assert.equal(mismatchFinding.mismatches.length, 2);
  });

  test('modelVersion 不一致的块不可复用', () => {
    const oldModelBlocks = warmBlocks('kv-1', 'm-old');
    const input = buildScenario({
      nodes: [nodeA(), nodeB({ modelVersion: 'm-new', cacheVersion: 'kv-1', blocks: oldModelBlocks })],
      requests: [
        baseRequest({ modelVersion: 'm-1', attempts: [{ attemptId: 'r1-model-drift', at: 1, nodeId: 'node-b' }] }),
      ],
    });

    const report = runScenario(input);
    const missReasons = report.attempts[0].reusableState.kv.misses.map((miss) => miss.reason);
    assert.deepEqual(missReasons, ['model-version-mismatch', 'model-version-mismatch']);
  });

  test('严格版本策略下节点模型漂移直接判定失败', () => {
    const input = buildScenario({
      policy: { versionMismatch: 'fail' },
      nodes: [nodeA(), nodeB({ modelVersion: 'm-2' })],
      requests: [
        baseRequest({ modelVersion: 'm-1', attempts: [{ attemptId: 'r1-strict', at: 1, nodeId: 'node-b' }] }),
      ],
    });
    const report = runScenario(input);
    assert.equal(report.attempts[0].outcome, 'failed');
    assert.equal(report.attempts[0].error, 'model-version-incompatible');
    assert.ok(codes(report).includes('version_mismatch'));
  });
});

describe('强制回退', () => {
  test('policy=forced 时即使 owner 健康也计算到备用节点', () => {
    const input = buildScenario({
      policy: { fallbackMode: 'forced' },
      requests: [baseRequest({ attempts: [{ attemptId: 'r1-forced', at: 1 }] })],
    });

    const report = runScenario(input);
    const attempt = report.attempts[0];
    assert.equal(attempt.routingKind, 'forced-fallback');
    assert.equal(attempt.targetNodeId, 'node-b');
    assert.equal(attempt.affinityOwnerStatus, 'healthy');
    assert.equal(report.forcedFallbacks.length, 1);
    assert.equal(report.forcedFallbacks[0].reason, 'policy-forced-mode');
    assert.ok(codes(report).includes('forced_fallback'));
  });

  test('旧节点晚恢复后，带 forceFallback 的重试仍被强制送到备用节点', () => {
    const input = buildScenario({
      nodes: [
        nodeA({ events: [{ type: 'fail', at: 1 }, { type: 'recover', at: 4, cacheState: 'retained' }] }),
        nodeB(),
      ],
      requests: [
        baseRequest({
          at: 2,
          attempts: [
            { attemptId: 'a1', at: 2, nodeId: 'node-b' },
            { attemptId: 'a2-forced-retry', at: 5, kind: 'retry', strategy: 'affinity', forceFallback: true },
          ],
        }),
      ],
    });

    const report = runScenario(input);
    const retry = report.attempts[1];
    assert.equal(retry.routingKind, 'forced-fallback');
    assert.equal(retry.targetNodeId, 'node-b');
    assert.equal(report.recoveryOrder[0].order, 'recovery-before-retry');
    assert.equal(report.recoveryOrder[0].returnedToOwner, false);
    assert.equal(report.forcedFallbacks.length, 1);
  });
});

describe('旧节点晚恢复与恢复顺序', () => {
  test('回退 -> 晚恢复 -> 亲和重试回到旧节点：重复前缀且谱系分叉、客户端确认不一致', () => {
    const input = buildScenario({
      nodes: [
        nodeA({
          events: [
            { type: 'fail', at: 1, reason: 'router-partition', failureKind: 'transient' },
            { type: 'recover', at: 4, reason: 'health-ok', cacheState: 'retained', adapterState: 'retained' },
          ],
        }),
        nodeB({ cacheVersion: 'kv-2' }),
      ],
      requests: [
        baseRequest({
          at: 2,
          attempts: [
            { attemptId: 'a1-fallback', at: 2, nodeId: 'node-b', endsAt: 4 },
            { attemptId: 'a2-owner-return', at: 5, kind: 'retry', strategy: 'affinity', nodeId: 'node-a', endsAt: 7 },
          ],
        }),
      ],
      confirmations: [{ confirmationId: 'c1', requestId: 'r1', at: 8 }],
    });

    const report = runScenario(input);
    const order = report.recoveryOrder.find((entry) => entry.requestId === 'r1');

    assert.equal(order.nodeId, 'node-a');
    assert.equal(order.fail.at, 1);
    assert.equal(order.recover.at, 4);
    assert.equal(order.recover.cacheState, 'retained');
    assert.equal(order.order, 'recovery-before-retry');
    assert.equal(order.fallback.attemptId, 'a1-fallback');
    assert.equal(order.retryReturn.attemptId, 'a2-owner-return');
    assert.equal(order.returnedToOwner, true);
    assert.ok(codes(report).includes('late_recovery_affinity_return'));

    assert.equal(report.duplicatePrefixes.length, 1);
    assert.equal(report.duplicatePrefixes[0].lineageDiverged, true);
    assert.equal(report.confirmations[0].status, 'prefix-mismatch');
    assert.equal(report.confirmations[0].observed.length, 2);
    assert.equal(report.verdict.incidentDetected, true);
  });

  test('同版本同内容的跨节点重试仍记录重复前缀但谱系一致', () => {
    const input = buildScenario({
      nodes: [
        nodeA({ events: [{ type: 'fail', at: 1 }, { type: 'recover', at: 3 }] }),
        nodeB(),
      ],
      requests: [
        baseRequest({
          attempts: [
            { attemptId: 'a1', at: 2, nodeId: 'node-b', endsAt: 3 },
            { attemptId: 'a2', at: 4, kind: 'retry', nodeId: 'node-a', endsAt: 5 },
          ],
        }),
      ],
    });
    const report = runScenario(input);
    assert.equal(report.duplicatePrefixes.length, 1);
    assert.equal(report.duplicatePrefixes[0].lineageDiverged, false);
    assert.equal(report.races.length, 0);
    assert.equal(report.verdict.incidentDetected, false);
  });
});

describe('重试竞争', () => {
  test('重叠在途的跨节点重试被检出为竞争并关联重复前缀', () => {
    const input = buildScenario({
      nodes: [
        nodeA({ events: [{ type: 'fail', at: 1 }, { type: 'recover', at: 3, cacheState: 'retained' }] }),
        nodeB(),
      ],
      requests: [
        baseRequest({
          attempts: [
            { attemptId: 'a1-fallback-inflight', at: 2, nodeId: 'node-b', endsAt: 6 },
            { attemptId: 'a2-retry-racing', at: 4, kind: 'retry', strategy: 'affinity', nodeId: 'node-a', endsAt: 7 },
          ],
        }),
      ],
    });

    const report = runScenario(input);
    assert.equal(report.races.length, 1);
    assert.equal(report.races[0].raceId, 'RACE-01');
    assert.equal(report.races[0].kind, 'retry-competition');
    assert.deepEqual(report.races[0].nodeIds, ['node-b', 'node-a']);
    assert.deepEqual(report.races[0].overlapWindow, [4, 6]);
    assert.equal(report.races[0].overlapTicks, 2);
    assert.ok(codes(report).includes('retry_race'));

    assert.equal(report.duplicatePrefixes.length, 1);
    assert.deepEqual(report.duplicatePrefixes[0].raceIds, ['RACE-01']);
    assert.ok(report.duplicatePrefixes[0].totalRecomputeTokens >= 300);
    assert.equal(report.verdict.incidentDetected, true);
  });

  test('首尾相接的顺序尝试不算竞争', () => {
    const input = buildScenario({
      requests: [
        baseRequest({
          attempts: [
            { attemptId: 'a1', at: 1, nodeId: 'node-a', endsAt: 4 },
            { attemptId: 'a2', at: 4, kind: 'retry', nodeId: 'node-a', endsAt: 5 },
          ],
        }),
      ],
    });
    const report = runScenario(input);
    assert.equal(report.races.length, 0);
  });
});

describe('客户端确认', () => {
  test('所有响应谱系与期望一致时确认通过', () => {
    const input = buildScenario({
      confirmations: [{ confirmationId: 'c-ok', requestId: 'r1', at: 2 }],
    });
    const report = runScenario(input);
    assert.equal(report.confirmations[0].status, 'consistent');
    assert.equal(report.confirmations[0].observed[0].matchesExpected, true);
    assert.equal(report.verdict.incidentDetected, false);
  });
});

describe('端到端示例与 CLI', () => {
  test('examples/incident.json 完整复现事故并输出三类结论', async () => {
    const exampleUrl = new URL('../examples/incident.json', import.meta.url);
    const input = JSON.parse(await readFile(exampleUrl, 'utf8'));
    const report = runScenario(input);

    assert.equal(report.meta.noInferenceEngine, true);
    assert.equal(report.attempts.length, 2);
    const [fallbackAttempt, retryAttempt] = report.attempts;

    assert.equal(fallbackAttempt.targetNodeId, 'node-b');
    assert.equal(fallbackAttempt.routingKind, 'fallback');
    assert.equal(fallbackAttempt.reusableState.kv.missCount, 2);
    assert.equal(fallbackAttempt.reusableState.adapter.coldLoad, true);
    assert.equal(fallbackAttempt.reusableState.kv.recomputeTokens, 3072);

    assert.equal(retryAttempt.targetNodeId, 'node-a');
    assert.equal(retryAttempt.routingKind, 'affinity-return');
    assert.equal(retryAttempt.reusableState.kv.hitCount, 2);
    assert.equal(retryAttempt.reusableState.adapter.resident, true);

    assert.notEqual(
      fallbackAttempt.reusableState.prefixSignature,
      retryAttempt.reusableState.prefixSignature,
    );
    assert.equal(report.errorFallbacks.length, 1);
    assert.equal(report.errorFallbacks[0].targetNodeId, 'node-b');
    assert.equal(report.duplicatePrefixes.length, 1);
    assert.equal(report.duplicatePrefixes[0].lineageDiverged, true);
    assert.equal(report.recoveryOrder[0].order, 'recovery-before-retry');
    assert.equal(report.confirmations[0].status, 'prefix-mismatch');
    assert.equal(report.summary.confirmationMismatchCount, 1);
    assert.equal(report.verdict.incidentDetected, true);

    const text = renderText(report);
    for (const keyword of ['错误回退', '重复前缀', '恢复顺序', '客户端确认', '不调用真实推理引擎']) {
      assert.ok(text.includes(keyword), `文本报告缺少章节关键词: ${keyword}`);
    }
  });

  test('CLI 输出 JSON/文本且 --strict 在事故时退出码为 1', () => {
    const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const examplePath = fileURLToPath(new URL('../examples/incident.json', import.meta.url));

    const jsonOutput = execFileSync(process.execPath, [cliPath, examplePath], { encoding: 'utf8' });
    const parsed = JSON.parse(jsonOutput);
    assert.equal(parsed.verdict.incidentDetected, true);

    const textOutput = execFileSync(process.execPath, [cliPath, examplePath, '--text'], { encoding: 'utf8' });
    assert.ok(textOutput.includes('会话亲和前缀不一致事故'));
    assert.ok(textOutput.includes('sig-'));

    assert.throws(
      () => execFileSync(process.execPath, [cliPath, examplePath, '--strict'], { encoding: 'utf8' }),
      (error) => error.status === 1,
    );
  });
});

describe('输入校验', () => {
  test('非法场景抛出带说明的 ScenarioError', () => {
    assert.throws(() => runScenario(null), /JSON 对象/);
    assert.throws(() => runScenario({ nodes: [] }), /至少需要/);
    assert.throws(
      () => runScenario(buildScenario({ requests: [baseRequest({ prefix: [{ tokens: 10 }] })] })),
      /contentHash/,
    );
    assert.throws(
      () => runScenario(buildScenario({ confirmations: [{ confirmationId: 'c', requestId: 'ghost', at: 1 }] })),
      /未知请求/,
    );
    assert.throws(
      () => runScenario(buildScenario({ requests: [baseRequest({ attempts: [{ attemptId: 'x', at: 1, nodeId: 'ghost' }] })] })),
      /未知节点/,
    );
  });
});
