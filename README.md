<p align="center">
  <b>一个自己找热点、自己写日报的行业热点站框架。</b><br>
  把信源换成你的，把精选标准换成你的 KnowHow，它就是你的行业热点站。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-176b75?style=flat-square" alt="Apache License 2.0"></a>
  <img src="https://img.shields.io/badge/Node.js-24-176b75?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 24">
  <img src="https://img.shields.io/badge/PostgreSQL-17-176b75?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/Docker-Compose-176b75?style=flat-square&logo=docker&logoColor=white" alt="Docker Compose">
</p>

<p align="center">
  <b>简体中文</b> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="#跑起来">跑起来</a> ·
  <a href="docs/customize.md">改成你的行业</a> ·
  <a href="#它是怎么工作的">它是怎么工作的</a> ·
  <a href="#文档">文档</a>
</p>

<br>

## 这是什么

这是「九域热点」（INDUSTRYHOT.Site）的开源仓库：一个**行业热点网站框架**。它每天从一批信源里收资料，用大模型先筛一遍、再独立打两次分，挑出真正值得看的，写成中文标题和摘要；把不同来源说的同一件事聚成一个事件，按有多少人在说排出热点；每天早上出一份日报。

本仓库默认配置是一个「九大领域」的示例站：**AI/科技、酒店、餐饮、电商、人力资源、市场营销、企业财税、法律合规、咨询**。想做成别的行业，把信源和精选标准换成你的就行，代码基本不用动（见 [把它改成你的行业](#把它改成你的行业)）。

网站、后台、精选流程、聚簇和热度算法、**所有提示词的原文和入选门槛**，都在这个仓库里。下载源码后，用 Docker 一条命令就能在本地跑起来（见 [跑起来](#跑起来)）。

## 说在前面

- **这是可以独立部署的开源项目。** 代码以 [Apache License 2.0](LICENSE) 发布；个人、研究与开源评估使用按许可证执行。**任何商业用途（包括企业内部生产部署、托管/SaaS、收费产品或服务集成）须事先取得本仓库作者（GitHub [@lachowkinman-bot](https://github.com/lachowkinman-bot)）的书面授权。** 再分发时必须保留 `LICENSE` 与 [NOTICE](NOTICE)，并在显著位置注明上游 [AIHOT](https://github.com/KKKKhazix/AIHOT) 与本仓库 [INDUSTRYHOT.Site](https://github.com/lachowkinman-bot/INDUSTRYHOT.Site) 两个仓库及作者署名。
- **本仓库基于开源框架 AIHOT 构建。** 它和 AIHOT 线上跑的是同一份引擎代码，AIHOT 的更新会尽量同步过来，但没法保证每一次都同步。
- **默认配置带 190 个公开的九大领域示范信源**（75 个国家/地区的 167 个官方信源与 23 个媒体/官方示范源），够你跑起来看效果；真正的信源和精选标准，要换成你自己行业的（见 [把它改成你的行业](#把它改成你的行业)）。
- **请不要用 AIHOT 的名字和 Logo。** 换上你自己的名字，它就是你的站。

## 它是怎么工作的

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-dark.png">
  <img src="docs/assets/how-light.png" alt="六步：采集、预筛、两次评分、写作、聚簇、热点与成刊" width="100%">
</picture>

一条资料从信源进来，先判重，再预筛；可能重要的独立打两次分，写好中文标题和摘要，和别的报道聚成事件，算进热度。X 帖子没有正文或只有链接时，保留原帖的链接和图片，不调用写作或翻译模型。分数过了门槛、又不是精选里已有新闻的重复，才进精选；日报按规则编出当天要闻，周报、月报再从日报里汇编。每一步的提示词都在 [`industry/prompts/`](industry/prompts/)，改标准不用改代码。详见 [精选与校准](docs/selection.md)。

### 聚簇与热点

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cluster-dark.png">
  <img src="docs/assets/cluster-light.png" alt="五个来源的报道聚成一个事件，事件进入当前热点榜" width="100%">
</picture>

同一件事，官网发一篇、媒体转十篇、X 上吵一天，读者只需要看到一次。框架把它们聚成一个**事件**：先用标题摘要的向量（没配向量服务时比文字重合度）在最近两周里找候选，再让模型判断是同一件事、后续进展，还是两件事；拿不准的合并，写入前再让模型复核一遍（复核可以单独换一家模型，设 `GROUP_REVIEW_MODEL`）。

**热度**按事件算，不按文章算：48 小时内，每个独立来源只算一次，24 小时减半。重复抓取不会多算，一家媒体发十篇也只算一次，所以排在前面的，是真正有很多人在说的事。

### 速度

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/perf-dark.png">
  <img src="docs/assets/perf-light.png" alt="线上实测：页面中位数 10 毫秒，95% 在 50 毫秒内；接口中位数 6 毫秒，95% 在 12 毫秒内；文章页 95% 在 14 毫秒内" width="100%">
</picture>

## 你会得到什么

| | |
|---|---|
| **六种信源** | RSS、网页列表、JSON 接口、X 账号、微信公众号，以及你自己脚本推送进来的内容。信源分三级（官方一手、官方账号与准官方、媒体与个人），各级入选门槛不同；抓取频率按产出自动调整 |
| **精选** | 预筛，同一份评分标准独立打两次分，再按信源分级的门槛决定入选；同一条新闻只占一条，换个说法的重复不进。提示词和门槛全部公开，全部可以改；用你自己标注的样本在 SelectBench 里校准 |
| **写作** | 中文标题、答案先行的摘要、推荐理由，外文全文翻译；分类、标签和新闻事实单独抽取；防止模型把原文没提到的公司写进标题 |
| **聚簇** | 不同来源报道的同一件事聚成一个事件，后续进展挂在同一个事件下，事件页有综述；进展和报道时间线可一起切换“最新在前”或“最早在前”；人工改过的归属不会被覆盖 |
| **热点** | 按事件算热度：独立来源越多越靠前，X 上的讨论也算进来；和 6 小时前比，涨得快的标上升，新出现的标“新” |
| **日报、周报、月报** | 每天出日报（默认 08:00），按规则编出当天要闻：一件事一条，报过的事只在有新进展时跟进，不调模型。每周一出周报、每月 1 日出月报（默认 10:00、10:30），从日报里汇编，模型只写总述和栏目导读。几点出刊在 `site/site.ts` 的 `EDITION_TIMES` 里改 |
| **主题与搜索** | 公司、方向、内容形态三类主题页；标题摘要搜索和全文相关搜索 |
| **阅读设置** | 深浅色外观、网站默认字体或浏览器默认字体；收藏和阅读设置只保存在本机，可以导出、导入备份 |
| **给 Agent 用** | RSS（精选、全部、全文、日报、周报、月报）、公开 API、MCP、Agent Markdown、`llms.txt`，同一份内容给人看也给 Agent 用 |
| **后台** | 信源管理与试抓、内容诊断与人工评分更正、精选评测、每一步单独换模型、付费服务的预算熔断、运行记录与告警 |

## 看一眼

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/shots-dark.png">
  <img src="docs/assets/shots-light.png" alt="首页的每日精选，关于页的信源河" width="100%">
</picture>

<p align="center"><sub>截图来自用示范信源跑起来的本地站。</sub></p>

## 跑起来

下面的命令适合直接试用本仓库（已经下载了源码的，跳过 `git clone`，直接进仓库目录执行后面的命令）。

需要 [Docker](https://docs.docker.com/get-started/get-docker/)、[Node.js 24](https://nodejs.org/en/download)（运行 `init-env` 生成配置要用），和一个 OpenAI 兼容的模型 API Key（DeepSeek、千问、智谱都可以）。

`init-env` 默认按 DeepSeek 配置。用千问、智谱等别家，照 `.env.example` 里的例子改 `.env` 的 `LLM_BASE_URL`、`LLM_MODEL` 和 `LLM_EXTRA_JSON`；用推理模型（先想再答）时，还要设 `LLM_REASONING_TOKENS` 给推理留出输出额度。

```bash
git clone https://github.com/lachowkinman-bot/INDUSTRYHOT.Site.git myhot
cd myhot
node scripts/init-env.ts --llm-key <你的模型 API Key>
docker compose up -d --build
```

也可以不让模型 Key 落盘：运行 `node scripts/init-env.ts`（不加 `--llm-key`）生成其余随机配置，随后在 shell 中设置 `LLM_API_KEY` 环境变量再执行 `docker compose up -d --build`。Compose 只通过环境把 `LLM_API_KEY` 传入后端容器，不会把它写进 `.env`；`LLM_BASE_URL`、`LLM_MODEL` 等仍按 `.env` 配置。使用外部环境变量时不要把 Key 提交到 Git 或粘贴到日志/Issue。

打开 <http://localhost:3000>。后台在 `/admin`，管理员密码在 `.env` 的 `ADMIN_PASSWORD` 里。一两分钟后开始有内容，第一次导入的资料大约半小时处理完。

机器上没有 Node、服务器在中国大陆、要配域名和 HTTPS，或者不用 Docker、直接在 Linux、macOS 上跑（Windows 用 WSL2），见 [部署](docs/deploy.md)。

站点跑起来后，打开 `/agent` 可以复制 MCP、RSS 或 API 的接入方式；只能读网页的 Agent 从 `/api/v1/agent` 开始；接口说明在 `/openapi-v1.json`。

## 复现与修复 SOP

按下面的步骤可以从干净环境复现一个可运行站点，并验证改动是否修好了问题。

### 1. 环境与版本

- 需要 Node.js 24.11+、Git、Docker Desktop（Windows/macOS）或 Docker Engine + Compose v2（Linux）；确认 `3000` 端口空闲。
- 不需要本机安装 PostgreSQL，Compose 自带 `postgres:17-alpine`。
- 建议固定到发布标签：`git clone https://github.com/lachowkinman-bot/INDUSTRYHOT.Site.git myhot && cd myhot && git checkout v1.0.1`。发布包：<https://github.com/lachowkinman-bot/INDUSTRYHOT.Site/releases>。

### 2. 配置（密钥不落盘）

```bash
node scripts/init-env.ts          # 生成随机 ADMIN_PASSWORD / POSTGRES_PASSWORD / 会话密钥
```

在 shell 中从环境读取模型 Key（PowerShell 示例；不要把 Key 写入 Git、Issue 或日志）：

```powershell
$env:LLM_API_KEY = $env:DEEPSEEK_API_KEY
docker compose up -d --build
```

Bash 使用 `export LLM_API_KEY="$DEEPSEEK_API_KEY"`。也可以在 `.env` 中设置 `LLM_API_KEY`（`scripts/init-env.ts --llm-key ...`），但环境变量方式不会落盘。

### 3. 启动与验收

```bash
docker compose ps                       # db healthy；api/web/worker running；setup Exited (0)
docker compose logs --tail=100 setup
npm ci                                  # 首次在宿主机运行验收脚本前安装 Node 依赖
node scripts/smoke.ts --base http://localhost:3000
node scripts/mcp-check.ts http://localhost:3000/api/mcp
```

打开 <http://localhost:3000>，后台 `/admin` 的密码是 `.env` 里的 `ADMIN_PASSWORD`。后台“信源检索评估”页应能读取状态、信源包和权重；公开页不应暴露质量/权重指标。

`/all` 验收：桌面端顶部的 11 个分类标签（全部、一手与九个分类）应全部可见、不被遮挡；「国家/地区」是下拉框而不是文本框，默认包含「全部国家/地区」与示范信源覆盖的 75 个国家/地区；移动端顶部同样显示该下拉框。`GET /api/site/pool` 的返回里应包含 `countryOptions`。

### 4. 复现采集与模型流水线（控制成本）

全新安装的 `setup` 会启用全部 190 个示范信源；全量首轮抓取和分析较慢、也会产生模型费用，验证时可先在后台只保留需要的信源。**公开列表只显示启用且分析通过的信源**，所以只启用少量信源时，页面只会出现这些来源的内容。

1. 在 `/admin/sources` 仅启用 1 个正常信源，在来源详情点击“立即抓取”（或让 worker 按计划抓取）。
2. `docker compose logs -f worker` 观察 `sources.fetch → content.extract-body → content.analyze → events.group`。
3. 需要真实模型时设置 `MODEL_CALLS_ENABLED=true` 并确保环境中有 `LLM_API_KEY`；完成后可在后台模型/预算页观察回执，或 `docker compose exec db psql -U aihot -d aihot -c "SELECT service,status,count(*) FROM receipt_attempts GROUP BY 1,2;"`。
4. 后台“内容/精选/日报”与 `/api/v1/items`、`/feed.xml` 出现结果即表示流水线通过。
5. 查看最新内容：`/` 与 `/all` 按时间线倒序显示，新抓取且分析通过的内容排在最前。如果页面只有旧条目，确认 `/admin/sources` 里已启用要关注的来源、`docker compose logs worker` 没有积压/报错，并检查 `/api/site/pool` 的 `freshness` 与 `items[].timelineAt`；只有 OpenAI News 启用时，它自己的最新文章也可能停在较早日期，需要启用其他示范源。

### 5. 修改代码后的验证与修复流程

```bash
npm ci
npm run typecheck
npm run build -w @aihot/web
node --test apps/web/tests/*.test.ts
# 数据库测试需要 PostgreSQL（数据库名必须以 _test 或 _ci 结尾）
docker run -d --name aihot-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17-alpine
# PowerShell: $env:DATABASE_URL='postgres://postgres:test@127.0.0.1:55432/aihot_test'
DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/aihot_test npm test
node scripts/smoke.ts --base http://localhost:3000
```

- 修 bug 时先用失败测试或真实 HTTP/命令把问题固定下来（保存脱敏日志/错误类型），再改代码并跑上述检查；提交前确认 `.github/workflows/check.yml` 的线上 CI 通过。
- 数据库变更先改测试/迁移：新迁移放在 `database/migrations/`（模块表放模块自己的 `migrations/`），使用新的文件名，线上发布迁移保持单条在线安全语句，再用 `node scripts/check-migrations.ts --base main` 检查；不要修改已发布迁移。
- 采集/正文解析/精选/归组相关改动，除单测外要用公开真实订阅或本地假服务对比前后结果，并把样本/数量变化写进 PR。
- 不要提交 `.env`、`models.env`、密钥、Cookie、用户数据或 `.data/`；日志和 Issue 中的 Key/Token 一律脱敏。

### 6. 常见故障定位

| 现象 | 检查与处理 |
|---|---|
| `docker compose up` 失败 | 先确认 Docker daemon 正在运行；`docker compose config` 检查 `.env`；查看 `docker compose logs setup db` |
| Worker 日志出现 LLM 401/未配置 Key | 确认 shell 或 `.env` 有 `LLM_API_KEY`（不要打印值）；`docker compose up -d --force-recreate api worker` 重启消费进程；`/api/admin/source-eval/status` 的 `llmKeyConfigured` 应为 `true` |
| 抓取失败/403/超时 | 检查网络与 `EGRESS_PROXY_URL`；先用来源详情“试抓”；非必需 `JINA_API_KEY` 仅影响正文兜底 |
| 首页/全部只有旧内容或不是最新 | 公开列表只含有内容且分析通过的已启用信源；新装默认 190 个信源全部启用。用 `docker compose exec db psql -U aihot -d aihot -c "SELECT count(*) FROM sources WHERE enabled;"` 核对启用数，在 `/admin/sources` 启用需要的来源，查看 worker 抓取/分析队列和模型回执，再检查 `/api/site/pool` 的 `freshness`、`items[].timelineAt` 与 `countryOptions` |
| 页面/接口 500 | 看 `docker compose logs --tail=100 api web`；用 `scripts/smoke.ts` 定位入口；检查 `DATABASE_URL`、迁移是否已执行 |
| 想清空本地演示数据重来 | `docker compose down -v` 会删除数据库卷与上传目录，执行前先确认可丢弃数据 |

## 把它改成你的行业

最省事的办法：打开你的 Agent（Claude Code、Codex 都可以），把这个仓库交给它，然后说：

```text
请读 AGENTS.md 和 docs/customize.md，把这个站改成「XX 行业」的热点站。
我关心的是：……（写你想盯的信源、你觉得什么消息重要、什么不重要，越具体越好）。
改完帮我跑 npm run typecheck、npm test 和 node scripts/smoke.ts，并告诉我还需要我自己决定哪些事。
```

要改的东西几乎都在 [`site/`](site/) 和 [`industry/`](industry/) 这两个文件夹里，代码基本不用动：

| 文件 | 改什么 |
|---|---|
| `site/site.ts` | 站名、行业词、出刊时间、首页文案、关于页、条目与日报周报月报上的说法、公开接口的分类 |
| `industry/taxonomy.ts`、`industry/topics.json` | 分类、标签、主题 |
| `industry/sources.json` | 首次启动时导入的信源 |
| `industry/prompts/` | 精选标准和写作要求。**你的行业 KnowHow，就写在这里** |
| `industry/selection.ts` | 入选门槛 |
| `site/models.ts` | 每一步默认用哪个模型（不改也行：都用 `.env` 里配的那一个） |
| `site/brand/`、`site/pages/`、`site/public/`、`site/changelog.json` | 图标与 Logo，使用规则和隐私说明，`robots.txt` 这类发布在网站根目录的文件，更新日志 |
| `modules/` | 框架里没有、只有你的站要的功能，做成模块放在这里，见 [架构](docs/architecture.md#模块) 的“模块” |

最值得花时间的是评分标准（`industry/prompts/selection-score.md`）和门槛：拿一两百条你自己标注过的资料，用 `scripts/eval-selection.ts` 跑一遍，看它选得准不准，再回去改。怎么做写在 [精选与校准](docs/selection.md) 里。

## 文档

| 文档 | 内容 |
|---|---|
| [把它改成你的行业](docs/customize.md) | 站名、分类、主题、信源、提示词、门槛、模型、品牌，一步一步来 |
| [信源](docs/sources.md) | 六种信源怎么配，分级和全文，抓取频率，旧文和存档，固定起点 `publishedAfter`，外部推送接口 |
| [精选与校准](docs/selection.md) | 一条资料怎么变成精选、怎么编进日报周报月报，怎么用自己的样本校准 |
| [事件归组与关系评测](docs/grouping.md) | 事件关系怎么判断，怎么用自己标注的成对样本评测 |
| [综述评测](docs/story-digest-evaluation.md) | 改事件综述提示词前，怎么在同一批事件上并排比较 |
| [部署](docs/deploy.md) | Docker、域名和 HTTPS、中国大陆、更新、备份、花多少钱，不用 Docker 时在 Linux、macOS（Windows 用 WSL2）上怎么跑 |
| [架构](docs/architecture.md) | 三个进程、几条不变的规则、目录、模块、数据库迁移、对外出口、测试 |

技术栈：Node.js 24 · TypeScript · React Router（服务端渲染）· Fastify · PostgreSQL · pg-boss · Tailwind CSS · Docker Compose。

## 交流与贡献

部署和使用问题、新想法和作品展示，可以到上游框架 AIHOT 仓库的 [问答区](https://github.com/KKKKhazix/AIHOT/discussions/categories/q-a) 和 [想法交流区](https://github.com/KKKKhazix/AIHOT/discussions/categories/ideas)；发现 Bug 或有明确的功能建议，可以 [提交 Issue](https://github.com/KKKKhazix/AIHOT/issues/new/choose)。准备改代码前，先看 [贡献说明](CONTRIBUTING.md)；安全漏洞请走 [私密报告入口](SECURITY.md)。

## 许可

代码以 [Apache License 2.0](LICENSE) 发布；个人、研究与开源评估使用按许可证执行。**任何商业用途（包括企业内部生产部署、托管/SaaS、收费产品或服务集成）须事先取得本仓库作者（GitHub [@lachowkinman-bot](https://github.com/lachowkinman-bot)）的书面授权。** 再分发或分发修改版时必须保留 `LICENSE` 与 [NOTICE](NOTICE)，并在显著位置注明上游 [AIHOT](https://github.com/KKKKhazix/AIHOT) 与本仓库 [INDUSTRYHOT.Site](https://github.com/lachowkinman-bot/INDUSTRYHOT.Site) 两个仓库及作者署名（见 [NOTICE](NOTICE)）。AIHOT 的名字和 Logo 不在许可范围内。字体有自己的许可，见 [NOTICE](NOTICE)。
