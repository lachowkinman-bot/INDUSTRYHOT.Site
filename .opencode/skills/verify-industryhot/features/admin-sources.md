# 后台信源管理

## Sub-features

- 信源列表、试抓预览、新建、编辑、启停。
- 管理员编辑通过通用钩子记录为 source-eval 本地覆盖层。

## How to get to it (user POV)

Open `/admin/sources`; choose a source to edit fields; save with reason.

## Driving it with verify-industryhot

Use the run base URL; GET `/admin/sources` returns the admin page. For write flows verify `/api/admin/sources/:id` and then `/api/admin/source-eval/packs` shows the override.

## Gotchas

- Updating a source requires the optimistic `version` value from the detail response and a CSRF token.
- Baseline sources in a pack show overrides after edit; syncing the same pack version never overwrites them.
