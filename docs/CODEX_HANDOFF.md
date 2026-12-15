# Codex 开发交接与分阶段验收指南

本指南用于将 [`docs/DESIGN.md`](./DESIGN.md) 分里程碑交由 Codex 开发，并在每个里程碑完成后交回评审端做严格代码与安全审查。

---

## 一、分阶段交接策略（切忌一次性全量开发）

1. **Milestone 0（可选，0.5 天）— Stage 0 零污染只读探针脚本**：编写本地交互式只读采样与自动脱敏脚本，沉淀真实的脱敏 Golden Fixtures（`tests/fixtures/legacy413/`）。
2. **Milestone 1（核心优先）— Stage 1 物理只读 MVP（`ztcli-read` + `skills/zentao-413/` + Layer 1/2 测试）**：**本阶段严禁实现 `protocol-write` 和 `ztcli-write`**，完成后立即交回做第一轮全量审查。
3. **Milestone 2（M1 验收通过并试跑 2 周后再开）— Stage 2 物理受限写（`ztcli-write` + DLP + 审计日志 + Layer 3 Docker 测试）**：完成后交回做安全红队专项审查。

---

## 二、可直接粘贴给 Codex 的阶段启动指令

### 2.1 Milestone 1（Stage 1 `ztcli-read` MVP）启动指令

```text
请先通读 docs/DESIGN.md，严格按照其中的权威契约实现 Milestone 1（Stage 1：ztcli-read 物理只读 MVP + skills/zentao-413/ + Layer 1/2 零污染测试 + scripts/verify-read-isolation.mjs）。

硬性要求：
1. 范围锁定：本轮只实现 Stage 1。packages/protocol-write 与 apps/ztcli-write 暂不实现（可保留空目录占位），严禁在 ztcli-read 及其依赖链中出现任何业务写代码（仅允许登录 POST /user-login.json，登出为 GET /user-logout.json）。
2. 契约 100% 对齐：严格遵守 docs/DESIGN.md 的 5 包 Monorepo 结构、10 个一级子命令白名单、全 snake_case JSON 信封、退出码 0~9、错误自愈字段、policy.json Fail-Closed Schema（含首次 TTY 登录初始化引导）、@napi-rs/keyring（tsdown.config.ts 设 external，严禁使用 keytar）、复杂合并表保留安全 HTML、Base64 内联图强制剥离、Spill-to-File（>16KB）、<untrusted_zentao_data> 防逃逸包裹、以及 .zt-cache .gitignore 硬校验。
3. 不可静默偏离：如遇客观限制必须偏离 docs/DESIGN.md，须先在 HANDOFF_M1.md 中逐项列明原因与影响。
4. 中文规范：代码注释（说明意图与安全/协议约束）、skills/zentao-413/SKILL.md（≤200 行）及 4 份 references/*.md、README 更新与 commit message 均用简体中文。
5. 安全红线：严禁访问真实禅道站点，严禁读取外部凭据文件，tests/fixtures/legacy413/ 必须使用完全脱敏的合成/占位数据（域名统一 https://zentao.example.invalid）。
6. 验收与交付：按模块做清晰的本地 git commit（不要 push）；全部执行并确保通过以下 5 项检查：
   - pnpm biome check .
   - pnpm -r exec tsc --noEmit
   - pnpm test
   - pnpm build
   - node scripts/verify-read-isolation.mjs
   完成后在仓库根目录生成 HANDOFF_M1.md（按 docs/CODEX_HANDOFF.md 第三节模板填写）。
```

### 2.2 Milestone 2（Stage 2 `ztcli-write` P1，待 M1 验收后再发）启动指令

```text
M1 已通过审查。请基于当前主分支，严格按照 docs/DESIGN.md 实现 Milestone 2（Stage 2：packages/protocol-write + apps/ztcli-write 4 类受限写 + policy.json 写门禁 + plan_digest/--if-match 防 TOCTOU + 出站 DLP + audit.jsonl 哈希链 + tests/docker/ 本地 127.0.0.1 禅道 12.5.3 测试 + 宿主审批配置文档）。

硬性要求：
1. 所有写命令默认预演返回退出码 9（ok: true, meta.mode: "preview"），必须 --apply --if-match <sha256:64hex> 才发起单次 POST 并强制回读；超时/断连严禁重试，严格返回退出码 8（WRITE_RESULT_UNKNOWN, retryable: false）。
2. 所有自由文本参数强制支持 --file 与 --stdin（UTF-8，防 Windows PowerShell 转义坑）。
3. 严禁触碰 apps/ztcli-read 使其混入写代码，verify-read-isolation.mjs 必须继续全绿。
4. 完成后执行全部 5 项验收门禁并生成 HANDOFF_M2.md，仅本地 commit，不要 push。
```

---

## 三、Codex 交付报告模板（`HANDOFF_M1.md` / `HANDOFF_M2.md`）

Codex 在每个里程碑结束时，必须在仓库根目录生成交接报告并包含以下 5 节：

1. **已完成模块与文件清单**（按 package / app / skill / test 列出关键文件与职责）
2. **与 `docs/DESIGN.md` 的一致性核对与偏离说明**（无偏离明确写「无」；有偏离逐条列出：条款、改动内容、原因、影响）
3. **强制验收门禁实测结果**（如实贴出 `biome check`、`tsc --noEmit`、`pnpm test`、`pnpm build`、`verify-read-isolation.mjs` 的执行结果与通过用例数）
4. **安全与脱敏自检清单**（确认零真实域名/凭据/业务词、零写代码混入 `ztcli-read`、非 TTY 无挂起、DLP/脱敏单测已覆盖）
5. **待审查关注点与遗留项**（标注最需要评审端重点核查的逻辑边界或待 Stage 0 实站确认的细节）
