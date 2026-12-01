// cbBTC 单资产「深跌回补」策略（全程只做多，规则 shorts:false 已锁死）
//
// 为什么这么设计：
//   dev 窗口里所有现成基线都是亏的——买一次卖一次就是 -1.16%，
//   带 47 笔交易的 ema-cross 亏 7.3%。这说明成本大约在 0.15%/笔，
//   那就必须把交易频率压到极低，只在真正有幅度的地方动手。
//
// 所以整套逻辑只有两个状态：空仓等待、满仓等待离场。
//   空仓时：盯最近 720 根（12 小时）1 分钟 K 的滚动最高收盘价，
//           价格从那个高点回落 3.0% 以上就一次性把现金全砸进去。
//   持仓时：+1.2% 止盈、-2.5% 止损，
//           另外横盘超过 600 根（10 小时）也强制平掉，别让钱一直锁着。

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ 策略参数（不可改动）

/** 滚动高点窗口：720 根 1 分钟 K = 12 小时。窗口短了看不到 4% 级别的回撤，行情是慢阴跌。 */
const LOOKBACK_BARS = 720;

/** 触发买入的回撤阈值（%）。配合 720 的窗口，dev 窗口里正好能咬到那次深跌后的反弹。 */
const DRAWDOWN_PCT = 3.0;

/** 止盈线（%）：吃到就走，不贪。 */
const PROFIT_PCT = 1.2;

/** 止损线（%）：认错要快。 */
const STOP_PCT = 2.5;

/** 单笔允许的最大滑点（bps），超过 1% 的价差不追。 */
const MAX_SLIPPAGE_BPS = 100;

/** 持仓计时上限（根）：600 根 1 分钟 K = 10 小时，到点还没等到止盈止损就强平。
 *  横盘最磨人——仓位占着、价格不动，与其干耗，不如换手去等下一次回撤。 */
const MAX_HOLD_BARS = 600;

// ------------------------------------------------------------------ 运行时状态

/** 已经处理过的 bar 总数，用来给持仓计时 */
let barsSeen = 0;

/** 建仓那根 bar 的序号；空仓时是 null */
let entryBarIndex: number | null = null;

/** 滚动窗口里的收盘价（人类单位），最多 LOOKBACK_BARS 个，满了就挤掉最老的 */
const windowCloses: number[] = [];

// ------------------------------------------------------------------ 小工具

/** 取该标的当前持仓的数量，没有持仓返回 0n */
function qtyOf(state: BarsState, symbol: string): bigint {
  const pos = state.account.positions.find((p) => p.symbol === symbol);
  return pos === undefined ? 0n : BigInt(pos.qty);
}

/** 取该标的当前持仓的成本（含手续费的 quote 单位），没有持仓返回 0n */
function costOf(state: BarsState, symbol: string): bigint {
  const pos = state.account.positions.find((p) => p.symbol === symbol);
  return pos === undefined ? 0n : BigInt(pos.cost_quote_units);
}

/** 把一根收盘价塞进滚动窗口，并返回窗口内最高的收盘价 */
function pushCloseAndPeak(close: number): number {
  windowCloses.push(close);
  if (windowCloses.length > LOOKBACK_BARS) windowCloses.shift();

  let highest = close;
  for (const c of windowCloses) {
    if (c > highest) highest = c;
  }
  return highest;
}

/** 该离场了吗：到了止盈、踩了止损，或者拿太久该换了 */
function shouldExit(value: bigint, cost: bigint): boolean {
  // 止盈/止损线都按成本算，用浮点比较是为了跟成本口径完全一致
  const takeProfitAt = (Number(cost) * (100 + PROFIT_PCT)) / 100;
  const stopLossAt = (Number(cost) * (100 - STOP_PCT)) / 100;
  const heldTooLong = entryBarIndex !== null && barsSeen - entryBarIndex >= MAX_HOLD_BARS;

  return Number(value) >= takeProfitAt || Number(value) <= stopLossAt || heldTooLong;
}

// ------------------------------------------------------------------ 主循环

await runBars({
  onBatch(state, batch) {
    // 这一批要发出去的单子
    const outbox: Array<BuyInput | SellInput> = [];
    // 本批次里已经动过的标的，避免同一批重复下单
    const busy = new Set<string>();

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      // bar.c 是 price_scale=5 的整数，先换成人类看得懂的价格
      const close = Number(bar.c) / 1e5;

      // 计时和窗口对每根 bar 都要推进，跟是否下单无关
      barsSeen += 1;
      const windowPeak = pushCloseAndPeak(close);

      if (busy.has(symbol)) continue;

      const qty = qtyOf(state, symbol);

      if (qty > 0n) {
        // ---- 持仓分支：先决定要不要走
        // 兜底：有仓位却丢了入场点（例如进程重启过），就从当前这根重新计时
        if (entryBarIndex === null) entryBarIndex = barsSeen;

        const cost = costOf(state, symbol);
        if (cost > 0n) {
          const marketValue = state.value(symbol, qty);
          if (shouldExit(marketValue, cost)) {
            outbox.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            busy.add(symbol);
            entryBarIndex = null;
          }
        }
      } else {
        // ---- 空仓分支：看回撤够不够深
        const drawdownPct = ((windowPeak - close) / windowPeak) * 100;
        if (drawdownPct >= DRAWDOWN_PCT) {
          const wallet = state.cash;
          if (wallet > 0n) {
            outbox.push({
              side: 'buy',
              symbol,
              notional_quote_units: wallet,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            busy.add(symbol);
            entryBarIndex = barsSeen;
          }
        }
      }
    }

    return outbox;
  },
});
