function pad(value, width) {
  return String(value).padEnd(width, ' ');
}

function formatAdapter(adapter) {
  if (!adapter?.required) return 'Adapter 不需要';
  if (adapter.available && adapter.resident) return `Adapter 驻留复用 ${adapter.adapterId}@${adapter.revision ?? '?'}`;
  if (adapter.available && adapter.coldLoad) return `Adapter 冷加载 ${adapter.adapterId}@${adapter.revision ?? '?'}`;
  return `Adapter 不可用 ${adapter.adapterId}（${adapter.reason}）`;
}

function formatAttempt(attempt) {
  const lines = [];
  const routingTag = attempt.forced ? `${attempt.routingKind}+forced` : attempt.routingKind;
  lines.push(
    `  - ${pad(attempt.attemptId, 26)} req=${attempt.requestId} t=${String(attempt.at).padStart(3)} -> ${pad(attempt.targetNodeId ?? '—', 8)} ${routingTag} / ${attempt.outcome}`,
  );
  if (attempt.reusableState) {
    const kv = attempt.reusableState.kv;
    lines.push(
      `      KV 块 命中 ${kv.hitCount}/${kv.totalBlocks}，未命中 ${kv.missCount}；复用 ${kv.hitTokens} tokens，重算 ${kv.recomputeTokens} tokens；${formatAdapter(attempt.reusableState.adapter)}`,
    );
    lines.push(
      `      模型=${attempt.reusableState.nodeModelVersion ?? '?'} 缓存版本=${attempt.reusableState.nodeCacheVersion ?? '?'} 前缀谱系=${attempt.reusableState.prefixSignature}`,
    );
    for (const miss of kv.misses) {
      lines.push(`      未命中块 ${miss.resolvedBlockId ?? miss.blockId ?? miss.contentHash}: ${miss.reason}`);
    }
  }
  if (attempt.error) {
    lines.push(`      错误: ${attempt.error}`);
  }
  if (attempt.note) {
    lines.push(`      备注: ${attempt.note}`);
  }
  return lines.join('\n');
}

function formatTimeline(entry) {
  if (entry.type === 'lifecycle') {
    const detail = [entry.reason, entry.cacheState ? `cache=${entry.cacheState}` : null, entry.adapterState ? `adapter=${entry.adapterState}` : null]
      .filter(Boolean)
      .join(' ');
    return `  t=${String(entry.at).padStart(3)} [生命周期] ${entry.nodeId} ${entry.eventType}${detail ? ` — ${detail}` : ''}`;
  }
  if (entry.type === 'attempt') {
    const extra = entry.prefixSignature ? ` prefix=${entry.prefixSignature}` : '';
    const cache = entry.kvHits != null ? ` KV=${entry.kvHits}h/${entry.kvMisses}m 重算=${entry.recomputeTokens}` : '';
    return `  t=${String(entry.at).padStart(3)} [尝试] ${entry.attemptId} -> ${entry.targetNodeId ?? '—'} ${entry.routingKind} ${entry.outcome}${cache}${extra}${entry.error ? ` error=${entry.error}` : ''}`;
  }
  return `  t=${String(entry.at).padStart(3)} [客户端确认] ${entry.confirmationId} req=${entry.requestId} => ${entry.status}`;
}

export function renderText(report) {
  const lines = [];
  const s = report.summary;
  lines.push('============================================================');
  lines.push(' 推理请求亲和 / 回退验证报告');
  lines.push(' 模式: 确定性路由与缓存核算（不调用真实推理引擎，无网络/无模型加载）');
  lines.push(` 工具: ${report.meta.tool} | Node ${report.meta.nodeVersion}`);
  lines.push(` 场景: ${report.scenario.name}`);
  if (report.scenario.description) lines.push(` 说明: ${report.scenario.description}`);
  lines.push(` 结论: ${report.verdict.status}`);
  lines.push('============================================================');

  lines.push('');
  lines.push('【1. 时间线与恢复顺序】');
  for (const entry of report.timeline) lines.push(formatTimeline(entry));
  if (report.recoveryOrder.length > 0) {
    lines.push('  恢复顺序判定:');
    for (const order of report.recoveryOrder) {
      const fail = order.fail ? `fail@${order.fail.at}` : 'fail=?';
      const recover = order.recover ? `recover@${order.recover.at}(${order.recover.cacheState ?? 'state?'})` : 'recover=未恢复';
      const fallback = order.fallback ? `fallback ${order.fallback.targetNodeId}@${order.fallback.at}` : 'fallback=无';
      const retry = order.retryReturn
        ? `retry ${order.retryReturn.attemptId} -> ${order.retryReturn.targetNodeId}@${order.retryReturn.at}(${order.retryReturn.outcome})${order.returnedToOwner ? ' [回到旧节点]' : ''}`
        : 'retry=无';
      lines.push(
        `  - ${order.nodeId} req=${order.requestId ?? '-'}: ${fail} -> ${fallback} -> ${recover} -> ${retry} => ${order.order}`,
      );
    }
  }

  lines.push('');
  lines.push('【2. 每次请求的目标节点与可复用状态】');
  for (const attempt of report.attempts) lines.push(formatAttempt(attempt));

  lines.push('');
  lines.push(`【3. 错误回退】共 ${report.errorFallbacks.length} 次`);
  if (report.errorFallbacks.length === 0) lines.push('  无');
  for (const record of report.errorFallbacks) {
    lines.push(
      `  - ${record.requestId}/${record.attemptId} t=${record.at}: 亲和主节点 ${record.ownerNodeId}(${record.ownerStatusAtDispatch}) -> ${record.targetNodeId}；原因 ${record.reason}；复用 KV ${record.reusable.kvHitCount} 命中/${record.reusable.kvMissCount} 未命中，重算 ${record.reusable.recomputeTokens} tokens，Adapter 驻留=${record.reusable.adapterResident} 冷加载=${record.reusable.adapterColdLoad}`,
    );
  }
  lines.push(`  强制回退: ${report.forcedFallbacks.length} 次`);
  for (const record of report.forcedFallbacks) {
    lines.push(
      `  - ${record.requestId}/${record.attemptId} t=${record.at}: ${record.ownerNodeId ?? '?'} -> ${record.targetNodeId}（${record.reason}，主节点状态 ${record.ownerStatusAtDispatch}）`,
    );
  }

  lines.push('');
  lines.push(`【4. 重复前缀 / 谱系分叉】共 ${report.duplicatePrefixes.length} 组`);
  if (report.duplicatePrefixes.length === 0) lines.push('  无');
  for (const group of report.duplicatePrefixes) {
    lines.push(
      `  - ${group.requestId} 前缀 ${group.prefixContentHash} 节点 [${group.nodeIds.join(', ')}] 谱系=${group.signatureLineage} 累计重算=${group.totalRecomputeTokens} tokens${group.raceIds.length ? ` 关联竞争 ${group.raceIds.join(', ')}` : ''}`,
    );
    for (const item of group.attempts) {
      lines.push(
        `      ${item.attemptId} @${item.at} ${item.nodeId}: ${item.prefixSignature} KV ${item.kvHitCount}h/${item.kvMissCount}m 重算 ${item.recomputeTokens} Adapter驻留=${item.adapterResident}`,
      );
    }
  }

  lines.push('');
  lines.push(`【5. 重试竞争】共 ${report.races.length} 组`);
  if (report.races.length === 0) lines.push('  无重叠在途尝试');
  for (const race of report.races) {
    lines.push(
      `  - ${race.raceId} req=${race.requestId} ${race.kind}: ${race.attemptIds.join(' <-> ')} 节点 [${race.nodeIds.join(', ')}] 重叠窗口 tick ${race.overlapWindow[0]}..${race.overlapWindow[1]}（${race.overlapTicks} ticks）`,
    );
  }

  lines.push('');
  lines.push(`【6. 客户端确认】共 ${report.confirmations.length} 条`);
  for (const confirmation of report.confirmations) {
    lines.push(`  - ${confirmation.confirmationId} req=${confirmation.requestId} t=${confirmation.at} => ${confirmation.status}`);
    lines.push(`      期望前缀谱系: ${confirmation.expectedPrefixSignature}`);
    for (const observed of confirmation.observed) {
      lines.push(
        `      收到 ${observed.attemptId}@${observed.endedAt} ${observed.nodeId}: ${observed.prefixSignature} ${observed.matchesExpected ? '匹配' : '不一致'}`,
      );
    }
  }

  lines.push('');
  lines.push('【7. 发现项】');
  if (report.findings.length === 0) lines.push('  无');
  for (const finding of report.findings) {
    lines.push(`  [${finding.severity.toUpperCase()}][${finding.code}] ${finding.message}`);
  }

  lines.push('');
  lines.push('【8. 汇总】');
  lines.push(
    `  请求 ${s.requestCount} / 尝试 ${s.attemptCount}；亲和命中 ${s.routing.affinityHit}，亲和返回 ${s.routing.affinityReturn}，错误回退 ${s.routing.fallback}，强制回退 ${s.routing.forcedFallback}，失败尝试 ${s.routing.failedAttempts}`,
  );
  lines.push(
    `  KV 命中块 ${s.cache.kvHits} / 未命中块 ${s.cache.kvMisses} / 版本不匹配 ${s.cache.versionMismatches}；重算 ${s.cache.recomputeTokens} tokens；Adapter 冷加载 ${s.cache.adapterColdLoads} / 不可用 ${s.cache.adapterUnavailable}`,
  );
  lines.push(
    `  重复前缀组 ${s.duplicatePrefixCount}（谱系分叉 ${s.divergentLineageCount}）；重试竞争 ${s.raceCount}；客户端前缀不一致 ${s.confirmationMismatchCount}`,
  );

  lines.push('');
  lines.push('【9. 处置建议】');
  for (const recommendation of report.recommendations) {
    lines.push(`  ${recommendation.id} [${recommendation.trigger}] ${recommendation.title}`);
    lines.push(`      ${recommendation.detail}`);
  }

  lines.push('============================================================');
  return lines.join('\n');
}
