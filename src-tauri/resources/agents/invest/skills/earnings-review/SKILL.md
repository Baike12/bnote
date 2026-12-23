---
name: earnings-review
description: 财务与业绩审查：对比多期财报的营收、利润、现金流与资产质量，识别增长质量与异常项，并列出需要核实的疑点。
---

# 财务与业绩审查

1. `invest_fundamentals` 取最多 16 期（默认 8 期），按时间从新到旧整理。
2. 逐项检查并用 `invest_calc` 算比率/变化（不要心算）：
   - 增长：`revenue_yoy`、`net_profit_yoy` 的方向与加速/减速。
   - 利润质量：`deduct_profit` 与 `net_profit` 的差距（非经常性损益占比）。
   - 现金含量：`op_cashflow / net_profit`；持续显著低于 1 需要追问。
   - 盈利水平：`gross_margin`、`net_margin`、`roe`、`roa` 的趋势。
   - 偿债：`debt_ratio`、`current_ratio`。
3. `invest_events` 与 `invest_docs` 查找业绩预告、分红、监管或经营事件作为解释与佐证。
4. 与 `invest_quote` 的 PE/PB 结合讨论估值是否与增长匹配；没有估值数据就不下估值结论。
5. 数据只覆盖本地库中已导入的报告期；缺失期数和单位（比率是 0–1 小数）要写明。

## 输出

- **业绩趋势**：营收/利润增速与最新报告期（带 `[eN]`）。
- **质量检查**：扣非差异、现金流含量、利润率与 ROE。
- **异常与疑点**：需要下一期报告或公告验证的地方。
- **结论**：基本面改善/走弱/平稳及依据。
