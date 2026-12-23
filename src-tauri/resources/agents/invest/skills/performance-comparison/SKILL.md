---
name: performance-comparison
description: 相对表现对比：把标的与板块指数或指定基准在共同交易日上比较收益、波动、回撤、beta 与超额收益，并说明样本限制。
---

# 相对表现对比

1. 确定基准：
   - 默认用 `invest_returns_risk` 的自动基准（所属板块指数），先看 `benchmark` 与 `relative` 是否非空。
   - 需要对比其他标的或板块时传 `benchmark: "stock:<代码>"` 或 `"sector:<代码>"`。
   - 查同板块成员用 `invest_instruments` 的 `sector` 参数，再挑可比公司。
2. 读取 `risk` 与 `relative`：
   - 绝对表现：`total_return_pct`、`annualized_return_pct`、`max_drawdown`。
   - 相对表现：`beta`、`beta_se`、`correlation`、`r_squared`、`alpha_pct`、`tracking_error_pct`、`information_ratio`。
   - 分窗口超额：`excess`（1 week、1 month、3 months、6 months、year to date、1 year）。
3. 样本与口径：`relative.returns` 少于 60 时不会计算；notes 提示风险无风险利率为 0 时 alpha 是相对 beta 解释的超额收益。
4. 多标的对比时，各自调用工具，不要用不同窗口的数据直接排名；统一 `sessions` 与基准。

## 输出

- **对比表**：标的/基准 | 区间收益 | 年化波动 | 最大回撤 | beta | 超额收益（带 `[eN]`）。
- **相对强弱结论**：跑赢/跑输/同步，以及主要由 beta 还是 alpha 驱动。
- **样本限制**：共同交易日数、基准是否自动选择、缺失数据。
