# inference-request-affinity-fallback-validator

会话亲和（session affinity）推理路由的**确定性验证器**。它用 Node.js 24.16.0 模拟一条完整事故时间线：
节点故障 → 路由器把请求发给新节点（KV 块与 Adapter 状态不可用、缓存版本可能漂移）→ 旧节点晚恢复 →
基于 affinity key 的重试回到旧节点并复用旧谱系缓存 → 客户端收到前缀不一致的输出。

工具对每个请求/每次尝试计算**目标节点**与**可复用状态**，并结构化输出：
`errorFallbacks`（错误回退）、`forcedFallbacks`（强制回退）、`duplicatePrefixes`（重复前缀/谱系分叉）、
`recoveryOrder`（恢复顺序）、`races`（重试竞争）、`confirmations`（客户端确认）与 `findings`（发现项）。

> **边界声明：本项目不调用任何真实推理引擎。** 不加载模型权重、不执行 token 前向计算、不发起网络请求、
> 不依赖 GPU；所有“计算”都是路由判定、缓存维度匹配与 SHA-256 前缀谱系指纹核算，结果完全确定、可重复。

## 运行环境

- Node.js `v24.16.0`（当前环境已验证；`package.json` 声明 `engines.node >= 24.0.0`）
- 零第三方依赖，无需 `npm install`

## 快速开始

```bash
# 运行全部测试（node:test，覆盖节点故障 / 缓存缺失 / 重试竞争等）
node --test
# 或
npm test

# 运行内置事故场景，输出中文可读报告
npm run demo

# 输出完整 JSON 报告（供程序消费）
npm run report
# 等价于
node src/cli.js examples/incident.json

# 自定义场景文件；- 表示从 stdin 读取
node src/cli.js my-scenario.json --text
cat my-scenario.json | node src/cli.js -

# --strict：检测到前缀亲和事故时退出码为 1（可用于 CI 门禁）
node src/cli.js examples/incident.json --strict
```

CLI 帮助：`node src/cli.js --help`。

## 输入模型

输入是一个 JSON 场景文件，核心字段与题目要求一一对应：

| 输入要素 | 字段位置 | 说明 |
| --- | --- | --- |
| session | `sessions[].sessionId`、`requests[].sessionId` | 会话标识；会话绑定 `affinityKey` 与 `ownerNodeId` |
| affinity key | `sessions[].affinityKey`、`requests[].affinityKey` | 亲和键，路由表 `affinityKey → nodeId` |
| node | `nodes[].nodeId`、`attempts[].nodeId` | 节点及其模型/缓存版本、缓存块、驻留 Adapter、生命周期事件；尝试上的 `nodeId` 为显式目标（缺省则由路由器计算） |
| 缓存块 | `nodes[].blocks[]`、`requests[].prefix[]` | 块含 `blockId/contentHash/tokens/modelVersion/cacheVersion/adapterId`；请求前缀按块引用 |
| 模型版本 | `nodes[].modelVersion`、`requests[].modelVersion`、块的版本标签 | 版本维度参与缓存命中与前缀谱系指纹 |
| 故障 | `nodes[].events[]`（`type:"fail"`）或 `nodes[].failure` | 逻辑 tick 上的故障事件，含原因/类型 |
| 恢复 | `nodes[].events[]`（`type:"recover"`）或 `nodes[].recovery` | 晚恢复事件，标注 `cacheState/adapterState = retained | cold` |
| 重试 | `requests[].attempts[]`（`kind:"retry"`）或 `requests[].retries[]` | 每次尝试的 `at/endsAt/duration/strategy/forceFallback/nodeId` |
| 客户端确认 | `confirmations[]` | `requestId/at/expectedPrefixSignature?`；工具按确认时刻已送达的响应逐一对账 |

策略 `policy`：

- `fallbackMode`: `auto`（默认，owner 不可用才回退）或 `forced`（强制走备用节点，即使 owner 健康）。
- `retryWhenOwnerUnavailable`: `fallback`（默认，重试时 owner 仍故障则再回退）或 `fail`（严格亲和，直接判定尝试失败）。
- `versionMismatch`: `recompute-on-node`（默认，版本不符的块按未命中重算，谱系改用目标节点版本）或 `fail`（节点模型版本漂移即失败）。
- `detectRetryRace`: 默认 `true`，按尝试时间区间重叠检测重试竞争。
- `fallbackNodeIds` / `affinityOwners`：备用节点顺序与额外亲和映射。

完整可运行示例见 `examples/incident.json`（即题目描述的 sess-42 事故）。

## 判定规则

**路由目标（每次尝试）**

1. 显式 `attempt.nodeId` 优先，分类为 `affinity-hit` / `affinity-return`（重试且回到 owner）/ `fallback`（目标非 owner 且 owner 当时故障）/ `forced-fallback` / `cross-node`。
2. 未显式指定时按策略计算：强制回退 → 第一个健康备用节点；owner 健康 → 亲和 owner；owner 故障 → 按 `retryWhenOwnerUnavailable` 回退或失败；无亲和映射 → 任选健康节点。
3. 节点状态由时间线事件按 tick 顺序演进；同 tick 按 `生命周期 → 尝试 → 确认` 处理。

**可复用状态（KV + Adapter）**

- KV 块命中必须同时满足：`contentHash` 一致、`modelVersion` 一致、`cacheVersion` 一致、Adapter 绑定一致；否则分别记录
  `block-absent` / `content-hash-mismatch` / `model-version-mismatch` / `cache-version-mismatch` / `adapter-binding-mismatch`。
- 未命中块的 `tokens` 计入 `recomputeTokens`；命中块计入 `hitTokens`。
- Adapter 解析顺序：节点驻留 → `adapterRegistry` 制品冷加载 → 不可用（`adapter-not-deployed` 等）。
- 前缀谱系指纹 `prefixSignature = sha256({contentHash, modelVersion, cacheVersion, adapterKey})` 的短哈希；
  指纹不同即代表两次响应的前缀状态谱系分叉，客户端可据此发现前缀不一致。

**三类核心输出**

- `errorFallbacks`：owner 故障导致的错误回退，含 owner 状态、目标节点、复用命中/未命中与重算量。
- `duplicatePrefixes`：同一 `requestId` 的成功尝试落在 ≥2 个节点时生成；`lineageDiverged=true` 表示指纹分叉（真正的前缀不一致风险），
  否则表示同内容被重复计算。
- `recoveryOrder`：每次故障-恢复窗口与相关请求的交错顺序，取值
  `recovery-before-retry`（恢复先于重试，含 `returnedToOwner` 标记重试是否回到旧节点）、
  `retry-before-recovery`（恢复前就重试到旧节点）、`no-retry-return`、`no-related-request`。

**重试竞争**：同一请求的两次尝试区间 `[at, endsAt)` 严格重叠且目标节点不同 → `races[].kind = retry-competition`，
记录重叠 tick 数并关联到 `duplicatePrefixes[].raceIds`；首尾相接不算竞争。

**客户端确认**：取确认时刻 `endedAt <= at` 的所有成功响应，与请求声明维度推导的期望指纹（或显式 `expectedPrefixSignature`）比对；
全部匹配且指纹唯一才是 `consistent`，否则 `prefix-mismatch`。

**事故结论** `verdict.incidentDetected` 在以下任一情况为 `true`：客户端确认不一致、重复前缀谱系分叉、跨节点重试竞争。
晚恢复亲和返回本身作为 `late_recovery_affinity_return` 风险发现项输出。

## 测试覆盖

`test/affinity.test.js` 使用内置 `node:test` + `node:assert/strict`，共 19 个用例：

- **节点故障**：owner fail 后计算路由到 `node-b` 并记录 `error_fallback`；恢复前显式重试旧故障节点失败并归入 `retry-before-recovery`。
- **缓存缺失**：备用节点空块 → 两块全部 `block-absent`、重算 300 tokens；Adapter 制品缺失 → 尝试失败。
- **重试竞争**：`[2,6)` 与 `[4,7)` 重叠的跨节点尝试检出 `RACE-01`、重叠 2 ticks，并关联重复前缀；首尾相接不误报。
- **强制回退**：`policy=forced` 在 owner 健康时仍选备用节点；旧节点晚恢复后 `forceFallback` 重试仍钉在备用节点。
- **晚恢复顺序**：`fail@1 → fallback@2 → recover@4(retained) → 亲和重试@5 回到 node-a`，输出 `recovery-before-retry` 与
  `late_recovery_affinity_return`，版本代际漂移导致谱系分叉和客户端 `prefix-mismatch`；同版本同内容则谱系一致。
- **版本不匹配**：`cacheVersion`/`modelVersion` 不符的块按未命中处理并产出 `version_mismatch`；严格策略下模型漂移直接失败。
- **客户端确认**：一致场景 `consistent`；`examples/incident.json` 端到端复现事故并校验 JSON/文本/`--strict` 退出码。
- **输入校验**：空节点、缺 `contentHash`、未知 session/请求/节点均抛出 `ScenarioError`。

验证结果（Node v24.16.0）：

```text
ℹ tests 19
ℹ pass 19
ℹ fail 0
```

## 目录结构

```text
package.json              # ESM、scripts、bin
src/fingerprint.js        # sha256 短哈希与前缀谱系指纹
src/errors.js             # ScenarioError
src/cache.js              # 节点 KV 块索引、命中/版本校验、Adapter 解析
src/router.js             # 亲和表 + 健康状态 + 强制/重试策略的目标节点计算
src/simulator.js          # 场景归一化、时间线执行、竞争/重复前缀/恢复顺序分析、报告汇总
src/report.js             # 中文文本报告渲染
src/cli.js                # 命令行入口（文件/stdin、--text、--strict、--help）
examples/incident.json    # 题目事故的完整输入
test/affinity.test.js     # node:test 测试矩阵
README.md
```

## 与真实系统的对应关系

本工具不替代真实压测或故障注入，但把事故中可静态核算的关键因果链显式化：
亲和路由表是 `affinityKey → node` 的粘性映射；KV 前缀块与会话 Adapter 是**节点本地状态**，
故障回退不会自动迁移它们；重试若重新解析亲和键，可能在旧节点晚恢复后回到持有旧谱系缓存的节点；
版本维度（模型/缓存格式/Adapter 修订）是前缀谱系一致性的一部分。报告中的每条建议（缓存副本/预热、
版本栅栏、重试谱系绑定、请求合并去重、客户端指纹校验）都对应上述某一类已检出的发现项。
