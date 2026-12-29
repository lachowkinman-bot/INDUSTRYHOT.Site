# 公开站首页与公开读取

## Sub-features

- 公开首页/列表/搜索读取公开读取层。
- 领域/国家筛选与展示开关在公开读取层统一生效。
- 卡片来源提示：单一来源、二手转述。

## How to get to it (user POV)

Open `/`; use search or `/all?category=hotel&country=日本` for filtered lists.

## Driving it with verify-industryhot

`scripts/drive.mjs <run>` fetches `/`, stores `home.html`, checks title and that no quality metrics appear publicly.

## Gotchas

- In verification the database is empty of articles unless seeded; the page still renders.
- Display switches are stored by the admin module; toggling hidden domains affects public exits on next read/cache expiry.
