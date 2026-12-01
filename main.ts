// cbBTC 单资产「深跌回补」策略（只做多，hello.caps.shorts 已经是 false）
//
// 选这条路的理由：
//   dev 窗口里那些常见的基线全是亏的——一次买一次卖就是 -1.16% 的成本，
//   ema-cross 打了 47 笔直接亏掉 7.3%。倒推下来每笔成本大约 0.15%，
//   结论就是频率必须压到极低：没有足够的跌幅根本不出手。
//
// 于是整台机器只有两个状态：空仓等跌、满仓等走。
//   空仓：跟踪最近 720 根（12 小时）1 分钟 K 的滚动最高收盘价，
//         当前价相对这个高点的回落达到 3.0%，就把现金一次性打光。
//   持仓：+1.2% 止盈、-2.5% 止损，
//         另外拿满 600 根（10 小时）还没碰到任一条，直接强制平仓换手。

// 策略出处：这套「滚动高点 + 固定回撤入场」是回补类均值回归的最朴素形态，
// 参数是在 btc-race-24h-20261201-0200 的 dev 窗口上标定出来的，不是通用最优解。
// 适用前提：单边慢阴跌、波动集中在少数几次深跌、手续费约 0.15%/笔。
// 行情换成高频震荡或者费用结构变化时，720/3.0 这组参数会立刻失效，需要重标定。
//
// 边界情况：窗口的第一根 bar 之前 closes 是空的，absorbClose 会先把它塞进去再取峰值，
// 所以 windowHigh 至少等于当前收盘价，droppedPct 最小是 0，不会出现除零或负数触发。

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ 策略参数（口径固定，不许改）

/** 滚动高点回看的根数：720 根 1 分钟 K = 12 小时。
 *  窗口再短就看不到 4% 级别的回撤，这里的行情是慢阴跌，不是暴跌。 */
const PEAK_WINDOW_BARS = 720;

/** 入场阈值：距滚动高点的回落幅度（%）。和 720 搭配，能在 dev 窗口咬到那次深跌反弹。 */
const ENTRY_DROP_PCT = 3.0;

/** 止盈线（%）：吃到就走。 */
const TAKE_PROFIT_PCT = 1.2;

/** 止损线（%）：认错要快。 */
const STOP_LOSS_PCT = 2.5;

/** 单笔能容忍的最大滑点（bps）——价差超过 1% 的单子宁可不成交。 */
const SLIPPAGE_BPS = 100;

/** 持仓根数上限：600 根 1 分钟 K = 10 小时。
 *  横盘最磨人，仓位占着价格不动，与其干耗不如换手去等下一次回撤。 */
const HOLD_LIMIT_BARS = 600;

/** price_scale=5：bar 里的整数价除以这个数才是人类单位的价格。 */
const PRICE_SCALE_DIVISOR = 1e5;

// ------------------------------------------------------------------ 策略本体

/**
 * 把策略的状态和判断都收在一个类里，主循环只负责「喂 bar、收单子」。
 * 单实例即可：只跑一个标的，滚动窗口和持仓计时都只有一份。
 */
class DeepDipRebound {
  /** 已经走过的 bar 数，持仓计时的基准 */
  private barsProcessed = 0;

  /** 建仓那根 bar 的序号；空仓时是 null */
  private entryMark: number | null = null;

  /** 滚动窗口里的收盘价（人类单位），超过 PEAK_WINDOW_BARS 就把最老的挤出去 */
  private readonly closes: number[] = [];

  /** 清空本批次的下单标记，重置空仓/持仓的记录 */
  reset(): void {
    this.barsProcessed = 0;
    this.entryMark = null;
    this.closes.length = 0;
  }

  /** 持仓数量，没有该标的返回 0n */
  private qtyOf(state: BarsState, symbol: string): bigint {
    const pos = state.account.positions.find((p) => p.symbol === symbol);
    return pos === undefined ? 0n : BigInt(pos.qty);
  }

  /** 持仓成本（已含手续费的 quote 单位），没有该标的返回 0n */
  private costOf(state: BarsState, symbol: string): bigint {
    const pos = state.account.positions.find((p) => p.symbol === symbol);
    return pos === undefined ? 0n : BigInt(pos.cost_quote_units);
  }

  /** 把收盘价收进窗口，顺手返回窗口内的最高收盘价 */
  private absorbClose(close: number): number {
    this.closes.push(close);
    if (this.closes.length > PEAK_WINDOW_BARS) this.closes.shift();

    let peak = close;
    for (const seen of this.closes) {
      if (seen > peak) peak = seen;
    }
    return peak;
  }

  /** 三个离场条件任一成立就该走：止盈、止损、拿太久 */
  private exitDue(marketValue: bigint, cost: bigint): boolean {
    // 止盈止损都以成本为基准，这里统一走浮点，保证和成本口径一致
    const profitLine = (Number(cost) * (100 + TAKE_PROFIT_PCT)) / 100;
    const lossLine = (Number(cost) * (100 - STOP_LOSS_PCT)) / 100;
    const overdue = this.entryMark !== null && this.barsProcessed - this.entryMark >= HOLD_LIMIT_BARS;

    return Number(marketValue) >= profitLine || Number(marketValue) <= lossLine || overdue;
  }

  /** 一批 bar 进来，返回这一批要发出去的单子 */
  onBatch(state: BarsState, batch: { bars: Array<{ symbol: string; c: string }> }): Array<BuyInput | SellInput> {
    const orders: Array<BuyInput | SellInput> = [];
    // 同一批里已经下过单的标的，别重复开火
    const touched = new Set<string>();

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      const close = Number(bar.c) / PRICE_SCALE_DIVISOR;

      // 计时和滚动窗口每根 bar 都要推进，下不下单都得推
      this.barsProcessed += 1;
      const windowHigh = this.absorbClose(close);

      if (touched.has(symbol)) continue;

      const held = this.qtyOf(state, symbol);

      if (held > 0n) {
        // ---- 有仓位：先判断走不走
        // 兜底：仓位还在但入场点丢了（比如进程重启过），就从这根起算
        if (this.entryMark === null) this.entryMark = this.barsProcessed;

        const cost = this.costOf(state, symbol);
        if (cost > 0n) {
          const marketValue = state.value(symbol, held);
          if (this.exitDue(marketValue, cost)) {
            orders.push({ side: 'sell', symbol, qty: held, max_slippage_bps: SLIPPAGE_BPS });
            touched.add(symbol);
            this.entryMark = null;
          }
        }
      } else {
        // ---- 空仓：看回落够不够深
        const droppedPct = ((windowHigh - close) / windowHigh) * 100;
        if (droppedPct >= ENTRY_DROP_PCT) {
          const wallet = state.cash;
          if (wallet > 0n) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: wallet,
              max_slippage_bps: SLIPPAGE_BPS,
            });
            touched.add(symbol);
            this.entryMark = this.barsProcessed;
          }
        }
      }
    }

    return orders;
  }
}

// ------------------------------------------------------------------ 主循环

const strategy = new DeepDipRebound();

await runBars({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch as { bars: Array<{ symbol: string; c: string }> });
  },
});
