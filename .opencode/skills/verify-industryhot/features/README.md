# Feature map — IndustryHot

Harness: local HTTP + rendered SSR pages from `scripts/launch.mjs`.

| Feature | File | What proves it |
| --- | --- | --- |
| 信源检索评估后台 | `admin-source-eval.md` | `/admin/source-eval` renders with readiness, source catalog, feedback, weights, packs and candidates |
| 公开站首页与公开读取 | `public-home.md` | `/` renders nine-domain feed and exposes no quality data |
| 后台信源管理 | `admin-sources.md` | `/admin/sources` still works with baseline seed and local overlay |

Every journey must use a fresh run from `scripts/launch.mjs`; evidence stays under `evidence/<run>/` after `scripts/stop.mjs`.
