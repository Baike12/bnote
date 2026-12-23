---
name: risk-assessment
description: 风险评估：从波动、回撤、尾部风险、相对基准与资金/事件面检查下行风险，给出压力情景与证伪条件。
---

# 风险评估

1. `invest_returns_risk`（必要时把 `sessions` 设到 1000 或以上以覆盖更长样本）：
   - 波动：`volatility_pct`、`volatility_20d_pct`。
   - 回撤：`max_drawdown` 的深度、峰值、谷值与修复日期。
   - 尾部：`var_95_1d_pct`、`shortfall_95_1d_pct`；样本不足 100 个收益时指标为空，必须说明。
   - 风险调整收益：`sharpe`、`sortino`、`calmar`；样本不足 90 天时年化指标为空。
   - 相对基准：`relative` 的 beta、beta_se、correlation、r_squared、alpha_pct、tracking_error_pct、information_ratio；自动基准是所属板块指数，没有板块日线时 `relative` 为空，可用 `benchmark` 指定 `stock:` 或 `sector:`。
2. 用 `invest_fund_flow` 看主力资金是否持续流出，用 `invest_events` 看负面事件与不确定性。
3. 检查工具 notes：拆股式暴跌、数据来源混杂、样本短于 VaR/ES 门槛（100）或短保门槛（250）都要转述给读者。
4. 构造压力情景：给出触发条件、大致幅度（可用 `invest_calc` 按 ATR 或历史回撤估算）与观察指标。

## 输出

- **主要风险**（按影响排序，带 `[eN]` 数字）。
- **风险来源拆解**：市场/趋势、流动性/资金、事件、财务、数据质量。
- **压力情景**：触发条件与幅度区间。
- **证伪条件**：什么数据出现说明风险判断错误。
- **审查结论**：当前风险等级（低/中/高）与仓位或决策含义（不构成投资建议）。
