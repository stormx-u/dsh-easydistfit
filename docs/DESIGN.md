# DistFit 设计说明

这份文档描述插件的内部分层与接口约定，方便二次开发；使用与功能说明见 [README](../README.md)。

## 1. 总体结构

一个 DSH 插件由两个半边组成，共用同一份纯 JS 统计引擎：

```
src/engine/        纯 JS 引擎（无 DOM、无 Node 内置模块），浏览器与 Host 共用
src/host/          Host 半边（ESM，Node 进程内直接加载）：工具 + HTTP 路由 + AI 调用
src/client/        浏览器半边（React，无 JSX 运行时依赖）：侧栏面板 + 图表 + 导出
lib/client.js      构建产物：esbuild 把 src/client 打成一个 CJS 工厂，外面套 DSH 的
                   window.__ModuleLoader__ 外壳，由 lib/client.js 直接提供
```

`package.json` 的 `exports`：

- `"."` → `src/host/index.js`（Host 半边入口，导出 `apply(ctx)`）
- `"./client"` → `lib/client.js`（浏览器半边，由 web 服务以 `/plugins/<id>/client.js` 提供）

`dsh.client.inject` 声明浏览器半边依赖的 DSH 客户端服务；Host 半边用 `ctx.inject([...], cb)` 惰性拿服务（`tools`、`webServer`、`llm`、`agentDefaultModel`）。两者都必须在 `ctx.effect(...)` 里注册可撤销的副作用，因为插件可能被热停用。

## 2. 引擎契约 `src/engine/**`

约束：只能使用 `Math`、TypedArray 与普通对象——同一份代码要能在浏览器、Host 进程、`node scripts/*.mjs` 三种环境跑；禁止 `fs` / `window` / `Buffer` / `require` / `process`。零第三方依赖（不依赖 scipy，特殊函数自己实现）。

### 2.1 分布注册表

`distributions.js` 的 `DISTS` 是数组，每项：

```js
{
  id, name,            // 'normal' / '正态分布'
  group,               // '位置-尺度型' | '正偏寿命型' | '极值型' | '有界与其他'
  k,                   // 参数个数
  support,             // 'real' | 'positive' | 'bounded'
  paramNames,          // 参数中文名，用于参数文本
  params,              // [{name, symbol, scale}] 估计与初值元数据
  fit(xs, opts),       // 极大似然
  pdf(x, p), cdf(x, p), quantile(q, p),
  supportOf(p),        // 有界分布的支撑
  describe(p),         // 中文参数文本，如 'μ 位置=20.53, σ 尺度=2.972'
}
```

新增分布族只需往 `DISTS` 加一项并补 `special.js` 需要的基础函数；引擎、表格、图例、AI 摘要、导出都会自动带上。

### 2.2 `analyze(table, options, log?)`

```js
analyze(
  { columns: [{ name, values }] },
  { dists: ['normal', ...], tests: ['ks','ad','cvm','chi2'], alpha: 0.05,
    B: 999, mcRefit: true, budgetMs: 2500, bins: 0,
    seed: 20260101, maxDists: 12, gridSize: 240 },
)
```

返回：

```js
{
  datasets: [{ name, n, values, stats, quantiles, histogram, optimal, ... }],
  rows: [{
    dataset, distId, distName, k, params, paramsText, loglik, aic, bic,
    tests: {
      ks: { stat, p, crit, pass, method: 'mc'|'asymptotic'|'none',
            calibrated, decision: 'reject'|'noreject'|'undecided', bias?,
            classicP: number|null,          // 经典（参数已知）p，仅供对照
            classicBasis: string },         // 口径标签，如 'kolmogorov-asymptotic'
      // ad / cvm / chi2 同形（chi2 另有 df）；没算出的检验字段缺省
    },
    calibration: { method: 'mc'|'asymptotic', B, refit, alpha, tests, refitFails },
    verdict: '拒绝' | '不拒绝' | '部分拒绝' | '无法判定' | '—',
  }],
  ranking:   [{ dataset, distId, aic, deltaAic, weight, rank }], // UI / 工具层再补 verdict
  curves:    [{ dataset, distId, points: [{x, y}] }],
  pp, qq,    // 概率图点集 {dataset, distId, points:[{theoretical, empirical}]}
  quantiles, // 分位数表
  optimal,   // 每个数据集的最优分布
  warnings,
  calibration: { method: 'mc'|'asymptotic'|'mixed', B, targetB, refit, alpha, tests, budgetMs },
}
```

**为什么要校准**：拟合优度检验在这里是复合假设（参数由同一份数据估计）。旧默认的渐近 p 值中，K-S 用 Stephens 的简单零假设修正、CvM 用 Csörgő–Faraway 的简单零分布、A-D 的 D'Agostino–Stephens 公式只对正态族成立、χ² 只是近似——结果是 K-S/CvM 几乎永不拒绝，A-D 对多数族严重误拒。因此默认 `B=999, mcRefit=true`：从拟合分布重抽样、每轮重新拟合参数，用 MC 零分布的分位数算 p 值（Lilliefors 式校准）。

**判定口径**（面板、工具、AI 提示词统一）：

- `calibrated=true`（MC）：`p<α` → `reject`；`p≥α` → `noreject`（「不拒绝」）。
- `calibrated=false`（渐近，`B=0`）：K-S/CvM 偏保守，只允许 `reject`（`p<α`）或 `undecided`（`p≥α`）；A-D 只有 `distId==='normal'` 时算校准，其余族 `undecided`；χ² 恒 `undecided`。禁止使用「接受」。
- 行结论由 `verdictOf(row.tests)` 聚合：全部已校准且无 reject → 不拒绝；≥1 reject 且无已校准通过项 → 拒绝；reject 与不拒绝混合 → 部分拒绝；全渐近 → 无法判定；无检验 → `—`。
- **有效 B**：`budgetMs`（默认 2500）在数据集内分配；每族先用 warm-up 小批次（`min(8, max(3, ⌊B/100⌋))` 档、不设上限）实测「每档重拟合成本」，再取 `commonB = clamp(⌊数据集预算 / Σ每档成本⌋, 99, B)`，**同一数据集内所有族统一 B**（p 值分辨率可比）。`out.calibration.B` 是全部行有效 B 的最小值（最弱口径），`targetB` 是请求值；降档原因写 `warnings[].reason`（如 `budget`），输出必须显示实际生效 B。默认预算下有效 B 由实测成本决定，同一数据两次运行可能略有差异（p 值随之微动）；需要严格复现时把 `budgetMs` 设为 0（关闭预算，B 固定，但大样本/多族会明显变慢），面板对应「严格复现（关闭耗时预算）」开关，工具对应 `budgetMs: 0`。
- **经典 p 对照**：每个检验另报 `classicP`/`classicBasis`——经典（参数已知）口径的 p 值，用于与 scipy/MATLAB 逐格对照：K-S 纯 Kolmogorov 渐近（= MATLAB `kstest`；scipy 小样本用精确分布）、CvM Csörgő–Faraway 简单零分布（= scipy `cramervonmises`）、A-D 仅 `distId==='normal'` 给出（D'Agostino–Stephens，MATLAB `adtest` 同理）、χ² 由本插件等概率箱算出的 Pearson 近似（MATLAB `chi2gof` 默认等宽箱，数值通常不同）。`classicP` **只展示、不参与 `decision`/`verdict`**；Markdown 单元格写作 `p (经典)`，面板在 p 下方灰色小字显示，AI 提示词要求模型说明其为对照值。
- **多重检验**：同族同时做 3~4 个检验，`α=0.05` 下族级误判率约 10~15%；「不拒绝」≠ 该分布正确，结论要结合 AIC/ΔAIC 与 P-P 图。

引擎不做任何渲染，图表所需的曲线网格由 `gridSize` 决定；超过 `maxDists` 的族会跳过并写警告。

`rows[].mean` / `rows[].sd` 是**拟合分布自身**的均值与标准差：`src/engine/moments.js` 的 `analyticMoments()` 为除 Cauchy 外全部族给出闭式解（GEV / GPD 在 ξ ≥ 1 / ξ ≥ 1/2 时矩不存在，返回 `null`）；`src/engine/stats.js` 的 `quantileMoments()` 以正态概率代换 `u = Φ(z)` 做数值积分（带 T 与 T/2 的收敛检查），作为无闭式族的通用兜底。两者由 `scripts/moments-test.mjs` 对 scipy 参考值与数值积分互相校验。

## 3. Host 半边 `src/host/**`

### 3.1 工具

`distfit_fit`：接收 CSV/TSV 文本或 `{name, values}[]`、列名与分布子集，返回排名表、最优分布、Markdown 摘要；`output.render` 给对话渲染文本。工具在 `ctx.effect(() => ctx.tools.register(def), 'distfit tool')` 里注册。

默认值与引擎一致：`tests=['ks','ad','cvm','chi2']`、`alpha=0.05`、`B=999`、`mcRefit=true`（`B=0` 关闭校准改用渐近 p 值）、`budgetMs=2500`（设为 0 关闭耗时预算，固定 B 以便严格复现）。输出里 `rows[].tests[id].method` 标明 `mc`/`asymptotic`，`rows[].verdict` 与顶层 `calibration` 给出口径和**实际生效 B**（`targetB` 是请求值，大样本/多族时按耗时预算降档，原因在 `warnings[].reason`）；Markdown 表头固定含 K-S / A-D / CvM / χ² 四个 p 值列与结论列，并附「不拒绝 ≠ 该分布正确」与多重检验提示。

### 3.2 HTTP 路由

路由必须注册在 `/api/` 前缀下（其它前缀会被连接的信任层直接 400），处理器是 Node 风格 `(req, res)`：

| 路由 | 方法 | 说明 |
|---|---|---|
| `/api/dsh-distfit/health` | GET | `{ok, plugin, families, explain, chartStyle}` |
| `/api/dsh-distfit/families` | GET | 23 个分布族的元数据 |
| `/api/dsh-distfit/explain` | POST | 结果摘要 → AI 解读文本 |
| `/api/dsh-distfit/chart-style` | POST | 自然语言出图要求 → 样式补丁 |

请求体上限 64 KiB，`explain` 120 秒超时；失败一律 200 + `{ok:false, error}`，让前端能显示中文原因。

### 3.3 模型调用

不保存任何密钥：`POST .../explain` 与 `.../chart-style` 都用 DSH 的 `llm` 服务，按「助手当前默认模型」（`agentDefaultModel.currentSelection()`）发起一次短补全，取不到时按 provider 偏好与模型能力（`effort`/`maxTokens`）自动挑一个可用模型。浏览器永远不接触凭据。

- `explain.js`：把统计摘要压缩成结构化摘要（列形态、分位数、直方图、最优分布族与 P-P 偏差、AIC 排名、校准口径与告警），提示词要求四段式输出，第一段专门解释「数据说明了什么」。判定口径与面板统一：`p<α` 拒绝、`p≥α` 不拒绝（≠ 该分布正确）；未校准的渐近检验只能判拒绝/无法判定；全文禁止「接受」；同时说明 `B` 与 `targetB` 的降档、同族 3~4 个检验在 `α=0.05` 下族级误判率约 10~15%。
- `chartStyle.js`：`STYLE_FIELDS` 白名单 + 范围裁剪，模型只能产出样式补丁，不能改数据、不能注入任意 CSS/HTML。

## 4. 浏览器半边 `src/client/**`

### 4.1 注册

`index.jsx` 用 `ctx.slots.register` 注册侧栏图标 `sidebar.panellist`（id `distfit`）与中央面板 `main`（key `distfit`），面板根节点带 `data-distfit-root` 供测试定位。样式全部注入到 `ctx.styles`，颜色走主题变量（`--df-*` 由 `theme` 服务解析，跟随明暗模式）。

### 4.2 图表组件 `ui/charts.jsx`

`HistFitChart`、`CdfChart`、`PpChart`、`QqChart` 统一接受：

```js
{ /* 数据 */ ..., width?, height?, style?: ChartStyle, legendMode?: 'none'|'html'|'svg' }
```

- `ChartStyle` 由 `chartStyle.js` 归一化（字体栈、字号/线宽倍率、配色、灰度、网格、坐标轴 L/box、图例位置与字号、图注标题、柱体透明度/描边、透明背景）。
- 坐标轴边距与刻度数量随字号放大，避免打印大字号时标签被裁掉。
- 图表自身用 `ResizeObserver` 量尺寸，不传 `width/height` 时按容器宽度铺满。
- 图内图例排版集中在 `chartLegend.js`（换行、溢出、绘图区缩进），可回归测试。

### 4.3 导出管线 `ui/chartExport.js`

1. 对话框把图表离屏渲染到 `.df-export-stage`（尺寸 = 目标像素）；
2. `buildExportSvg(svgEl, options)` 把计算后的样式内联进一份独立 SVG（字体、渐变、灰度、背景、网格开关）；
3. 预览直接用这份 SVG 的 data URL —— 预览即导出；
4. PNG/JPG：把 SVG 画到 canvas 按 `scale` 栅格化；PDF：内嵌 2× JPEG 的单页 PDF（手写对象表，无第三方库）。

灰度按 BT.601 亮度换算；暗色主题下导出会自动把浅色文字/参考线换成适合白底的深色。

### 4.4 模板与 AI 样式 `ui/chartStyle.js`、`ui/exportPanel.jsx`

模板是样式补丁（`TEMPLATE_PRESETS`），用户自定义模板存 `localStorage`（`distfit.templates.v1`）。AI 页签把「用途描述 + 当前图表上下文」发给 `.../chart-style`，把返回的 `preset + style` 应用到预览并显示 `notes`。

### 4.5 数据入口 `ui/spreadsheet.js` / `ui/xlsx.js` / `ui/zip.js`

- 顶部按钮、拖放、编辑弹窗三处都走同一个 `readSpreadsheetFile(file)`；接受 `.xlsx` / `.xlsm` / `.csv` / `.tsv` / `.txt`，旧 `.xls` 直接提示「另存为 .xlsx」。
- `zip.js` 自解析 ZIP 中央目录（`DecompressionStream('deflate-raw')`），不引第三方库；`xlsx.js` 只读 `xl/workbook.xml`、`_rels`、`sharedStrings.xml`、`styles.xml`，日期按 numFmt 识别后转 ISO 文本且不参与拟合。
- 多工作表按「数值单元格数量 + 表名/表头加分」挑一张；被选中的表名、工作表总数、日期单元格数、截断与公式错误等告警一起回传，面板顶部 `.df-import-note` 说明用了哪张表、哪几列。
- 限制：单条目 64 MiB、50000 行 × 512 列，超出截断并告警。

## 5. 测试

```bash
npm test              # 引擎、端到端统计、矩、Host 工具、AI 摘要、.xlsx 解析、图表导出、图例、样式、客户端包冒烟、面板导入
npm run test:chart    # 只跑导出（灰度、文件名、PDF 结构）
npm run test:host     # 只跑 Host 工具与路由（伪造 Context）
npm run test:xlsx     # 只跑表格解析（ZIP / 日期 / 编码 / 工作表挑选）
npm run test:ui       # jsdom 里渲染构建产物，驱动隐藏的 file input 走一遍导入
```

所有测试都是 `node scripts/*.mjs` 形式的纯 Node 脚本，不依赖浏览器或测试框架。

## 6. 开发注意事项

- 改 `src/client/**` 后必须 `node build.mjs`，`lib/client.js` 是构建产物，不要手改。
- esbuild 会把字符串里的中文转成 `\uXXXX` 转义，`grep` 中文字面量在产物里搜不到，属正常现象。
- 插件安装进 profile 时是**复制**到 `.generations/live/<pkg>+<version>/`，不是软链；改完要重新构建并重装（或用 `dsh plugin --profile web add link:<path>` 链接安装，便于边改边看）。
- Host 半边在进程启动时加载：**改了 `src/host/**` 需要重启 DSH**；只改客户端刷新页面即可。
- 排版与统计约定：报告里所有阈值（α、AIC、ΔAIC ≤ 2）都应显式写出，避免读者把「排名第一」当成「就是它」。检验措辞统一为「拒绝 / 不拒绝 / 部分拒绝 / 无法判定」：只有 MC 校准过的检验可判 `reject`/`noreject`，渐近路径只能「拒绝 / 无法判定」；「不拒绝」≠ 该分布正确，结论须结合 AIC/ΔAIC 与 P-P 图，并提示 4 个检验的多重性问题（`α=0.05` 族级误判约 10~15%）。
