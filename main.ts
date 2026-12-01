// 低频回撤反弹策略（单资产 cbBTC）
// 思路：只做多（规则 shorts:false），大部分时间空仓。
//  - 价格从近 LOOKBACK 根的滚动高点回落 >= DRAWDOWN_PCT% 时，用全部现金买入
//  - 持仓后：涨到 +PROFIT_PCT% 止盈，跌破 -STOP_PCT% 止损
//  - 其余时间不动，避免被高频手续费磨死
// 依据：dev 窗口 1440 根里，所有现成基线都亏（买卖 1 笔即 -1.16%），
//       47 笔交易的 ema-cross 亏 7.3%，说明成本在 0.15%/笔量级，必须极低频。

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** 滚动窗口长度（12 小时 = 720 根 1 分钟 K） */
const LOOKBACK_BARS = 720;
/** 从滚动高点回落的触发阈值（百分比）。实测：240 根窗口看不到 4% 回撤，行情是缓慢阴跌，
 *  所以窗口拉长到 720，阈值降到 3%，才能在 dev 窗口里抓到那一次深跌后的反弹。 */
const DRAWDOWN_PCT = 3.0;
/** 止盈（百分比） */
const PROFIT_PCT = 1.2;
/** 止损（百分比） */
const STOP_PCT = 2.5;
/** 允许滑点上限（bps），1% 之外不追 */
const MAX_SLIPPAGE_BPS = 100;
/** 持仓超时保护：买入后超过这么多根 1 分钟 K（600 根 = 10 小时）还没等到止盈止损就强制平掉。
 *  加它是因为横盘最磨人——钱被占着又涨不动，干耗着不赚，不如换手去等下一次回撤。 */
const MAX_HOLD_BARS = 600;

/** 全局 bar 序号，用于给持仓计时 */
let barIndex = 0;
/** 当前持仓的入场 bar 序号；空仓时为 null */
let entryBar: number | null = null;

const closes: number[] = [];

/** 当前持仓数量（没有持仓返回 0n） */
function heldQty(state: BarsState, symbol: string): bigint {
  const p = state.account.positions.find((x) => x.symbol === symbol);
  return p === undefined ? 0n : BigInt(p.qty);
}

/** 当前持仓的买入成本（quote 单位） */
function heldCost(state: BarsState, symbol: string): bigint {
  const p = state.account.positions.find((x) => x.symbol === symbol);
  return p === undefined ? 0n : BigInt(p.cost_quote_units);
}

await runBars({
  onBatch(state, batch) {
    const orders: Array<BuyInput | SellInput> = [];
    // 本批次内已卖出/买入过的标的，避免同一批次重复下单
    const touched = new Set<string>();

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      // bar.c 是 price_scale=5 的整数，换算成人类价格方便比较
      const close = Number(bar.c) / 1e5;
      barIndex += 1;
      closes.push(close);
      if (closes.length > LOOKBACK_BARS) closes.shift();

      if (touched.has(symbol)) continue;

      // 滚动高点：窗口内最高收盘价
      let peak = close;
      for (const c of closes) if (c > peak) peak = c;

      const qty = heldQty(state, symbol);
      if (qty > 0n) {
        // 兜底：持仓但没记入场点（例如中途重启），从当前 bar 重新开始计时
        if (entryBar === null) entryBar = barIndex;
        const cost = heldCost(state, symbol);
        if (cost > 0n) {
          const value = state.value(symbol, qty);
          // 用整数交叉相乘比较，避免浮点误差：value/cost >= 1+PROFIT_PCT%
          const profitTarget = Number(cost) * (100 + PROFIT_PCT) / 100;
          const stopTarget = Number(cost) * (100 - STOP_PCT) / 100;
          // 超时也走同一个卖出分支：横盘超过 MAX_HOLD_BARS 根就认了，别死等
          const timedOut = barIndex - entryBar >= MAX_HOLD_BARS;
          if (Number(value) >= profitTarget || Number(value) <= stopTarget || timedOut) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            touched.add(symbol);
            entryBar = null;
          }
        }
      } else {
        const drawdown = ((peak - close) / peak) * 100;
        if (drawdown >= DRAWDOWN_PCT) {
          const cash = state.cash;
          if (cash > 0n) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: cash,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            touched.add(symbol);
            entryBar = barIndex;
          }
        }
      }
    }
    return orders;
  },
});
