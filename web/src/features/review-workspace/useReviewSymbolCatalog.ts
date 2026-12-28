import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addCustomSymbol,
  fetchSymbols,
  type PerpetualSymbolSearchItem,
} from '@/api/market-api';
import { CFD_SYMBOLS, fetchCfdCatalog, type CfdSymbol } from '@/api/cfd-api';
import type { TradeSetupLink } from './trade-setup-link';

export interface UseReviewSymbolCatalogParams {
  market: 'perpetual' | 'cfd';
  activeSymbol: string;
  tradeSetup?: TradeSetupLink | null;
}

export function useReviewSymbolCatalog({
  market,
  activeSymbol,
  tradeSetup,
}: UseReviewSymbolCatalogParams) {
  const isCfd = market === 'cfd';
  const [symbols, setSymbols] = useState<string[]>(
    isCfd ? CFD_SYMBOLS.map((item) => item.symbol) : ['BTCUSDT']
  );
  const [cfdSymbols, setCfdSymbols] = useState<CfdSymbol[]>(CFD_SYMBOLS);
  const [exnessConfigured, setExnessConfigured] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(isCfd);
  const [catalogWarning, setCatalogWarning] = useState<string | null>(null);
  const [catalogTrusted, setCatalogTrusted] = useState(false);
  const [catalogRefresh, setCatalogRefresh] = useState(0);

  // A fresh Gate backend registers dynamic symbols when the directory arrives.
  const waitingForSetupCatalog = Boolean(
    isCfd &&
      tradeSetup &&
      (catalogLoading || catalogTrusted) &&
      !symbols.includes(tradeSetup.symbol)
  );
  const [linkedPerpetualSymbol] = useState(() =>
    isCfd ? undefined : tradeSetup?.symbol
  );

  useEffect(() => {
    let cancelled = false;
    setCatalogLoading(true);
    if (isCfd) {
      void fetchCfdCatalog(catalogRefresh > 0)
        .then((catalog) => {
          if (cancelled) return;
          setCfdSymbols(catalog.symbols);
          setExnessConfigured(catalog.exnessConfigured);
          setSymbols(catalog.symbols.map((item) => item.symbol));
          setCatalogWarning(catalog.warning);
          setCatalogTrusted(!catalog.stale && !catalog.warning);
        })
        .catch((cause: unknown) => {
          if (!cancelled) {
            setCatalogTrusted(false);
            setCatalogWarning(
              cause instanceof Error
                ? cause.message
                : '品种目录加载失败，使用已有目录'
            );
          }
        })
        .finally(() => {
          if (!cancelled) setCatalogLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }
    void fetchSymbols()
      .then((list) => {
        if (cancelled) return;
        if (list.length > 0) {
          setSymbols(list);
          setCatalogTrusted(true);
        }
      })
      .catch((err) => {
        if (!cancelled) setCatalogTrusted(false);
        console.warn('拉取 Symbol 列表失败:', err);
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isCfd, catalogRefresh]);

  const refreshCatalog = useCallback(() => {
    setCatalogRefresh((value) => value + 1);
  }, []);

  const ensureSymbolAdded = useCallback(
    async (item: PerpetualSymbolSearchItem) => {
      const alreadyAdded = item.added || symbols.includes(item.symbol);
      const selectedSymbol = alreadyAdded
        ? item.symbol
        : await addCustomSymbol(item.symbol);
      setSymbols((current) =>
        current.includes(selectedSymbol) ? current : [...current, selectedSymbol]
      );
      return { selectedSymbol, alreadyAdded };
    },
    [symbols]
  );

  const cfdPricePrecision = isCfd
    ? cfdSymbols.find((item) => item.symbol === activeSymbol)?.pricePrecision
    : undefined;

  const pickerSymbols = useMemo(
    () =>
      cfdSymbols.some((item) => item.symbol === activeSymbol)
        ? cfdSymbols
        : [
            ...cfdSymbols,
            {
              symbol: activeSymbol,
              name: activeSymbol,
              categoryId: -1,
              categoryName: '历史品种',
              status: 'unavailable',
              isBase: true,
            },
          ],
    [activeSymbol, cfdSymbols]
  );

  return {
    symbols,
    cfdSymbols,
    exnessConfigured,
    catalogLoading,
    catalogWarning,
    catalogTrusted,
    waitingForSetupCatalog,
    linkedPerpetualSymbol,
    cfdPricePrecision,
    pickerSymbols,
    refreshCatalog,
    ensureSymbolAdded,
  };
}
