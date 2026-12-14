import {
  IndicatorBase, type DataSeries, type IndicatorConfig, type IndicatorOutput,
} from '@tradecanvas/chart';

// TradeCanvas's standard EMA starts at the first full SMA. Review sessions
// instead start at the first close or at the EMA of the previous session.
class ReviewEma extends IndicatorBase {
  descriptor = {
    id: 'review-ema', name: '复盘 EMA', placement: 'overlay' as const,
    defaultConfig: { period: 20, seed: '' },
    plots: [{ key: 'value', title: 'EMA', color: 0 }],
  };

  calculate(data: DataSeries, config: IndicatorConfig): IndicatorOutput {
    return this.compute(data, config, { values: new Map(), series: [] }, 0);
  }

  update(data: DataSeries, config: IndicatorConfig, previous: IndicatorOutput, from: number) {
    return this.canResume(data, previous, from) ? this.compute(data, config, previous, from) : null;
  }

  private compute(data: DataSeries, config: IndicatorConfig, out: IndicatorOutput, from: number) {
    const alpha = 2 / (Number(config.params.period) + 1);
    let value = from ? out.series?.[from - 1]?.value :
      typeof config.params.seed === 'number' ? config.params.seed : undefined;
    for (let i = from; i < data.length; i++) {
      value = value == null ? data[i].close : value + alpha * (data[i].close - value);
      this.writePoint(out, data, i, { value });
    }
    return out;
  }
}

export const reviewEma = new ReviewEma();
