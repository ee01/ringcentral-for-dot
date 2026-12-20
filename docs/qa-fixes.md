# 0.1.0 QA修订1 · 修复与回归记录

2026-10-28。源码制品修订号qa1，npm/runtime仍为0.1.0。本轮仅处理QA-001/002、QA-003负例及确认归属的QA-004空目录。**尚待独立复验**；父issue保持in_progress。没有执行真实外发、订阅创建或正式激活。

| 问题 | 修复 | 本轮证据 |
| --- | --- | --- |
| QA-001 / P2 发现重复测试 | vitest.config.ts显式include正式的tests/unit、protocol、integration；副本目录不在发现范围 | 保留独立QA的.qa/zip-extract（3个旧测试文件），发现列表仅4个正式文件、86项，不再把旧81项重复计算 |
| QA-002 / P2 PG重启连接竞态 | 测试专用TestPools从pool创建时跟踪每个client的end；pool.end之后继续等待实际连接断开，重启前断言openClientCount=0；所有测试pool统一管理，afterAll在单步失败后仍尝试其余清理 | 真实PG18.4重启定向通过；冷启动全量exit 0，无报告的Unhandled Error |
| QA-002 错误可见性 | pool/client/embedded错误收集到可断言的错误集；afterEach与afterAll使意外错误成为失败，保留有界PG诊断。没有57P01忽略白名单，也没有dangerouslyIgnoreUnhandledErrors/global异常吞噬 | 57P01及08006两类错误在关闭前/后注入仍被assertHealthy抛为AggregateError；不是只隐藏Vitest报错 |
| QA-003 / P3 激活门槛负例 | activate先检查--apply与evidence，再进行RC只读核验；真实CLI子进程配测试专用网络禁用preload | 无--apply、仅--apply、仅evidence flag三种均exit 1且返回明确门槛错误；绑定记录不变，无operator_phase0_confirmed审计；未执行通过门槛的activate |
| QA-004 / P3 工作区卫生 | 仅rmdir本实现创建且确认仍为空的src/observability | .quick-create-request.md在本实现前存在，是平台指针，明确保留；.qa、AGENTS托管区及其他用户/平台文件均保留 |

## 实际命令与结果

所有命令在前台收集完成后才进入下一步，未启动远程CI。

1. 类型与静态检查：`npm run typecheck && npm run lint`，exit 0。
2. 发现列表：`npm exec vitest -- list --json`，86项，全部来自4个正式测试文件；`.qa`副本保留且未发现。结构化摘要见qa-regression-results.json。
3. 定向回归：

```sh
env -u TEST_DATABASE_URL npm exec vitest -- run \
  tests/unit/pg-lifecycle.test.ts tests/integration/bridge.test.ts \
  -t 'pool errors|PostgreSQL process restart|activate preflight' \
  --reporter=default --reporter=json \
  --outputFile.json=.local/qa-fixes/targeted.json --no-cache
```

结果：exit 0，6项PASS，42项按名称过滤SKIPPED，0 FAIL；真实PG18.4。跳过项不算通过。

4. 冷启动：先完整`npm ci`（exit 0，211 packages，audit 0），清洁node_modules后再执行：

```sh
env -u TEST_DATABASE_URL npm run check
```

结果：exit 0；typecheck/lint/86项测试/build全部通过，4测试文件、86 PASS、0 SKIP、0 FAIL，无报告的Unhandled Error。测试启动新的隔离PG集群，包含实际进程stop/start与全部连接排空；不使用外部TEST_DATABASE_URL，也没有固定等待或sleep/retry碰运气。

## 范围与交接

TestPools仅服务测试，没有修改生产Database的关闭语义。生产逻辑的唯一改动是将无副作用的activate前置参数检查移到RC核验之前，防止缺少证据flag时仍做网络读取。既有绑定、路由、回复outbox及unknown恢复策略没有扩展。

本地通过不代表永远无flake；协调者仍需安排独立复验。容器build/run、远程CI、生产TLS/备份/回滚演练、真实当前十三↔RC闭环及正式启用继续NOT_RUN/NOT_VERIFIED；A01仍BLOCKED。详细A01–A16拆分见acceptance.md。

新的源码包使用文件名`ringcentral-dot-bridge-0.1.0-qa1.zip`及独立SHA256摘要区分旧包；旧0.1.0候选保留以便复核。包内source-files.sha256用于核对各交付文件。用户/平台上下文、.qa、node_modules、本地PG及真实.env不进入源码包。
