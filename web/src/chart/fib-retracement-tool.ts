import type { DrawingLevel } from '@tradecanvas/commons';
import { FibRetracementTool } from '@tradecanvas/core';

export const DEFAULT_FIB_RETRACEMENT_LEVELS: readonly DrawingLevel[] = [
  { value: 0, visible: true, color: '#787b86' },
  { value: 0.236, visible: false, color: '#e8505b' },
  { value: 0.382, visible: false, color: '#d97a0e' },
  { value: 0.5, visible: true, color: '#1a9a6a' },
  { value: 0.618, visible: true, color: '#0e93a3' },
  { value: 0.66, visible: true, color: '#2f7fd8' },
  { value: 0.786, visible: false, color: '#5b6cf0' },
  { value: 1, visible: true, color: '#787b86' },
  { value: 1.272, visible: false, color: '#b25ad1' },
  { value: 1.414, visible: false, color: '#d6487f' },
  { value: 1.618, visible: false, color: '#2f7fd8' },
  { value: 2.618, visible: false, color: '#e8505b' },
  { value: 3.618, visible: false, color: '#b25ad1' },
  { value: 4.236, visible: false, color: '#d6487f' },
];

export class CustomFibRetracementTool extends FibRetracementTool {
  constructor() {
    super();
    const baseLevels = this.descriptor.options?.levels;
    if (baseLevels && baseLevels.kind === 'levels') {
      this.descriptor = {
        ...this.descriptor,
        options: {
          ...this.descriptor.options,
          levels: {
            ...baseLevels,
            default: DEFAULT_FIB_RETRACEMENT_LEVELS.map((level) => ({ ...level })),
          },
        },
      };
    }
  }
}
