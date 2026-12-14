/**
 * DistFit host half.
 *
 * Runs inside the DSH Host process. Registers:
 *   - the `distfit_fit` agent tool: fit distributions from chat and answer with
 *     a ranked goodness-of-fit summary, so the assistant can reason about data
 *     without opening the panel;
 *   - plugin HTTP routes under `/api/dsh-distfit/*` (the only prefix the web
 *     shell's connection layer accepts from a plugin): family inventory plus
 *     the AI interpretation endpoint the panel calls after every fit.
 *
 * The heavy analysis itself runs in the browser half; the host only owns what
 * needs process privileges (model credentials) or persistence.
 */
import { analyze, DISTS } from '../engine/index.js'
import { explainFit, MAX_SUMMARY_CHARS } from './explain.js'
import { buildChartStyleHandler, MAX_REQUEST_CHARS } from './chartStyle.js'

const NS = 'dsh-distfit'

export const name = NS
export const inject = []

const DEFAULT_DISTS = ['normal', 'lognormal', 'gumbel', 'gev', 'gamma', 'weibull']
const DEFAULT_TESTS = ['ks', 'ad', 'cvm', 'chi2']
const DEFAULT_ALPHA = 0.05
/** Default parametric-bootstrap replicates (calibrated p-values). 0 = asymptotic. */
const DEFAULT_B = 999
/** Default wall-time budget for the Monte-Carlo nulls (engine default). */
const DEFAULT_BUDGET_MS = 2500

const familyList = () => (Array.isArray(DISTS) ? DISTS : Object.values(DISTS || {}))

/* --------------------------------------------------------------- parsing -- */
function splitLine(line, delim) {
  return delim === '\t' ? line.split('\t') : delim === ';' ? line.split(';') : line.split(',')
}

function detectDelimiter(line) {
  const counts = [
    [',', (line.match(/,/g) || []).length],
    ['\t', (line.match(/\t/g) || []).length],
    [';', (line.match(/;/g) || []).length],
  ].sort((a, b) => b[1] - a[1])
  return counts[0][1] > 0 ? counts[0][0] : ','
}

function parseTable(text) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
  if (!lines.length) return []
  const delim = detectDelimiter(lines[0])
  const head = splitLine(lines[0], delim).map((c) => c.trim())
  const headerless = head.every((c) => c === '' || Number.isFinite(Number(c.replace(/[,\s]/g, ''))))
  const header = headerless ? head.map((_, i) => `列 ${i + 1}`) : head.map((c, i) => c || `列 ${i + 1}`)
  const body = headerless ? lines : lines.slice(1)
  const buckets = header.map((name) => ({ name, values: [], missing: 0 }))
  for (const line of body) {
    const cells = splitLine(line, delim)
    for (let i = 0; i < buckets.length; i += 1) {
      const raw = (cells[i] ?? '').trim().replace(/[,\s]/g, '')
      if (raw === '') {
        buckets[i].missing += 1
        continue
      }
      const v = Number(raw)
      if (Number.isFinite(v)) buckets[i].values.push(v)
      else buckets[i].missing += 1
    }
  }
  return buckets.filter((b) => b.values.length >= 5)
}

function sigNum(v, n = 4) {
  if (!Number.isFinite(Number(v))) return '—'
  const a = Math.abs(Number(v))
  if (a === 0) return '0'
  if (a >= 1e5 || a < 1e-3) return Number(v).toExponential(n - 1)
  return String(Number(Number(v).toPrecision(n)))
}

function fmtP(p) {
  if (!Number.isFinite(Number(p))) return '—'
  const v = Number(p)
  if (v < 0.001) return '<0.001'
  return v.toFixed(3)
}

/**
 * Table cell: calibrated p, with the classic (parameter-known) p in parentheses
 * so the number can be lined up with scipy/MATLAB output. The parenthesised
 * value never participates in the verdict.
 */
function fmtPCell(entry) {
  const p = fmtP(entry?.p)
  if (p === '—') return '—'
  const raw = entry?.classicP
  if (raw === null || raw === undefined) return p
  const classic = Number(raw)
  if (!Number.isFinite(classic)) return p
  return `${p} (${fmtP(classic)})`
}

/**
 * Per-test decision. The engine reports `decision`; this fallback keeps the
 * host usable (and honest) if only `p` + `calibrated` arrive. Only a
 * calibrated test may claim "does not reject"; an asymptotic p >= α is
 * undecidable, never a pass.
 */
function decisionOf(entry, alpha) {
  if (!entry || !Number.isFinite(Number(entry.p))) return null
  if (entry.decision === 'reject' || entry.decision === 'noreject' || entry.decision === 'undecided') {
    return entry.decision
  }
  if (Number(entry.p) < alpha) return 'reject'
  return entry.calibrated === true ? 'noreject' : 'undecided'
}

/**
 * Fallback verdict, mirroring the engine rules (the engine verdict wins):
 * reject + calibrated pass -> partial; reject only -> reject; at least one
 * calibrated pass -> does not reject; otherwise undecidable.
 */
function verdictOfRow(row, alpha) {
  const known = row?.verdict
  if (known === '拒绝' || known === '不拒绝' || known === '部分拒绝' || known === '无法判定' || known === '—') {
    return known
  }
  const tests = row?.tests || {}
  let reject = 0
  let calibratedPass = 0
  let any = 0
  for (const id of DEFAULT_TESTS) {
    const entry = tests[id]
    const decision = decisionOf(entry, alpha)
    if (!decision) continue
    any += 1
    if (decision === 'reject') reject += 1
    else if (decision === 'noreject' && entry?.calibrated === true) calibratedPass += 1
  }
  if (!any) return '—'
  if (reject && calibratedPass) return '部分拒绝'
  if (reject) return '拒绝'
  if (calibratedPass) return '不拒绝'
  return '无法判定'
}

/**
 * One-line p-value caliber note appended to the agent-facing markdown, so the
 * model knows whether the reported p-values are calibrated or asymptotic, how
 * to read a non-rejection, and how big the multiple-testing effect is.
 */
function calibrationNote(calibration, alpha = DEFAULT_ALPHA, requestedB = null) {
  const B = Math.max(0, Math.floor(Number(calibration?.B) || 0))
  const refit = Boolean(calibration?.refit ?? calibration?.mcRefit) && B > 0
  const method = String(calibration?.method || (B > 0 ? 'mc' : 'asymptotic'))
  const target = requestedB === null ? null : Math.max(0, Math.floor(Number(requestedB) || 0))
  const effective = target === null ? `实际生效 B=${B}` : `实际生效 B=${B}（目标 ${target}）`
  const downgraded = Boolean(target !== null && target > B) ? '；已按耗时预算降档，原因见上方告警' : ''
  const multiple =
    `另外，同一族同时用 3~4 个检验，α=${alpha} 下的族级误判率约 10~15%（多重检验）；逐检验结论不等于整体结论，请结合 AIC/ΔAIC、P-P 图判断。`
  const classic =
    'p 单元格括号内是经典（参数已知）p 值：K-S 为 Kolmogorov 渐近公式（与 MATLAB `kstest` 一致；scipy 小样本用精确分布，可能差 ≤0.02）、CvM 为 Csörgő–Faraway 简单零分布（同 scipy `cramervonmises`）、A-D 仅正态族有经典值（D\'Agostino–Stephens）、χ² 取决于分箱（本工具用等概率箱，MATLAB `chi2gof` 默认等宽箱，数值通常不同）。括号值仅供与其他工具对照，不参与判定。'
  if (method === 'mc' && B > 0) {
    const rule = refit
      ? `判定口径：p<α=${alpha} 判「拒绝」，p≥α 判「不拒绝」；「不拒绝」≠ 该分布正确。`
      : `判定口径（未校准）：p<α=${alpha} 只能判「拒绝」，p≥α 一律「无法判定」——未重拟合的参数自助对复合假设仍未校准，请勿据此判「不拒绝」。`
    return (
      `p 值口径：${refit ? '参数自助校准' : '参数自助（未校准）'}（${effective}${downgraded}；` +
      `${refit ? '每次重抽样都重新估计参数，Lilliefors 式复合假设校准' : '仅重抽样、未重新估计参数，对复合假设未校准'}）。` +
      rule +
      classic +
      multiple
    )
  }
  if (method === 'mixed') {
    return (
      `p 值口径：混合口径（部分检验为参数自助校准，其余为渐近近似；${effective}${downgraded}）。` +
      `已校准的检验：p<α=${alpha} 判「拒绝」，p≥α 判「不拒绝」；未校准的检验只能判「拒绝」或「无法判定（渐近近似，未校准）」。` +
      '「不拒绝」「无法判定」均 ≠ 该分布正确。' +
      classic +
      multiple
    )
  }
  return (
    `p 值口径：经典渐近近似（未校准，${effective}${downgraded}）。` +
    `K-S/CvM 在参数由样本估计时偏保守（只会漏判、不易误判）：p<α=${alpha} 可判「拒绝」，p≥α 只能判「无法判定」；` +
    'A-D 渐近公式仅对正态族成立（normal 族 calibrated=true，可正常判定），其余族的 A-D p 值仅供参考；χ² 渐近仅为近似，p≥α 判「无法判定」。' +
    '「不拒绝/无法判定」≠ 该分布正确。' +
    classic +
    multiple +
    '如需可判定的 p 值，请设 B>0 且 mcRefit=true 做参数自助校准。'
  )
}

/** Host-facing calibration summary: `B` is the effective (possibly reduced) value. */
function normalizeCalibration(raw, requestedB, mcRefit, alpha, tests) {
  const effectiveB = Math.max(0, Math.floor(Number(raw?.B ?? requestedB) || 0))
  const targetB = Math.max(0, Math.floor(Number(raw?.targetB ?? requestedB) || 0))
  const method = String(raw?.method || (effectiveB > 0 ? 'mc' : 'asymptotic'))
  return {
    method,
    B: effectiveB,
    targetB,
    budgetMs: Math.max(0, Math.floor(Number(raw?.budgetMs ?? DEFAULT_BUDGET_MS) || 0)),
    refit: Boolean(raw?.refit ?? mcRefit) && effectiveB > 0,
    alpha: Number(raw?.alpha) > 0 && Number(raw?.alpha) < 1 ? Number(raw.alpha) : alpha,
    tests: Array.isArray(raw?.tests) && raw.tests.length ? raw.tests.map(String) : tests.slice(),
  }
}

function toMarkdown(result, alpha, calibration = null, requestedB = null) {
  const lines = []
  for (const ds of result.datasets) {
    const rank = result.ranking.filter((r) => r.dataset === ds.name)
    lines.push(`### ${ds.name}（n=${ds.n}${ds.removed ? `，剔除 ${ds.removed}` : ''}）`)
    lines.push(
      `样本：均值 ${sigNum(ds.stats.mean)}，标准差 ${sigNum(ds.stats.sd)}，CV ${sigNum(ds.stats.cv)}，偏度 ${sigNum(ds.stats.skew)}，峰度 ${sigNum(ds.stats.kurt)}`,
    )
    lines.push('')
    lines.push('| 排名 | 分布 | 参数 | AIC | ΔAIC | 权重 | K-S p | A-D p | CvM p | χ² p | 结论 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    rank.slice(0, 8).forEach((r, i) => {
      const detail = result.rows.find((x) => x.dataset === ds.name && x.distId === r.distId) || {}
      const tests = detail.tests || {}
      // A test that failed to compute has no entry -> no p -> "—".
      // Cell format: 校准 p（经典 p）— the parenthesised classic p matches what
      // scipy/MATLAB print for the same fit and is for comparison only.
      lines.push(
        `| ${i + 1} | ${detail.distName ?? r.distId} | ${detail.paramsText ?? ''} | ${sigNum(r.aic)} | ${sigNum(r.deltaAic)} | ${sigNum(r.weight, 3)} | ${fmtPCell(tests.ks)} | ${fmtPCell(tests.ad)} | ${fmtPCell(tests.cvm)} | ${fmtPCell(tests.chi2)} | ${verdictOfRow(detail, alpha)} |`,
      )
    })
    lines.push('')
  }
  const warnings = (result.warnings || []).slice(0, 8)
  if (warnings.length) {
    lines.push('跳过/告警：')
    for (const w of warnings) lines.push(`- ${w.dataset} · ${w.distId ?? ''}：${w.reason}`)
  }
  lines.push('')
  lines.push(calibrationNote(calibration, alpha, requestedB))
  return lines.join('\n')
}

/* ----------------------------------------------------------------- routes -- */

/** The only URL prefix the web shell's connection layer serves to plugins. */
const API_PREFIX = '/api/dsh-distfit'

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJsonBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

/** `ctx.get` throws for services outside the current inject scope. */
function safeService(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

const familiesPayload = () =>
  familyList().map((d) => ({ id: d.id, name: d.name, group: d.group, k: d.k, support: d.support }))

const explainTimeoutMs = 120_000

/** How long one natural-language style request may take (same budget as `/explain`). */
const chartStyleTimeoutMs = 120_000

/** JSON body cap for `/chart-style`: a 600-char request plus a compact context. */
const CHART_STYLE_BODY_LIMIT = 64 * 1024

function exactRoute(method, subpath, handler) {
  return {
    kind: 'exact',
    path: `${API_PREFIX}/${subpath}`,
    handler: async (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== method) {
        sendJson(res, 405, { ok: false, error: `仅支持 ${method}` })
        return
      }
      try {
        await handler(req, res)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: message })
        else res.end()
      }
    },
  }
}

/**
 * Build the plugin's HTTP routes.
 * @param scoped - context injected with `webServer`.
 * @returns the route descriptors handed to `webServer.register`.
 */
function buildRoutes(scoped) {
  const chartStyle = buildChartStyleHandler({
    getLlm: () => safeService(scoped, 'llm'),
    getSelection: () => safeService(scoped, 'agentDefaultModel'),
  })
  return [
    exactRoute('GET', 'health', async (_req, res) => {
      sendJson(res, 200, { ok: true, plugin: NS, families: familyList().length, explain: true, chartStyle: true })
    }),
    exactRoute('GET', 'families', async (_req, res) => {
      sendJson(res, 200, { ok: true, families: familiesPayload() })
    }),
    exactRoute('POST', 'explain', async (req, res) => {
      const controller = new AbortController()
      const abort = () => controller.abort()
      const timer = setTimeout(abort, explainTimeoutMs)
      res.on('close', abort)
      try {
        const body = await readJsonBody(req, MAX_SUMMARY_CHARS * 2)
        const summary = body?.summary ?? body
        const startedAt = Date.now()
        const outcome = await explainFit({
          llm: safeService(scoped, 'llm'),
          agentDefaultModel: safeService(scoped, 'agentDefaultModel'),
          summary,
          signal: controller.signal,
        })
        sendJson(res, 200, {
          ok: true,
          text: outcome.text,
          provider: outcome.provider,
          model: outcome.model,
          ms: Date.now() - startedAt,
        })
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          error: controller.signal.aborted ? '解读请求超时或被取消' : error instanceof Error ? error.message : String(error),
        })
      } finally {
        clearTimeout(timer)
        res.off?.('close', abort)
      }
    }),
    exactRoute('POST', 'chart-style', async (req, res) => {
      const controller = new AbortController()
      const abort = () => controller.abort()
      const timer = setTimeout(abort, chartStyleTimeoutMs)
      res.on('close', abort)
      try {
        const body = await readJsonBody(req, CHART_STYLE_BODY_LIMIT)
        const request = typeof body?.request === 'string' ? body.request.trim() : ''
        if (!request) {
          sendJson(res, 400, { ok: false, error: '请先描述你想要的图表样式' })
          return
        }
        if (request.length > MAX_REQUEST_CHARS) {
          sendJson(res, 400, { ok: false, error: `样式需求过长，请控制在 ${MAX_REQUEST_CHARS} 字以内` })
          return
        }
        const outcome = await chartStyle({
          request,
          context: body?.context,
          signal: controller.signal,
        })
        sendJson(res, 200, outcome)
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          error: controller.signal.aborted ? '样式请求超时或被取消' : error instanceof Error ? error.message : String(error),
        })
      } finally {
        clearTimeout(timer)
        res.off?.('close', abort)
      }
    }),
  ]
}

/* ----------------------------------------------------------------- plugin -- */
export function apply(ctx) {
  ctx.effect(() => {
    console.info(`[${NS}] host half ready · ${familyList().length} families`)
    const fiber = ctx.inject(['tools', 'webServer'], (scoped) => {
      scoped.effect(() => {
        const dispose = scoped.tools.register({
          name: 'distfit_fit',
          description:
            'Fit probability distributions to numeric samples and rank them with goodness-of-fit tests. ' +
            'Pass `data` as CSV/TSV text (first row = column names) or `columns` as [{name, values}]. ' +
            `Available families: ${familyList()
              .map((d) => `${d.id}(${d.name})`)
              .join(', ')}. ` +
            'Returns per-column descriptive statistics, a ranked table (AIC/ΔAIC/Akaike weight, K-S/A-D/CvM/chi² p-values), ' +
            'the best-fit parameters and a suggested distribution. ' +
            'By default the p-values are calibrated by parametric bootstrap (B=999, refitting the distribution on every replicate, Lilliefors-style); ' +
            'pass B=0 for asymptotic p-values. The default wall-time budget (budgetMs=2500) may lower the effective B slightly between runs; pass budgetMs=0 for exact reproducibility (slower). ' +
            'A p-value below α rejects a family; a p-value at or above α means it is not rejected, which is not proof that the distribution is correct. ' +
            'With 4 tests over many families, expect multiple-testing effects; combine the tests with AIC/ΔAIC and P-P plots.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              data: { type: 'string', description: 'CSV/TSV text: first row is the header, one numeric column per dataset.' },
              columns: {
                type: 'array',
                description: 'Alternative to `data`: explicit numeric columns.',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string' },
                    values: { type: 'array', items: { type: 'number' } },
                  },
                  required: ['name', 'values'],
                },
              },
              datasets: {
                type: 'array',
                items: { type: 'string' },
                description: 'Only analyze columns with these names (optional).',
              },
              dists: {
                type: 'array',
                items: { type: 'string' },
                description: `Family ids to fit (optional; default ${DEFAULT_DISTS.join(', ')}).`,
              },
              tests: {
                type: 'array',
                items: { type: 'string', enum: ['ks', 'ad', 'cvm', 'chi2'] },
                default: DEFAULT_TESTS,
                description: 'Goodness-of-fit tests to report (optional; default ks, ad, cvm, chi2).',
              },
              alpha: {
                type: 'number',
                default: DEFAULT_ALPHA,
                description: 'Significance level, default 0.05.',
              },
              B: {
                type: 'number',
                default: DEFAULT_B,
                description:
                  `Monte-Carlo / parametric-bootstrap replicates for calibrated p-values (default ${DEFAULT_B}). ` +
                  'Set 0 to disable calibration and use asymptotic p-values. ' +
                  'The effective B can be reduced for large samples or many families: see warnings[].reason and calibration.B.',
              },
              mcRefit: {
                type: 'boolean',
                default: true,
                description:
                  'When B > 0 (default true): refit the distribution on every bootstrap replicate (Lilliefors-style calibrated composite p-values). ' +
                  'false keeps the cheaper conservative bootstrap. Ignored when B = 0.',
              },
              budgetMs: {
                type: 'number',
                default: DEFAULT_BUDGET_MS,
                description:
                  `Wall-time budget (ms) for the Monte-Carlo nulls; the engine lowers the effective B to fit it (default ${DEFAULT_BUDGET_MS}). ` +
                  'Pass 0 to disable the budget and keep the requested B exactly — deterministic and reproducible, but slow for large samples/many families.',
              },
              bins: { type: 'number', default: 0, description: 'Histogram bins, 0 = auto.' },
            },
          },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => {
              if (!value || value.ok === false) {
                return [{ type: 'text', text: `DistFit 失败：${value?.error ?? '未知错误'}` }]
              }
              // Text-only on purpose: the DeepSeek "Messages" adapter cannot
              // represent `json` content blocks in tool results, and would throw
              // UNSUPPORTED_CONTENT ("cannot represent user/tool-result content
              // json") before the request leaves DSH. The markdown already
              // carries the report; the full JSON stays available host-side.
              return [{ type: 'text', text: value.markdown }]
            },
          },
          timeoutMs: 180000,
          async execute(args) {
            const alpha = Number(args?.alpha) > 0 && Number(args?.alpha) < 1 ? Number(args.alpha) : DEFAULT_ALPHA
            let parsed = []
            if (Array.isArray(args?.columns) && args.columns.length) {
              parsed = args.columns
                .map((c) => ({ name: String(c?.name ?? ''), values: (c?.values ?? []).map(Number).filter((v) => Number.isFinite(v)) }))
                .filter((c) => c.values.length >= 5)
            } else if (typeof args?.data === 'string') {
              parsed = parseTable(args.data)
            }
            if (!parsed.length) {
              return { ok: false, error: '没有可分析的数据：请提供 data（CSV/TSV 文本）或 columns（[{name, values}]），每列至少 5 个数值。' }
            }
            const wanted = Array.isArray(args?.datasets) && args.datasets.length ? new Set(args.datasets.map(String)) : null
            const datasets = parsed.filter((c) => !wanted || wanted.has(c.name)).map((c) => ({ name: c.name, values: c.values }))
            const distsInput = Array.isArray(args?.dists) && args.dists.length ? args.dists.map(String) : DEFAULT_DISTS
            const known = new Set(familyList().map((d) => d.id))
            const dists = distsInput.filter((id) => known.has(id))
            const testsInput = Array.isArray(args?.tests) && args.tests.length ? args.tests.map(String) : DEFAULT_TESTS
            // B = 0 disables calibration; otherwise default 999 with refit on,
            // matching the engine defaults. The engine may reduce the effective
            // B (time budget) - calibration.B carries the effective value.
            const requestedB =
              args?.B === undefined || args?.B === null ? DEFAULT_B : Math.max(0, Math.floor(Number(args.B) || 0))
            const mcRefit =
              requestedB > 0 && (args?.mcRefit === undefined || args?.mcRefit === null ? true : Boolean(args.mcRefit))
            // budgetMs <= 0 disables the wall-time budget: the requested B is kept
            // exactly, which makes repeated runs deterministic (but slow).
            const budgetRaw = Number(args?.budgetMs)
            const opts = {
              dists: dists.length ? dists : DEFAULT_DISTS,
              tests: testsInput,
              alpha,
              B: requestedB,
              mcRefit,
              bins: Math.max(0, Math.floor(Number(args?.bins) || 0)),
            }
            if (args?.budgetMs !== undefined && args?.budgetMs !== null && Number.isFinite(budgetRaw)) {
              opts.budgetMs = Math.max(0, Math.floor(budgetRaw))
            }
            const result = analyze(datasets, opts)
            const calibration = normalizeCalibration(result.calibration, requestedB, mcRefit, alpha, testsInput)
            const best = {}
            for (const ds of result.datasets) {
              const top = result.ranking.find((r) => r.dataset === ds.name)
              const detail = result.rows.find((r) => r.dataset === ds.name && r.distId === top?.distId)
              best[ds.name] = detail
                ? {
                    distId: detail.distId,
                    distName: detail.distName,
                    params: detail.params,
                    paramsText: detail.paramsText,
                    aic: detail.aic,
                    bic: detail.bic,
                    verdict: detail.verdict ?? verdictOfRow(detail, alpha),
                  }
                : null
            }
            return {
              ok: true,
              alpha,
              families: familyList().length,
              datasets: result.datasets,
              ranking: result.ranking,
              rows: result.rows.map((r) => ({
                dataset: r.dataset,
                distId: r.distId,
                distName: r.distName,
                k: r.k,
                paramsText: r.paramsText,
                aic: r.aic,
                bic: r.bic,
                tests: r.tests,
                verdict: r.verdict ?? verdictOfRow(r, alpha),
                calibration: r.calibration,
              })),
              best,
              warnings: result.warnings,
              calibration,
              requestedB,
              markdown: toMarkdown(result, alpha, calibration, requestedB),
            }
          },
        })
        return () => dispose()
      }, `${NS}: agent tool`)

      scoped.effect(() => {
        const ROUTES = buildRoutes(scoped)
        const disposers = ROUTES.map((route) => scoped.webServer.register(route))
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {}
          }
        }
      }, `${NS}: http routes`)
    })
    return () => {
      try {
        fiber?.dispose?.()
      } catch {}
    }
  }, `${NS}: mount`)
}
