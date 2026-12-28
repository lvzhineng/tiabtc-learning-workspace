import { useCallback, useState, type MutableRefObject, type RefObject } from 'react';
import { captureChartPng } from '@/chart/capture-chart-png';
import { formatChartTime } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import { toast } from '@/ui/feedback/toast';

export interface UseChartCaptureParams {
  chartAreaRef: RefObject<HTMLDivElement | null>;
  hoveredCandleRef: MutableRefObject<Candlestick | null>;
  lastPositionTimeMsRef: MutableRefObject<number | null>;
  visibleCandles: Candlestick[];
  activeSymbol: string;
  activeTimeframe: ReviewTimeframe;
  themeMode: 'dark' | 'light';
  isCfd: boolean;
  effectiveCfdSource: 'exness' | 'gate';
}

export function useChartCapture({
  chartAreaRef,
  hoveredCandleRef,
  lastPositionTimeMsRef,
  visibleCandles,
  activeSymbol,
  activeTimeframe,
  themeMode,
  isCfd,
  effectiveCfdSource,
}: UseChartCaptureParams) {
  const [copyingChart, setCopyingChart] = useState(false);
  const [exportingChart, setExportingChart] = useState(false);

  const copyChart = useCallback(async () => {
    if (!chartAreaRef.current || copyingChart) return;
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      toast.error('当前浏览器不支持复制图片到剪贴板');
      return;
    }
    const chartTimeMs =
      hoveredCandleRef.current?.timestampMs ??
      lastPositionTimeMsRef.current ??
      visibleCandles[visibleCandles.length - 1]?.timestampMs;
    setCopyingChart(true);
    try {
      const png = captureChartPng(chartAreaRef.current, themeMode, {
        symbol: activeSymbol,
        time:
          chartTimeMs === undefined
            ? undefined
            : `北京时间 ${formatChartTime(chartTimeMs, activeTimeframe)}`,
        timeframe: TIMEFRAME_DISPLAY_MAP[activeTimeframe],
        source: isCfd ? (effectiveCfdSource === 'exness' ? 'Exness 原生 (Bid)' : 'Gate CFD') : 'Bybit',
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      toast.success('K 线图已复制到剪贴板');
    } catch (cause) {
      toast.error(
        `复制图表失败: ${cause instanceof Error ? cause.message : '浏览器拒绝了剪贴板操作'}`
      );
    } finally {
      setCopyingChart(false);
    }
  }, [
    activeSymbol,
    activeTimeframe,
    chartAreaRef,
    copyingChart,
    hoveredCandleRef,
    isCfd,
    effectiveCfdSource,
    lastPositionTimeMsRef,
    themeMode,
    visibleCandles,
  ]);

  const exportChart = useCallback(async () => {
    if (!chartAreaRef.current || exportingChart) return;
    const chartTimeMs =
      hoveredCandleRef.current?.timestampMs ??
      lastPositionTimeMsRef.current ??
      visibleCandles[visibleCandles.length - 1]?.timestampMs;
    setExportingChart(true);
    try {
      const png = await captureChartPng(chartAreaRef.current, themeMode, {
        symbol: activeSymbol,
        time:
          chartTimeMs === undefined
            ? undefined
            : `北京时间 ${formatChartTime(chartTimeMs, activeTimeframe)}`,
        timeframe: TIMEFRAME_DISPLAY_MAP[activeTimeframe],
        source: isCfd ? (effectiveCfdSource === 'exness' ? 'Exness 原生 (Bid)' : 'Gate CFD') : 'Bybit 永续',
      });
      const url = URL.createObjectURL(png);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${isCfd ? (effectiveCfdSource === 'exness' ? 'Exness-Bid' : 'Gate-CFD') : 'Bybit'}-${activeSymbol}-${TIMEFRAME_DISPLAY_MAP[activeTimeframe]}-${Date.now()}.png`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success('图表图片已导出');
    } catch (cause) {
      toast.error(
        `导出图片失败: ${cause instanceof Error ? cause.message : '图片生成失败'}`
      );
    } finally {
      setExportingChart(false);
    }
  }, [
    activeSymbol,
    activeTimeframe,
    chartAreaRef,
    exportingChart,
    hoveredCandleRef,
    isCfd,
    effectiveCfdSource,
    lastPositionTimeMsRef,
    themeMode,
    visibleCandles,
  ]);

  return { copyingChart, exportingChart, copyChart, exportChart };
}
