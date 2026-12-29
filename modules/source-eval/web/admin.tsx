import { useState } from "react";
import { useLoaderData } from "react-router";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import { adminGet } from "@aihot/web/lib/admin.server";
import { useAdminAction } from "@aihot/web/features/admin/action";
import type { LoaderArgs } from "@aihot/web/lib/route-types";

type Row = Record<string, any>;

interface PageData {
  status: Row;
  sources: { rows: Row[] };
  feedback: { rows: Row[]; stats: Row[] };
  sampling: { rows: Row[] };
  weights: { paused: boolean; minSample: number; halfLifeDays: number; slices: Row[] };
  insights: Row;
  packs: { packs: Row[]; entries: Row[]; overrides: Row[] };
  candidates: { rows: Row[]; providers: string[] };
}

export async function loader({ request }: LoaderArgs) {
  const [status, sources, feedback, sampling, weights, insights, packs, candidates] = await Promise.all([
    adminGet<Row>(request, "/api/admin/source-eval/status"),
    adminGet<{ rows: Row[] }>(request, "/api/admin/source-eval/sources"),
    adminGet<{ rows: Row[]; stats: Row[] }>(request, "/api/admin/source-eval/feedback"),
    adminGet<{ rows: Row[] }>(request, "/api/admin/source-eval/sampling"),
    adminGet<{ paused: boolean; minSample: number; halfLifeDays: number; slices: Row[] }>(request, "/api/admin/source-eval/weights"),
    adminGet<Row>(request, "/api/admin/source-eval/insights"),
    adminGet<{ packs: Row[]; entries: Row[]; overrides: Row[] }>(request, "/api/admin/source-eval/packs"),
    adminGet<{ rows: Row[]; providers: string[] }>(request, "/api/admin/source-eval/candidates"),
  ]);
  return { status, sources, feedback, sampling, weights, insights, packs, candidates } satisfies PageData;
}

function jsonPreview(value: unknown) {
  return JSON.stringify(value).slice(0, 220);
}

export default function SourceEvalAdmin() {
  const data = useLoaderData() as PageData;
  const { run, pending } = useAdminAction();
  const [url, setUrl] = useState("");
  const hidden = new Set<string>((data.status.settings as Row).hidden_domains ?? []);
  const settings = data.status.settings as Row;
  const guards = (data.status.guards ?? {}) as Record<string, number>;
  const phaseA = (data.status.phases as Row)?.phaseA ?? null;
  const phaseB = (data.status.phases as Row)?.phaseB ?? null;
  const conflicts = data.packs.entries.filter((entry) => Object.keys(entry.conflicts ?? {}).length > 0);
  const pendingEntries = data.packs.entries.filter((entry) => entry.status === "pending");
  const deprecated = data.packs.entries.filter((entry) => entry.status === "deprecated");
  const candidateRows = data.candidates.rows;

  const toggleDisplay = async (domain: string) => {
    const next = new Set(hidden);
    if (next.has(domain)) next.delete(domain); else next.add(domain);
    await run("POST", "/api/admin/source-eval/settings", { hidden_domains: [...next] }, { success: "展示范围已更新" });
  };

  const toggleSetting = async (key: string, value: unknown) => {
    await run("POST", "/api/admin/source-eval/settings", { [key]: value }, { success: "设置已更新" });
  };

  return (
    <div className="mx-auto w-full max-w-[1320px] px-4 pb-24 pt-6 sm:px-6 lg:px-8 lg:pt-8">
      <h1 className="text-[22px] font-semibold tracking-tight text-ink sm:text-[24px]">信源检索评估</h1>
      <p className="mt-1 text-[13.5px] text-ink-3">信源包、诊断、反馈、权重、候选与运行就绪。</p>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">运行就绪</h2>
        <div className="mt-2 grid gap-1 text-[13px]">
          <div>LLM key：{data.status.llmKeyConfigured ? "已配置" : "未配置"} ｜ 模型调用安全阀：{data.status.modelCallsEnabled ? "开启" : "关闭"}</div>
          <div>Phase A：{phaseA ? `${phaseA.status}（${jsonPreview(phaseA.progress)}）` : "尚未运行"} ｜ Phase B：{phaseB ? `${phaseB.status} ${phaseB.reason ?? ""}（${jsonPreview(phaseB.progress)}）` : "尚未运行"}</div>
          <div>四态：正常 {guards.normal ?? 0} ｜ 降级 {guards.degraded ?? 0} ｜ 隔离 {guards.quarantined ?? 0} ｜ 待复核 {guards.pending_review ?? 0}</div>
          <div>包：待启用 {data.status.pack?.pending ?? 0} ｜ 已弃用 {data.status.pack?.deprecated ?? 0}</div>
          <div>预算：{(data.status.budgets as Row[]).map((b) => `${b.service} ${b.used_day}/${b.per_day}`).join(" ｜ ") || "无"}</div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button disabled={pending !== null} className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/run/phase-a", undefined, { success: "Phase A 已运行" })}>运行 Phase A</button>
          <button disabled={pending !== null} className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/run/phase-b", undefined, { success: "Phase B 已运行" })}>运行 Phase B</button>
          <button disabled={pending !== null} className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/settings", { auto_run_enabled: !settings.auto_run_enabled }, { success: "自动运行开关已更新" })}>自动运行：{settings.auto_run_enabled ? "开" : "关"}</button>
          <button disabled={pending !== null} className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/settings", { model_calls_paused: !settings.model_calls_paused }, { success: "模型调用开关已更新" })}>模型调用暂停：{settings.model_calls_paused ? "是" : "否"}</button>
          <button disabled={pending !== null} className="rounded border px-3 py-1" onClick={() => toggleSetting("weight_paused", !data.weights.paused)}>暂停权重生效：{data.weights.paused ? "是" : "否"}</button>
        </div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">展示与领域自动运行</h2>
        <div className="mt-2 flex flex-wrap gap-2 text-[13px]">
          {CATEGORIES.map((category) => (
            <div key={category.key} className="flex items-center gap-2 rounded border px-2 py-1">
              <span>{category.label}</span>
              <button className="underline" onClick={() => toggleDisplay(category.key)}>{hidden.has(category.key) ? "已隐藏（点击显示）" : "显示中（点击隐藏）"}</button>
              <button className="underline" onClick={() => toggleSetting("domain_auto_run", { ...(settings.domain_auto_run ?? {}), [category.key]: (settings.domain_auto_run ?? {})[category.key] === false })}>
                自动：{(settings.domain_auto_run ?? {})[category.key] === false ? "关" : "开"}
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">信源目录与健康状态（{data.sources.rows.length}）</h2>
        <div className="mt-2 max-h-[420px] overflow-auto text-[12px]">
          <table className="w-full text-left">
            <thead><tr><th>源</th><th>领域/国家/维度</th><th>包状态</th><th>四态/原因</th><th>诊断</th><th>反馈</th><th>操作</th></tr></thead>
            <tbody>
              {data.sources.rows.slice(0, 250).map((row) => (
                <tr key={row.id} className="border-t border-line align-top">
                  <td><div className="font-medium">{row.name}</div><div>{row.id} · {row.kind} · {row.tier} · {row.enabled ? "启用" : "停用"}</div></td>
                  <td>{row.domain || "-"} / {row.country || "-"} / {row.dimension || "-"}</td>
                  <td>{row.packStatus}{row.packVersion ? ` ${row.packVersion}` : ""}</td>
                  <td>{row.state}<div>{row.stateReason}</div></td>
                  <td>{row.diagnosis ? `${row.diagnosis.state} / ${row.diagnosis.reason} · ${row.diagnosis.metrics?.items ?? 0} 条` : "-"}</td>
                  <td>{row.stats ? `${row.stats.useful}/${row.stats.exposures} 有用 · 样本 ${row.stats.sampleCount}` : "无样本"}</td>
                  <td className="space-x-1">
                    <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/sources/${row.id}/action`, { action: "reprobe" }, { success: "已复探" })}>复探</button>
                    <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/sources/${row.id}/action`, { action: row.enabled ? "disable" : "enable" }, { success: "已切换启停" })}>{row.enabled ? "停用" : "启用"}</button>
                    <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/sources/${row.id}/action`, { action: "override", state: "normal", reason: "manual" }, { success: "已覆盖状态" })}>恢复</button>
                    <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/sources/${row.id}/action`, { action: "trial_fetch" })}>试抓</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">信源包升级（版本 {data.packs.packs.length} 个包）</h2>
        <div className="mt-2 flex gap-2">
          <button className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/packs/sync", undefined, { success: "信源包已同步" })}>同步基线包</button>
        </div>
        <div className="mt-2 text-[12.5px]">
          <div>冲突 {conflicts.length} ｜ 待启用 {pendingEntries.length} ｜ 已弃用 {deprecated.length}</div>
          {conflicts.map((entry) => Object.entries(entry.conflicts as Record<string, Row>).map(([field, conflict]) => (
            <div key={`${entry.source_id}-${field}`} className="mt-1 flex flex-wrap items-center gap-2 border-t border-line pt-1">
              <span>{entry.source_id} · {field}：基 {jsonPreview(conflict.base)} / 本地 {jsonPreview(conflict.local)} / 新包 {jsonPreview(conflict.incoming)}</span>
              <button className="underline" onClick={() => run("POST", "/api/admin/source-eval/packs/resolve", { sourceId: entry.source_id, field, choice: "local" }, { success: "保留本地值" })}>保留本地</button>
              <button className="underline" onClick={() => run("POST", "/api/admin/source-eval/packs/resolve", { sourceId: entry.source_id, field, choice: "pack" }, { success: "采用新包值" })}>采用新包</button>
            </div>
          )))}
          {pendingEntries.map((entry) => (
            <span key={entry.source_id} className="mr-2 inline-flex items-center gap-1">
              {entry.source_id}
              <button className="underline" onClick={() => run("POST", "/api/admin/source-eval/packs/enable", { sourceId: entry.source_id }, { success: "已启用待启用源" })}>启用</button>
            </span>
          ))}
        </div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">反馈抽查与分层汇总</h2>
        <div className="mt-2 flex gap-2">
          <button className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/sampling/ensure", undefined, { success: "今日抽查队列已生成" })}>生成今日抽查</button>
          <button className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/exposures/collect", undefined, { success: "公开曝光已记录" })}>记录公开曝光</button>
        </div>
        <div className="mt-2 grid gap-2 text-[12.5px]">
          {data.sampling.rows.map((row) => (
            <div key={row.article_id} className="flex flex-wrap items-center gap-2 border-t border-line pt-1">
              <span>[{row.domain}] {row.title} · {row.source_name}</span>
              {(["useful", "useless", "inaccurate"] as const).map((verdict) => (
                <button key={verdict} className="underline" onClick={() => run("POST", "/api/admin/source-eval/feedback", { articleId: row.article_id, verdict }, { success: "反馈已保存" })}>{verdict === "useful" ? "有用" : verdict === "useless" ? "无用" : "失实"}</button>
              ))}
            </div>
          ))}
          {!data.sampling.rows.length && <div>今日暂无抽查条目（可先生成或等待公开内容）。</div>}
        </div>
        <div className="mt-3 text-[12.5px]">
          <div className="font-medium">失实复核</div>
          {data.feedback.rows.filter((row) => row.verdict === "inaccurate").slice(0, 30).map((row) => (
            <div key={`review-${row.article_id}`} className="flex flex-wrap items-center gap-2 border-t border-line pt-1">
              <span>{row.title ?? row.article_id} · {row.source_name} · {row.domain}/{row.country || "-"}{row.reviewed_at ? " · 已复核" : ""} {row.review_note ? `（${row.review_note}）` : ""}</span>
              {!row.reviewed_at && (
                <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/feedback/${row.article_id}/review`, { note: "管理员已复核" }, { success: "已标记复核" })}>标记已复核</button>
              )}
            </div>
          ))}
          {!data.feedback.rows.some((row) => row.verdict === "inaccurate") && <div>暂无失实反馈。</div>}
        </div>
        <div className="mt-3 text-[12.5px]">
          统计切片（{data.feedback.stats.length}）：命中率=有用/曝光，误报率=(无用+失实)/曝光
          {data.feedback.stats.slice(0, 30).map((stat, index) => (
            <div key={index} className="border-t border-line pt-1">
              {stat.domain || "-"} / {stat.country || "-"} / {stat.sourceId}：曝光 {stat.exposures}，有用 {stat.useful}，无用 {stat.useless}，失实 {stat.inaccurate}，样本 {stat.sampleCount}，命中率 {(stat.hitRate * 100).toFixed(1)}%，误报率 {(stat.falseRate * 100).toFixed(1)}%
            </div>
          ))}
        </div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">统计权重（只读）</h2>
        <div className="mt-1 text-[12.5px]">最小样本 {data.weights.minSample} ｜ 半衰期 {data.weights.halfLifeDays} 天 ｜ 因子仅降权 0.85–1.00</div>
        <div className="mt-2 max-h-[240px] overflow-auto text-[12px]">
          {data.weights.slices.slice(0, 80).map((slice, index) => (
            <div key={index} className="border-t border-line pt-1">
              {slice.sourceId}（{slice.domain}/{slice.country || "-"}）：因子 {Number(slice.factor).toFixed(2)}，命中率 {(slice.hitRate * 100).toFixed(1)}%，误报率 {(slice.falseRate * 100).toFixed(1)}%，样本 {slice.sampleCount}，置信区间 {(slice.confidenceLow * 100).toFixed(0)}–{(slice.confidenceHigh * 100).toFixed(0)}%，先验 {(slice.priorHit * 100).toFixed(1)}%（{slice.priorSample}）· {slice.status}
            </div>
          ))}
        </div>
        <div className="mt-2 text-[12.5px]">管理员不能手改权重规则，只能增删改反馈或暂停生效。</div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">只读洞察报告</h2>
        <div className="mt-1 text-[12.5px]">{data.insights.advisory}</div>
        <div className="mt-2 max-h-[200px] overflow-auto text-[12px]">
          {(data.insights.slices as Row[]).slice(0, 40).map((slice, index) => (
            <div key={index} className="border-t border-line pt-1">{slice.domain}/{slice.country || "-"}/{slice.sourceId}：{slice.reading}（因子 {Number(slice.factor).toFixed(2)}）</div>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          <button className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/insights/import", { data: { version: 1, slices: [] } }, { success: "空报告已导入校验" })}>导入示例校验</button>
        </div>
      </section>

      <section className="mt-5 rounded-panel bg-surface p-4 ring-1 ring-line">
        <h2 className="text-[15px] font-semibold">候选发现（{candidateRows.length}）</h2>
        <div className="mt-2 flex flex-wrap gap-2">
          <input className="rounded border px-2 py-1 text-[13px]" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="提交 URL（RSS/Atom 或网页列表）" />
          <button
            className="rounded border px-3 py-1"
            onClick={async () => {
              if (!url.trim()) return;
              await run("POST", "/api/admin/source-eval/candidates/url", { url: url.trim(), kind: "web_list", channel: "url" }, { success: "候选已探测" });
              setUrl("");
            }}
          >提交 URL</button>
          <button className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/candidates/extract", undefined, { success: "外链提取完成" })}>扫描文章外链</button>
          <button className="rounded border px-3 py-1" onClick={() => run("POST", "/api/admin/source-eval/candidates/llm", undefined, { success: "LLM 提名完成" })}>LLM 提名</button>
          <span className="text-[12px] text-ink-3">搜索 API 插槽：{data.candidates.providers.length ? data.candidates.providers.join("、") : "未配置"}</span>
        </div>
        <div className="mt-2 text-[12px]">
          {candidateRows.slice(0, 60).map((row) => (
            <div key={row.id} className="flex flex-wrap items-center gap-2 border-t border-line pt-1">
              <span>[{row.status}/{row.channel}/{row.kind}{row.requires_key ? "/需额外Key" : ""}] {row.url} · 探针 {jsonPreview(row.probe)}</span>
              {row.status === "candidate" && (
                <>
                  <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/candidates/${row.id}/enable`, undefined, { success: "候选已启用" })}>启用</button>
                  <button className="underline" onClick={() => run("POST", `/api/admin/source-eval/candidates/${row.id}/reject`, { reason: "manual" }, { success: "候选已拒绝" })}>拒绝</button>
                </>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
