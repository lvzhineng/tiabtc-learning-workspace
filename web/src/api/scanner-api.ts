import { requestJson } from './http';

export type ScannerTimeframe = '60' | '240' | 'D';
export type ScannerPatternType =
  | 'trend_continuation'
  | 'key_level_reversal'
  | 'post_reaction_pullback';
export type ScannerStage = 'confirmed' | 'pre_alert';
export type ScannerDirection = 'long' | 'short';

export type ScannerReferenceLevel = {
  label: string;
  price: number;
  color?: string;
};

export type ScannerSignal = {
  id: string;
  symbol: string;
  timeframe: ScannerTimeframe;
  timeframeLabel: string;
  patternType: ScannerPatternType;
  patternLabel: string;
  stage: ScannerStage;
  stageLabel: string;
  direction: ScannerDirection;
  signalTimeMs: number;
  keyLevel: number;
  anchorTimeMs: number;
  sweepExtreme: number | null;
  score: number;
  summary: string;
  details: {
    atr?: number;
    quoteVolume?: number;
    barsAgo?: number;
    distanceAtr?: number;
    referenceLevels?: ScannerReferenceLevel[];
  };
  createdAt: string;
};

export type ScannerProgress = {
  running: boolean;
  triggerType: string | null;
  activeTimeframes: string[];
  completed: number;
  total: number;
  currentSymbol: string;
  startedAt: string | null;
  lastError: string | null;
};

export type ScannerLastRunSummary = {
  runId: number;
  triggerType: string;
  finishedAt: string | null;
  universeSize: number;
  errorMessage: string | null;
};

export type ScannerState = {
  autoEnabled: boolean;
  offlineMode: boolean;
  universeLimit: number;
  universeCount: number;
  timeframes: ScannerTimeframe[];
  progress: ScannerProgress;
  lastScanByTimeframe: Record<string, ScannerLastRunSummary | null>;
  nextCloseTimesMs: Record<string, number>;
  signals: ScannerSignal[];
};

export async function fetchScannerState(): Promise<ScannerState> {
  return requestJson<ScannerState>('/api/scanner/state');
}

export async function triggerScannerRun(options?: {
  timeframes?: ScannerTimeframe[];
  forceRefreshUniverse?: boolean;
}): Promise<ScannerState> {
  return requestJson<ScannerState>('/api/scanner/run', {
    method: 'POST',
    body: JSON.stringify({
      timeframes: options?.timeframes,
      forceRefreshUniverse: Boolean(options?.forceRefreshUniverse),
    }),
  });
}

export async function updateScannerConfig(autoEnabled: boolean): Promise<ScannerState> {
  return requestJson<ScannerState>('/api/scanner/config', {
    method: 'PUT',
    body: JSON.stringify({ autoEnabled }),
  });
}
