import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type { SimOverlayPosition } from '@/features/sim-trading/sim-types';

export function clampPrecision(precision: number): number {
  if (!Number.isFinite(precision)) return 2;
  return Math.min(10, Math.max(0, Math.round(precision)));
}

export function roundPrice(price: number, precision: number): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  const digits = clampPrecision(precision);
  const factor = 10 ** digits;
  const rounded = Math.round(price * factor) / factor;
  if (rounded > 0 && Number.isFinite(rounded)) return rounded;
  return Number(price.toPrecision(6));
}

export function formatSignedUsdt(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const sign = value > 0.0005 ? '+' : value < -0.0005 ? '-' : '';
  const digits = abs >= 1000 ? 1 : 2;
  const text = abs.toFixed(digits).replace(/\.?0+$/, '');
  return `${sign}${text || '0'} U`;
}

export function computePositionNetPnlAt(
  pos: SimOverlayPosition,
  targetPrice: number,
  feeTaker: number
): number {
  const gross =
    pos.side === 'LONG'
      ? (targetPrice - pos.entryPrice) * pos.quantity
      : (pos.entryPrice - targetPrice) * pos.quantity;
  const closeFee = targetPrice * pos.quantity * Math.max(0, feeTaker);
  // pos.realizedPnl starts at -openFee and accumulates any prior partial close net PnL.
  return pos.realizedPnl + gross - closeFee;
}

export function stopCanvasPointer(event: ReactPointerEvent | ReactMouseEvent) {
  event.stopPropagation();
}

export function stopCanvasDblClick(event: ReactMouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}
