# 信源检索评估后台

## Sub-features

- 运行就绪面板：LLM key 配置状态、Phase A/B 进度、四态统计、预算、首期内容入口。
- 信源目录与详情：包状态、领域/国家/维度、四态/原因、诊断、反馈样本、复探/启停/覆盖/试抓。
- 信源包升级：冲突逐字段选择、待启用列表、已弃用列表。
- 反馈与抽查：生成今日抽查、评价有用/无用/失实、分层汇总。
- 统计权重（只读）与暂停开关、洞察报告、候选发现。

## How to get to it (user POV)

Open `/admin/source-eval` after launch (dev-admin accepted outside production). Sidebar entry “信源检索评估” under content.

## Driving it with verify-industryhot

`scripts/drive.mjs <run>` requests the SSR page and reads `/api/admin/source-eval/{status,sources,weights,insights}` through the web proxy, then toggles weights pause via CSRF `dev`. Evidence: `admin-source-eval.html`, `status.json`, `sources.json`, `weights.json`, `insights.json`, `drive.json`.

## Gotchas

- The launch seeds the baseline source packs, so the catalog has 190+ rows and `packStatus: active`.
- Model calls and background collection are disabled in verification environment; do not expect new external content.
- Admin write paths need `x-csrf-token: dev` because `DEV_AUTH_ROLE=admin`.
