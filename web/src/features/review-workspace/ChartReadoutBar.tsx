import { memo } from 'react';
import type { ReadoutInfo } from '@/chart/candlestick-readout';
import { formatChartTime } from '@/chart/chart-time';
import {
  TIMEFRAME_DISPLAY_MAP,
  type ReviewTimeframe,
} from '@/domain/timeframe';

type Props = {
  symbol: string;
  timeframe: ReviewTimeframe;
  readout: ReadoutInfo | null;
  showVolume?: boolean;
};

export const ChartReadoutBar = memo(function ChartReadoutBar({
  symbol,
  timeframe,
  readout,
  showVolume = true,
}: Props) {
  const toneClass = readout ? (readout.isUp ? 'is-up' : 'is-down') : '';

  return (
    <div className="chart-readout-bar">
      <div className="chart-readout-symbol">
        <span>{symbol}</span>
        <span className="chart-readout-tf">{TIMEFRAME_DISPLAY_MAP[timeframe]}</span>
      </div>

      {readout ? (
        <>
          <div className="chart-readout-time">
            {formatChartTime(readout.candle!.timestampMs, timeframe)}
          </div>
          <div className="chart-readout-ohlc">
            <span><em className="chart-readout-key">O</em> <strong className={toneClass}>{readout.formattedOpen}</strong></span>
            <span><em className="chart-readout-key">H</em> <strong className={toneClass}>{readout.formattedHigh}</strong></span>
            <span><em className="chart-readout-key">L</em> <strong className={toneClass}>{readout.formattedLow}</strong></span>
            <span><em className="chart-readout-key">C</em> <strong className={toneClass}>{readout.formattedClose}</strong></span>
            <span className={`chart-readout-change ${toneClass}`}>{readout.formattedChange}</span>
          </div>
          {showVolume && (
            <div className="chart-readout-vol">
              <em className="chart-readout-key">Vol:</em> <span>{readout.formattedVolume}</span>
            </div>
          )}
        </>
      ) : (
        <div className="chart-readout-empty">暂无 K 线数据</div>
      )}
    </div>
  );
});
