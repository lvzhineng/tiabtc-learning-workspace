"""Price-action pattern scanner (V2 high-SNR engine) for Bybit USDT perpetuals.

Detects three core setups aligned with the user's ICT + Signal Bar playbook
across 1h ('60'), 4h ('240'), and 1d ('D') timeframes:
1. trend_continuation: clean directional impulse + EMA alignment -> AR boundary -> sweep + signal bar
2. key_level_reversal: major swing/range high/low -> clear sweep (>= 0.20 ATR) + decisive reclaim
3. post_reaction_pullback: key-level reaction displacement (>= 3.0 ATR) -> narrow pullback retest + signal bar

Also detects intraday 'pre_alert' setups on the unclosed live candle when price
is freshly testing or sweeping a qualifying key level.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Optional, Sequence


SCANNER_TIMEFRAMES = ("60", "240", "D")
TIMEFRAME_LABELS = {"60": "1h", "240": "4h", "D": "1d"}

PATTERN_TREND_CONTINUATION = "trend_continuation"
PATTERN_KEY_LEVEL_REVERSAL = "key_level_reversal"
PATTERN_POST_REACTION_PULLBACK = "post_reaction_pullback"

PATTERN_LABELS = {
    PATTERN_TREND_CONTINUATION: "强趋势延续",
    PATTERN_KEY_LEVEL_REVERSAL: "关键位反转",
    PATTERN_POST_REACTION_PULLBACK: "反应后回调",
}

STAGE_CONFIRMED = "confirmed"
STAGE_PRE_ALERT = "pre_alert"

STAGE_LABELS = {
    STAGE_CONFIRMED: "已收盘确认",
    STAGE_PRE_ALERT: "盘中提前预警",
}

MIN_SIGNAL_SCORE = 65.0


@dataclass(frozen=True)
class CandleBar:
    timestamp_ms: int
    open: float
    high: float
    low: float
    close: float
    volume: float


@dataclass(frozen=True)
class SwingPoint:
    index: int
    timestamp_ms: int
    price: float
    kind: str  # "high" | "low"
    prominence_atr: float


def normalize_candle_bar(raw) -> Optional[CandleBar]:
    """Normalize dict or tuple/list candle row into CandleBar."""
    if isinstance(raw, CandleBar):
        return raw
    if isinstance(raw, dict):
        ts = raw.get("timestamp", raw.get("timestampMs"))
        if ts is None:
            return None
        return CandleBar(
            timestamp_ms=int(ts),
            open=float(raw["open"]),
            high=float(raw["high"]),
            low=float(raw["low"]),
            close=float(raw["close"]),
            volume=float(raw.get("volume", 0.0) or 0.0),
        )
    if isinstance(raw, (tuple, list)):
        if len(raw) >= 8:
            return CandleBar(
                timestamp_ms=int(raw[2]),
                open=float(raw[3]),
                high=float(raw[4]),
                low=float(raw[5]),
                close=float(raw[6]),
                volume=float(raw[7] or 0.0),
            )
        if len(raw) >= 6:
            return CandleBar(
                timestamp_ms=int(raw[0]),
                open=float(raw[1]),
                high=float(raw[2]),
                low=float(raw[3]),
                close=float(raw[4]),
                volume=float(raw[5] or 0.0),
            )
    return None


def normalize_candles(rows: Iterable) -> list[CandleBar]:
    by_ts: dict[int, CandleBar] = {}
    for row in rows or ():
        bar = normalize_candle_bar(row)
        if bar is None or bar.high < bar.low:
            continue
        by_ts[bar.timestamp_ms] = bar
    return [by_ts[ts] for ts in sorted(by_ts)]


def compute_atr(candles: Sequence[CandleBar], period: int = 14) -> list[float]:
    n = len(candles)
    if n == 0:
        return []
    trs = [0.0] * n
    for i, bar in enumerate(candles):
        if i == 0:
            trs[i] = max(bar.high - bar.low, 1e-12)
        else:
            prev_close = candles[i - 1].close
            trs[i] = max(
                bar.high - bar.low,
                abs(bar.high - prev_close),
                abs(bar.low - prev_close),
                1e-12,
            )
    atr = [0.0] * n
    seed_len = min(period, n)
    running = sum(trs[:seed_len]) / seed_len
    for i in range(n):
        if i < period:
            running = sum(trs[: i + 1]) / (i + 1)
        else:
            running = (running * (period - 1) + trs[i]) / period
        atr[i] = max(running, 1e-12)
    return atr


def compute_ema(values: Sequence[float], period: int) -> list[float]:
    n = len(values)
    if n == 0:
        return []
    alpha = 2.0 / (period + 1.0)
    out = [float(values[0])] * n
    for i in range(1, n):
        out[i] = alpha * float(values[i]) + (1.0 - alpha) * out[i - 1]
    return out


def compute_efficiency_ratio(
    candles: Sequence[CandleBar],
    start_idx: int,
    end_idx: int,
) -> float:
    """Measure directional cleanliness of a move between start_idx and end_idx."""
    if end_idx <= start_idx or start_idx < 0 or end_idx >= len(candles):
        return 1.0 if end_idx == start_idx else 0.0
    slice_bars = candles[start_idx : end_idx + 1]
    leg_high = max(b.high for b in slice_bars)
    leg_low = min(b.low for b in slice_bars)
    span = leg_high - leg_low
    sum_ranges = sum(max(b.high - b.low, 1e-12) for b in slice_bars)
    if sum_ranges <= 1e-12:
        return 0.0
    return min(1.0, span / sum_ranges)


def detect_swings(
    candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    left: int = 3,
    right: int = 3,
    min_prominence_atr: float = 1.1,
) -> list[SwingPoint]:
    """Identify local swing highs and lows with minimum ATR prominence."""
    n = len(candles)
    if n < left + right + 1:
        return []
    swings: list[SwingPoint] = []
    for i in range(left, n - right):
        bar = candles[i]
        atr = max(atr_series[i], 1e-12)
        window_slice = candles[i - left : i + right + 1]
        max_high = max(item.high for item in window_slice)
        min_low = min(item.low for item in window_slice)

        if bar.high >= max_high and all(
            candles[j].high < bar.high for j in range(i - left, i)
        ):
            left_low = min(candles[j].low for j in range(max(0, i - left * 2), i))
            right_low = min(candles[j].low for j in range(i + 1, min(n, i + right * 2 + 1)))
            prominence = min(bar.high - left_low, bar.high - right_low) / atr
            if prominence >= min_prominence_atr:
                swings.append(
                    SwingPoint(
                        index=i,
                        timestamp_ms=bar.timestamp_ms,
                        price=bar.high,
                        kind="high",
                        prominence_atr=prominence,
                    )
                )

        if bar.low <= min_low and all(
            candles[j].low > bar.low for j in range(i - left, i)
        ):
            left_high = max(candles[j].high for j in range(max(0, i - left * 2), i))
            right_high = max(candles[j].high for j in range(i + 1, min(n, i + right * 2 + 1)))
            prominence = min(left_high - bar.low, right_high - bar.low) / atr
            if prominence >= min_prominence_atr:
                swings.append(
                    SwingPoint(
                        index=i,
                        timestamp_ms=bar.timestamp_ms,
                        price=bar.low,
                        kind="low",
                        prominence_atr=prominence,
                    )
                )
    return swings


def evaluate_signal_bar(
    bar: CandleBar,
    prev_bar: Optional[CandleBar],
    direction: str,
    atr: float,
) -> tuple[bool, float, str]:
    """Score whether `bar` is a clean directional signal candle (0..12 pts)."""
    total_range = bar.high - bar.low
    if total_range < max(0.50 * atr, 1e-12):
        return False, 0.0, ""

    body = abs(bar.close - bar.open)
    body_ratio = body / total_range
    upper_wick = bar.high - max(bar.open, bar.close)
    lower_wick = min(bar.open, bar.close) - bar.low

    if direction == "long":
        close_pos = (bar.close - bar.low) / total_range
        is_strong_body = bar.close > bar.open and body_ratio >= 0.48 and close_pos >= 0.68
        is_pinbar = (lower_wick / total_range) >= 0.48 and close_pos >= 0.62
        is_engulf = (
            prev_bar is not None
            and prev_bar.close < prev_bar.open
            and bar.close > prev_bar.open
            and bar.close > bar.open
            and body >= abs(prev_bar.close - prev_bar.open) * 0.95
        )
    else:
        close_pos = (bar.high - bar.close) / total_range
        is_strong_body = bar.close < bar.open and body_ratio >= 0.48 and close_pos >= 0.68
        is_pinbar = (upper_wick / total_range) >= 0.48 and close_pos >= 0.62
        is_engulf = (
            prev_bar is not None
            and prev_bar.close > prev_bar.open
            and bar.close < prev_bar.open
            and bar.close < bar.open
            and body >= abs(prev_bar.close - prev_bar.open) * 0.95
        )

    if not (is_strong_body or is_pinbar or is_engulf):
        return False, 0.0, ""

    quality = 4.0
    tags: list[str] = []
    if is_engulf:
        quality += 4.0
        tags.append("吞没信号K")
    if is_pinbar:
        quality += 3.5
        tags.append("长影线拒收")
    if is_strong_body:
        quality += 2.5
        tags.append("强实体信号K")
    range_bonus = min(3.0, max(0.0, (total_range / atr - 0.6) * 2.5))
    return True, min(12.0, quality + range_bonus), "+".join(tags[:2])


def _is_signal_still_valid(
    closed_candles: Sequence[CandleBar],
    sig_idx: int,
    direction: str,
    key_level: float,
    sweep_extreme: Optional[float],
    atr: float,
) -> bool:
    """Reject historical signals already stopped out or extended too far away."""
    if sig_idx >= len(closed_candles) - 1:
        return True
    follow_bars = closed_candles[sig_idx + 1 :]
    for b in follow_bars:
        if direction == "short":
            if sweep_extreme is not None and b.high > sweep_extreme:
                return False
            if b.close > key_level + 0.15 * atr:
                return False
        else:
            if sweep_extreme is not None and b.low < sweep_extreme:
                return False
            if b.close < key_level - 0.15 * atr:
                return False

    latest_close = closed_candles[-1].close
    if direction == "short" and (key_level - latest_close) > 2.4 * atr:
        return False
    if direction == "long" and (latest_close - key_level) > 2.4 * atr:
        return False
    return True


def _liquidity_score(quote_volume: float) -> float:
    if quote_volume >= 5e8:
        return 3.0
    if quote_volume >= 1e8:
        return 2.0
    if quote_volume >= 3e7:
        return 1.0
    return 0.0


def _clamp_score(value: float) -> float:
    return round(max(40.0, min(96.0, value)), 1)


def _format_price(price: float) -> str:
    if price >= 1000:
        return f"{price:,.2f}"
    if price >= 1:
        return f"{price:.4f}".rstrip("0").rstrip(".")
    return f"{price:.6f}".rstrip("0").rstrip(".")


def _build_signal(
    *,
    symbol: str,
    interval: str,
    pattern_type: str,
    stage: str,
    direction: str,
    signal_time_ms: int,
    key_level: float,
    anchor_time_ms: int,
    sweep_extreme: Optional[float],
    score: float,
    summary: str,
    atr: float,
    quote_volume: float,
    bars_ago: int,
    distance_atr: float,
    reference_levels: Optional[list[dict]] = None,
) -> dict:
    return {
        "symbol": symbol,
        "timeframe": interval,
        "timeframeLabel": TIMEFRAME_LABELS.get(interval, interval),
        "patternType": pattern_type,
        "patternLabel": PATTERN_LABELS[pattern_type],
        "stage": stage,
        "stageLabel": STAGE_LABELS[stage],
        "direction": direction,
        "signalTimeMs": int(signal_time_ms),
        "keyLevel": float(key_level),
        "anchorTimeMs": int(anchor_time_ms),
        "sweepExtreme": float(sweep_extreme) if sweep_extreme is not None else None,
        "score": _clamp_score(score),
        "summary": summary,
        "details": {
            "atr": round(float(atr), 8),
            "quoteVolume": float(quote_volume),
            "barsAgo": int(bars_ago),
            "distanceAtr": round(float(distance_atr), 2),
            "referenceLevels": reference_levels or [],
        },
    }


def _find_trend_continuation_ar_levels(
    candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    ema20: Sequence[float],
    ema60: Sequence[float],
    swings: Sequence[SwingPoint],
    end_idx: int,
) -> list[dict]:
    """Extract clean AR boundaries following a strong, efficient impulse."""
    safe_end = min(end_idx, len(candles) - 1)
    candidates: list[dict] = []
    for swing in swings:
        a_idx = swing.index
        age = end_idx - a_idx
        if a_idx < 14 or age < 6 or age > 42:
            continue
        atr_at_anchor = max(atr_series[a_idx], 1e-12)
        impulse_start = max(0, a_idx - 34)

        if swing.kind == "high":
            if not (ema20[a_idx] < ema60[a_idx] and ema20[safe_end] < ema60[safe_end]):
                continue
            trough_idx = min(range(impulse_start, a_idx), key=lambda idx: candles[idx].low)
            if trough_idx <= impulse_start + 1:
                continue
            peak_idx = max(range(impulse_start, trough_idx), key=lambda idx: candles[idx].high)
            impulse_bars = trough_idx - peak_idx
            if impulse_bars < 5 or impulse_bars > 28:
                continue
            impulse_drop = candles[peak_idx].high - candles[trough_idx].low
            if impulse_drop < 4.0 * atr_at_anchor:
                continue
            efficiency = compute_efficiency_ratio(candles, peak_idx, trough_idx)
            if efficiency < 0.30:
                continue
            # Bounce / consolidation must stay in the lower 62% of the impulse
            if swing.price > candles[trough_idx].low + 0.62 * impulse_drop:
                continue
            if swing.price >= candles[peak_idx].high - 0.5 * atr_at_anchor:
                continue
            violated = any(
                candles[j].close > swing.price + 0.15 * atr_series[j]
                for j in range(a_idx + 1, max(a_idx + 1, end_idx - 1))
            )
            if violated:
                continue
            candidates.append(
                {
                    "direction": "short",
                    "anchor": swing,
                    "impulseExtreme": candles[trough_idx].low,
                    "impulseOrigin": candles[peak_idx].high,
                    "impulseAtr": impulse_drop / atr_at_anchor,
                    "efficiency": efficiency,
                }
            )
        else:
            if not (ema20[a_idx] > ema60[a_idx] and ema20[safe_end] > ema60[safe_end]):
                continue
            peak_idx = max(range(impulse_start, a_idx), key=lambda idx: candles[idx].high)
            if peak_idx <= impulse_start + 1:
                continue
            trough_idx = min(range(impulse_start, peak_idx), key=lambda idx: candles[idx].low)
            impulse_bars = peak_idx - trough_idx
            if impulse_bars < 5 or impulse_bars > 28:
                continue
            impulse_rally = candles[peak_idx].high - candles[trough_idx].low
            if impulse_rally < 4.0 * atr_at_anchor:
                continue
            efficiency = compute_efficiency_ratio(candles, trough_idx, peak_idx)
            if efficiency < 0.30:
                continue
            # Pullback AR low must stay in the upper 62% (above 38% level)
            if swing.price < candles[trough_idx].low + 0.38 * impulse_rally:
                continue
            if swing.price <= candles[trough_idx].low + 0.5 * atr_at_anchor:
                continue
            violated = any(
                candles[j].close < swing.price - 0.15 * atr_series[j]
                for j in range(a_idx + 1, max(a_idx + 1, end_idx - 1))
            )
            if violated:
                continue
            candidates.append(
                {
                    "direction": "long",
                    "anchor": swing,
                    "impulseExtreme": candles[peak_idx].high,
                    "impulseOrigin": candles[trough_idx].low,
                    "impulseAtr": impulse_rally / atr_at_anchor,
                    "efficiency": efficiency,
                }
            )
    return candidates


def detect_trend_continuation(
    symbol: str,
    interval: str,
    closed_candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    ema20: Sequence[float],
    ema60: Sequence[float],
    swings: Sequence[SwingPoint],
    quote_volume: float = 0.0,
    confirm_lookback: int = 2,
) -> list[dict]:
    n = len(closed_candles)
    if n < 30:
        return []
    results: list[dict] = []
    start_sig = max(20, n - confirm_lookback)

    for sig_idx in range(start_sig, n):
        bar = closed_candles[sig_idx]
        prev_bar = closed_candles[sig_idx - 1]
        atr = max(atr_series[sig_idx], 1e-12)
        ar_candidates = _find_trend_continuation_ar_levels(
            closed_candles, atr_series, ema20, ema60, swings, sig_idx
        )
        for cand in ar_candidates:
            anchor: SwingPoint = cand["anchor"]
            direction = cand["direction"]
            sweep_bars = closed_candles[max(anchor.index + 2, sig_idx - 1) : sig_idx + 1]
            if direction == "short":
                # Either current bar swept AR, or prev bar swept AR without already crashing deep inside
                bar_swept = bar.high > anchor.price + 0.06 * atr
                prev_swept_pending = (
                    sig_idx - 1 > anchor.index + 1
                    and prev_bar.high > anchor.price + 0.06 * atr
                    and prev_bar.close >= anchor.price - 0.35 * atr
                )
                if not (bar_swept or prev_swept_pending):
                    continue
                sweep_extreme = max(item.high for item in sweep_bars)
                sweep_depth = (sweep_extreme - anchor.price) / atr
                if sweep_depth < 0.06 or sweep_depth > 1.8:
                    continue
                if bar.close >= anchor.price - 0.04 * atr:
                    continue
                if any(
                    closed_candles[j].close > anchor.price + 0.15 * atr_series[j]
                    for j in range(anchor.index + 1, max(anchor.index + 1, sig_idx - 1))
                ):
                    continue
            else:
                bar_swept = bar.low < anchor.price - 0.06 * atr
                prev_swept_pending = (
                    sig_idx - 1 > anchor.index + 1
                    and prev_bar.low < anchor.price - 0.06 * atr
                    and prev_bar.close <= anchor.price + 0.35 * atr
                )
                if not (bar_swept or prev_swept_pending):
                    continue
                sweep_extreme = min(item.low for item in sweep_bars)
                sweep_depth = (anchor.price - sweep_extreme) / atr
                if sweep_depth < 0.06 or sweep_depth > 1.8:
                    continue
                if bar.close <= anchor.price + 0.04 * atr:
                    continue
                if any(
                    closed_candles[j].close < anchor.price - 0.15 * atr_series[j]
                    for j in range(anchor.index + 1, max(anchor.index + 1, sig_idx - 1))
                ):
                    continue

            ok, bar_score, bar_tag = evaluate_signal_bar(bar, prev_bar, direction, atr)
            if not ok:
                continue
            if not _is_signal_still_valid(
                closed_candles, sig_idx, direction, anchor.price, sweep_extreme, atr
            ):
                continue

            bars_ago = n - 1 - sig_idx
            structure_pts = min(
                16.0,
                max(0.0, (cand["impulseAtr"] - 3.5) * 2.5) + cand["efficiency"] * 12.0,
            )
            sweep_pts = min(12.0, 4.0 + min(sweep_depth, 0.9) * 8.0)
            recency_pts = 6.0 if bars_ago == 0 else 2.5
            score = 48.0 + structure_pts + sweep_pts + bar_score + recency_pts + _liquidity_score(quote_volume)
            if score < MIN_SIGNAL_SCORE:
                continue

            dir_text = "多头" if direction == "long" else "空头"
            level_str = _format_price(anchor.price)
            dist_atr = abs(closed_candles[-1].close - anchor.price) / max(atr_series[-1], 1e-12)
            summary = f"强{dir_text}趋势回调扫AR位 {level_str} 后收回（{bar_tag}）"
            results.append(
                _build_signal(
                    symbol=symbol,
                    interval=interval,
                    pattern_type=PATTERN_TREND_CONTINUATION,
                    stage=STAGE_CONFIRMED,
                    direction=direction,
                    signal_time_ms=bar.timestamp_ms,
                    key_level=anchor.price,
                    anchor_time_ms=anchor.timestamp_ms,
                    sweep_extreme=sweep_extreme,
                    score=score,
                    summary=summary,
                    atr=atr,
                    quote_volume=quote_volume,
                    bars_ago=bars_ago,
                    distance_atr=dist_atr,
                    reference_levels=[
                        {"label": "AR边界", "price": anchor.price, "color": "#38bdf8"},
                    ],
                )
            )
    return results


def _find_key_range_levels(
    candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    major_swings: Sequence[SwingPoint],
    end_idx: int,
) -> list[dict]:
    """Identify major swing highs/lows (>= 22 bars old) for key-level reversals."""
    safe_end = min(end_idx, len(candles) - 1)
    candidates: list[dict] = []
    for swing in major_swings:
        a_idx = swing.index
        age = end_idx - a_idx
        if age < 22 or age > 165:
            continue
        atr_here = max(atr_series[safe_end], 1e-12)
        between = candles[a_idx : max(a_idx + 1, end_idx)]
        if swing.kind == "high":
            opp_extreme = min(item.low for item in between)
            span_atr = (swing.price - opp_extreme) / atr_here
            if span_atr < 4.0:
                continue
            violated = any(
                candles[j].close > swing.price + 0.15 * atr_series[j]
                for j in range(a_idx + 1, max(a_idx + 1, end_idx - 1))
            )
            if violated:
                continue
            candidates.append(
                {
                    "direction": "short",
                    "anchor": swing,
                    "oppositeLevel": opp_extreme,
                    "spanAtr": span_atr,
                }
            )
        else:
            opp_extreme = max(item.high for item in between)
            span_atr = (opp_extreme - swing.price) / atr_here
            if span_atr < 4.0:
                continue
            violated = any(
                candles[j].close < swing.price - 0.15 * atr_series[j]
                for j in range(a_idx + 1, max(a_idx + 1, end_idx - 1))
            )
            if violated:
                continue
            candidates.append(
                {
                    "direction": "long",
                    "anchor": swing,
                    "oppositeLevel": opp_extreme,
                    "spanAtr": span_atr,
                }
            )
    return candidates


def detect_key_level_reversal(
    symbol: str,
    interval: str,
    closed_candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    major_swings: Sequence[SwingPoint],
    quote_volume: float = 0.0,
    confirm_lookback: int = 2,
) -> list[dict]:
    """Detect major range/swing boundary clear sweep (>= 0.20 ATR) & decisive reclaim."""
    n = len(closed_candles)
    if n < 35:
        return []
    results: list[dict] = []
    start_sig = max(25, n - confirm_lookback)

    for sig_idx in range(start_sig, n):
        bar = closed_candles[sig_idx]
        prev_bar = closed_candles[sig_idx - 1]
        atr = max(atr_series[sig_idx], 1e-12)
        level_candidates = _find_key_range_levels(
            closed_candles, atr_series, major_swings, sig_idx
        )
        for cand in level_candidates:
            anchor: SwingPoint = cand["anchor"]
            direction = cand["direction"]
            sweep_bars = closed_candles[max(anchor.index + 5, sig_idx - 1) : sig_idx + 1]
            if direction == "short":
                bar_swept = bar.high >= anchor.price + 0.20 * atr
                prev_swept_pending = (
                    sig_idx - 1 >= anchor.index + 5
                    and prev_bar.high >= anchor.price + 0.20 * atr
                    and prev_bar.close >= anchor.price - 0.35 * atr
                )
                if not (bar_swept or prev_swept_pending):
                    continue
                sweep_extreme = max(item.high for item in sweep_bars)
                sweep_depth = (sweep_extreme - anchor.price) / atr
                if sweep_depth < 0.20 or sweep_depth > 2.2:
                    continue
                if bar.close > anchor.price - 0.10 * atr:
                    continue
                if any(
                    closed_candles[j].close > anchor.price + 0.15 * atr_series[j]
                    for j in range(anchor.index + 1, max(anchor.index + 1, sig_idx - 1))
                ):
                    continue
            else:
                bar_swept = bar.low <= anchor.price - 0.20 * atr
                prev_swept_pending = (
                    sig_idx - 1 >= anchor.index + 5
                    and prev_bar.low <= anchor.price - 0.20 * atr
                    and prev_bar.close <= anchor.price + 0.35 * atr
                )
                if not (bar_swept or prev_swept_pending):
                    continue
                sweep_extreme = min(item.low for item in sweep_bars)
                sweep_depth = (anchor.price - sweep_extreme) / atr
                if sweep_depth < 0.20 or sweep_depth > 2.2:
                    continue
                if bar.close < anchor.price + 0.10 * atr:
                    continue
                if any(
                    closed_candles[j].close < anchor.price - 0.15 * atr_series[j]
                    for j in range(anchor.index + 1, max(anchor.index + 1, sig_idx - 1))
                ):
                    continue

            ok, bar_score, bar_tag = evaluate_signal_bar(bar, prev_bar, direction, atr)
            if not ok:
                continue
            if not _is_signal_still_valid(
                closed_candles, sig_idx, direction, anchor.price, sweep_extreme, atr
            ):
                continue

            bars_ago = n - 1 - sig_idx
            structure_pts = min(
                16.0,
                max(0.0, (cand["spanAtr"] - 3.5) * 2.5) + min(anchor.prominence_atr, 4.0) * 2.0,
            )
            sweep_pts = min(12.0, 4.0 + min(sweep_depth, 1.0) * 8.0)
            recency_pts = 6.0 if bars_ago == 0 else 2.5
            score = 48.0 + structure_pts + sweep_pts + bar_score + recency_pts + _liquidity_score(quote_volume)
            if score < MIN_SIGNAL_SCORE:
                continue

            level_str = _format_price(anchor.price)
            action = "假跌破前低收回做多" if direction == "long" else "假突破前高收回做空"
            dist_atr = abs(closed_candles[-1].close - anchor.price) / max(atr_series[-1], 1e-12)
            summary = f"关键位 {level_str} {action}（{bar_tag}）"
            results.append(
                _build_signal(
                    symbol=symbol,
                    interval=interval,
                    pattern_type=PATTERN_KEY_LEVEL_REVERSAL,
                    stage=STAGE_CONFIRMED,
                    direction=direction,
                    signal_time_ms=bar.timestamp_ms,
                    key_level=anchor.price,
                    anchor_time_ms=anchor.timestamp_ms,
                    sweep_extreme=sweep_extreme,
                    score=score,
                    summary=summary,
                    atr=atr,
                    quote_volume=quote_volume,
                    bars_ago=bars_ago,
                    distance_atr=dist_atr,
                    reference_levels=[
                        {
                            "label": "关键边界",
                            "price": anchor.price,
                            "color": "#22c55e" if direction == "long" else "#ef4444",
                        },
                        {"label": "区间对侧", "price": cand["oppositeLevel"], "color": "#64748b"},
                    ],
                )
            )
    return results


def _find_post_reaction_setups(
    candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    swings: Sequence[SwingPoint],
    end_idx: int,
) -> list[dict]:
    """Identify sharp displacement >= 3.0 ATR originating from a prior key level."""
    setups: list[dict] = []
    if end_idx < 14:
        return setups

    high_swings = [s for s in swings if s.kind == "high"]
    low_swings = [s for s in swings if s.kind == "low"]
    window_start = max(5, end_idx - 28)

    # Short setup: peak near/sweeping a prior swing high -> rapid drop >= 3.0 ATR in 1..6 bars
    peak_idx = max(range(window_start, end_idx - 1), key=lambda idx: candles[idx].high)
    if end_idx - peak_idx >= 2:
        atr_peak = max(atr_series[peak_idx], 1e-12)
        prior_highs = [
            s for s in high_swings
            if s.index <= peak_idx - 5
            and candles[peak_idx].high >= s.price - 0.50 * atr_peak
            and candles[peak_idx].high <= s.price + 2.20 * atr_peak
        ]
        if prior_highs:
            ref_swing = max(prior_highs, key=lambda s: s.prominence_atr)
            trough_end = min(end_idx + 1, peak_idx + 7)
            if trough_end > peak_idx + 1:
                trough_idx = min(range(peak_idx + 1, trough_end), key=lambda idx: candles[idx].low)
                drop = candles[peak_idx].high - candles[trough_idx].low
                eff = compute_efficiency_ratio(candles, peak_idx, trough_idx)
                if drop >= 3.0 * atr_peak and eff >= 0.45:
                    pullback_bars = candles[trough_idx + 1 : end_idx + 1]
                    if all(item.high < candles[peak_idx].high for item in pullback_bars):
                        fib_low = candles[trough_idx].low + 0.50 * drop
                        fib_high = candles[trough_idx].low + 0.786 * drop
                        # Anchor retest zone around ref level or 50%-78.6% fib zone
                        zone_low = max(candles[trough_idx].low + 0.40 * drop, min(fib_low, ref_swing.price - 0.35 * atr_peak))
                        zone_high = min(candles[peak_idx].high - 0.08 * atr_peak, max(fib_high, ref_swing.price + 0.35 * atr_peak))
                        if zone_high > zone_low:
                            setups.append(
                                {
                                    "direction": "short",
                                    "peakIdx": peak_idx,
                                    "troughIdx": trough_idx,
                                    "refSwing": ref_swing,
                                    "originPrice": candles[peak_idx].high,
                                    "originTimeMs": candles[peak_idx].timestamp_ms,
                                    "reactionExtreme": candles[trough_idx].low,
                                    "fibLow": fib_low,
                                    "fibHigh": fib_high,
                                    "zoneLow": zone_low,
                                    "zoneHigh": zone_high,
                                    "reactionAtr": drop / atr_peak,
                                    "efficiency": eff,
                                }
                            )

    # Long setup: trough near/sweeping a prior swing low -> rapid rally >= 3.0 ATR in 1..6 bars
    trough_idx = min(range(window_start, end_idx - 1), key=lambda idx: candles[idx].low)
    if end_idx - trough_idx >= 2:
        atr_trough = max(atr_series[trough_idx], 1e-12)
        prior_lows = [
            s for s in low_swings
            if s.index <= trough_idx - 5
            and candles[trough_idx].low <= s.price + 0.50 * atr_trough
            and candles[trough_idx].low >= s.price - 2.20 * atr_trough
        ]
        if prior_lows:
            ref_swing = max(prior_lows, key=lambda s: s.prominence_atr)
            peak_end = min(end_idx + 1, trough_idx + 7)
            if peak_end > trough_idx + 1:
                peak_idx = max(range(trough_idx + 1, peak_end), key=lambda idx: candles[idx].high)
                rally = candles[peak_idx].high - candles[trough_idx].low
                eff = compute_efficiency_ratio(candles, trough_idx, peak_idx)
                if rally >= 3.0 * atr_trough and eff >= 0.45:
                    pullback_bars = candles[peak_idx + 1 : end_idx + 1]
                    if all(item.low > candles[trough_idx].low for item in pullback_bars):
                        fib_high = candles[peak_idx].high - 0.50 * rally
                        fib_low = candles[peak_idx].high - 0.786 * rally
                        zone_high = min(candles[peak_idx].high - 0.40 * rally, max(fib_high, ref_swing.price + 0.35 * atr_trough))
                        zone_low = max(candles[trough_idx].low + 0.08 * atr_trough, min(fib_low, ref_swing.price - 0.35 * atr_trough))
                        if zone_high > zone_low:
                            setups.append(
                                {
                                    "direction": "long",
                                    "peakIdx": peak_idx,
                                    "troughIdx": trough_idx,
                                    "refSwing": ref_swing,
                                    "originPrice": candles[trough_idx].low,
                                    "originTimeMs": candles[trough_idx].timestamp_ms,
                                    "reactionExtreme": candles[peak_idx].high,
                                    "fibLow": fib_low,
                                    "fibHigh": fib_high,
                                    "zoneLow": zone_low,
                                    "zoneHigh": zone_high,
                                    "reactionAtr": rally / atr_trough,
                                    "efficiency": eff,
                                }
                            )
    return setups


def detect_post_reaction_pullback(
    symbol: str,
    interval: str,
    closed_candles: Sequence[CandleBar],
    atr_series: Sequence[float],
    swings: Sequence[SwingPoint],
    quote_volume: float = 0.0,
    confirm_lookback: int = 2,
) -> list[dict]:
    """Detect secondary pullback entries after a real key-level reaction."""
    n = len(closed_candles)
    if n < 24:
        return []
    results: list[dict] = []
    start_sig = max(16, n - confirm_lookback)

    for sig_idx in range(start_sig, n):
        bar = closed_candles[sig_idx]
        prev_bar = closed_candles[sig_idx - 1]
        atr = max(atr_series[sig_idx], 1e-12)
        setups = _find_post_reaction_setups(closed_candles, atr_series, swings, sig_idx)
        for setup in setups:
            direction = setup["direction"]
            ref_swing: SwingPoint = setup["refSwing"]
            zone_low = setup["zoneLow"]
            zone_high = setup["zoneHigh"]
            key_target = 0.5 * (zone_low + zone_high)

            if direction == "short":
                trough_idx = setup["troughIdx"]
                pull_len = sig_idx - trough_idx
                if pull_len < 2 or pull_len > 12:
                    continue
                pullback_peak = max(
                    closed_candles[j].high for j in range(trough_idx + 1, sig_idx + 1)
                )
                if pullback_peak >= setup["originPrice"]:
                    continue
                if bar.high < zone_low or bar.close > zone_high + 0.15 * atr:
                    continue
                if abs(bar.close - key_target) > 1.5 * atr:
                    continue
            else:
                peak_idx = setup["peakIdx"]
                pull_len = sig_idx - peak_idx
                if pull_len < 2 or pull_len > 12:
                    continue
                pullback_trough = min(
                    closed_candles[j].low for j in range(peak_idx + 1, sig_idx + 1)
                )
                if pullback_trough <= setup["originPrice"]:
                    continue
                if bar.low > zone_high or bar.close < zone_low - 0.15 * atr:
                    continue
                if abs(bar.close - key_target) > 1.5 * atr:
                    continue

            ok, bar_score, bar_tag = evaluate_signal_bar(bar, prev_bar, direction, atr)
            if not ok:
                continue
            if not _is_signal_still_valid(
                closed_candles, sig_idx, direction, key_target, setup["originPrice"], atr
            ):
                continue

            bars_ago = n - 1 - sig_idx
            structure_pts = min(16.0, ref_swing.prominence_atr * 3.5 + setup["efficiency"] * 10.0)
            reaction_pts = min(12.0, 3.0 + (setup["reactionAtr"] - 2.8) * 4.0)
            recency_pts = 6.0 if bars_ago == 0 else 2.5
            score = 48.0 + structure_pts + reaction_pts + bar_score + recency_pts + _liquidity_score(quote_volume)
            if score < MIN_SIGNAL_SCORE:
                continue

            zone_str = f"{_format_price(zone_low)}–{_format_price(zone_high)}"
            dir_text = "多头" if direction == "long" else "空头"
            dist_atr = abs(closed_candles[-1].close - key_target) / max(atr_series[-1], 1e-12)
            summary = f"关键位 {_format_price(ref_swing.price)} 大幅反应后回踩 {zone_str} 确认{dir_text}（{bar_tag}）"
            results.append(
                _build_signal(
                    symbol=symbol,
                    interval=interval,
                    pattern_type=PATTERN_POST_REACTION_PULLBACK,
                    stage=STAGE_CONFIRMED,
                    direction=direction,
                    signal_time_ms=bar.timestamp_ms,
                    key_level=key_target,
                    anchor_time_ms=ref_swing.timestamp_ms,
                    sweep_extreme=setup["reactionExtreme"],
                    score=score,
                    summary=summary,
                    atr=atr,
                    quote_volume=quote_volume,
                    bars_ago=bars_ago,
                    distance_atr=dist_atr,
                    reference_levels=[
                        {"label": "原关键位", "price": ref_swing.price, "color": "#f59e0b"},
                        {"label": "回调上沿", "price": zone_high, "color": "#38bdf8"},
                        {"label": "回调下沿", "price": zone_low, "color": "#38bdf8"},
                    ],
                )
            )
    return results


def _was_lingering_at_level(
    closed_candles: Sequence[CandleBar],
    level: float,
    atr: float,
    lookback: int = 3,
    band_atr: float = 0.25,
) -> bool:
    """True when recent closed bars were already hovering/chopping around `level`."""
    tail = closed_candles[-lookback:]
    if len(tail) < lookback:
        return False
    near_count = sum(
        1 for b in tail if (b.low - band_atr * atr) <= level <= (b.high + band_atr * atr)
    )
    return near_count >= lookback


def detect_live_pre_alerts(
    symbol: str,
    interval: str,
    closed_candles: Sequence[CandleBar],
    live_candle: CandleBar,
    atr_series: Sequence[float],
    ema20: Sequence[float],
    ema60: Sequence[float],
    swings: Sequence[SwingPoint],
    major_swings: Sequence[SwingPoint],
    quote_volume: float = 0.0,
) -> list[dict]:
    """Detect fresh live-bar sweeps or close approaches (<= 0.20 ATR) before close."""
    n = len(closed_candles)
    if n < 30:
        return []
    atr = max(atr_series[-1], 1e-12)
    alerts: list[dict] = []

    # 1. Trend continuation AR pre-alerts
    for cand in _find_trend_continuation_ar_levels(
        closed_candles, atr_series, ema20, ema60, swings, n
    ):
        anchor: SwingPoint = cand["anchor"]
        direction = cand["direction"]
        level = anchor.price
        if direction == "short":
            sweeping = (
                live_candle.high > level + 0.04 * atr
                and (live_candle.high - level) <= 1.8 * atr
                and abs(live_candle.close - level) <= 1.2 * atr
            )
            approaching = (
                not sweeping
                and live_candle.high >= level - 0.20 * atr
                and abs(live_candle.close - level) <= 0.55 * atr
            )
            extreme = live_candle.high if sweeping else None
        else:
            sweeping = (
                live_candle.low < level - 0.04 * atr
                and (level - live_candle.low) <= 1.8 * atr
                and abs(live_candle.close - level) <= 1.2 * atr
            )
            approaching = (
                not sweeping
                and live_candle.low <= level + 0.20 * atr
                and abs(live_candle.close - level) <= 0.55 * atr
            )
            extreme = live_candle.low if sweeping else None
        if not (sweeping or approaching):
            continue
        if not sweeping and _was_lingering_at_level(closed_candles, level, atr):
            continue

        structure_pts = min(
            16.0,
            max(0.0, (cand["impulseAtr"] - 3.5) * 2.5) + cand["efficiency"] * 12.0,
        )
        trigger_pts = 11.0 if sweeping else 6.0
        score = 48.0 + structure_pts + trigger_pts + _liquidity_score(quote_volume)
        if score < MIN_SIGNAL_SCORE:
            continue

        status_text = "盘中已刺破AR位待收盘" if sweeping else "盘中逼近AR边界"
        dist_atr = abs(live_candle.close - level) / atr
        alerts.append(
            _build_signal(
                symbol=symbol,
                interval=interval,
                pattern_type=PATTERN_TREND_CONTINUATION,
                stage=STAGE_PRE_ALERT,
                direction=direction,
                signal_time_ms=live_candle.timestamp_ms,
                key_level=level,
                anchor_time_ms=anchor.timestamp_ms,
                sweep_extreme=extreme,
                score=score,
                summary=f"{status_text} {_format_price(level)}（强趋势延续观察）",
                atr=atr,
                quote_volume=quote_volume,
                bars_ago=-1,
                distance_atr=dist_atr,
                reference_levels=[{"label": "AR边界", "price": level, "color": "#38bdf8"}],
            )
        )

    # 2. Key-level reversal pre-alerts
    for cand in _find_key_range_levels(closed_candles, atr_series, major_swings, n):
        anchor = cand["anchor"]
        direction = cand["direction"]
        level = anchor.price
        if direction == "short":
            sweeping = (
                live_candle.high >= level + 0.10 * atr
                and (live_candle.high - level) <= 2.2 * atr
                and abs(live_candle.close - level) <= 1.2 * atr
            )
            approaching = (
                not sweeping
                and live_candle.high >= level - 0.20 * atr
                and abs(live_candle.close - level) <= 0.55 * atr
            )
            extreme = live_candle.high if sweeping else None
        else:
            sweeping = (
                live_candle.low <= level - 0.10 * atr
                and (level - live_candle.low) <= 2.2 * atr
                and abs(live_candle.close - level) <= 1.2 * atr
            )
            approaching = (
                not sweeping
                and live_candle.low <= level + 0.20 * atr
                and abs(live_candle.close - level) <= 0.55 * atr
            )
            extreme = live_candle.low if sweeping else None
        if not (sweeping or approaching):
            continue
        if not sweeping and _was_lingering_at_level(closed_candles, level, atr):
            continue

        structure_pts = min(
            16.0,
            max(0.0, (cand["spanAtr"] - 3.5) * 2.5) + min(anchor.prominence_atr, 4.0) * 2.0,
        )
        trigger_pts = 11.0 if sweeping else 6.0
        score = 48.0 + structure_pts + trigger_pts + _liquidity_score(quote_volume)
        if score < MIN_SIGNAL_SCORE:
            continue

        status_text = "盘中已扫破关键位待收回" if sweeping else "盘中逼近关键位"
        dist_atr = abs(live_candle.close - level) / atr
        alerts.append(
            _build_signal(
                symbol=symbol,
                interval=interval,
                pattern_type=PATTERN_KEY_LEVEL_REVERSAL,
                stage=STAGE_PRE_ALERT,
                direction=direction,
                signal_time_ms=live_candle.timestamp_ms,
                key_level=level,
                anchor_time_ms=anchor.timestamp_ms,
                sweep_extreme=extreme,
                score=score,
                summary=f"{status_text} {_format_price(level)}（关键位反转观察）",
                atr=atr,
                quote_volume=quote_volume,
                bars_ago=-1,
                distance_atr=dist_atr,
                reference_levels=[
                    {"label": "关键边界", "price": level, "color": "#f59e0b"},
                    {"label": "区间对侧", "price": cand["oppositeLevel"], "color": "#64748b"},
                ],
            )
        )

    # 3. Post-reaction pullback pre-alerts
    for setup in _find_post_reaction_setups(closed_candles, atr_series, swings + major_swings, n - 1):
        direction = setup["direction"]
        ref_swing: SwingPoint = setup["refSwing"]
        zone_low = setup["zoneLow"]
        zone_high = setup["zoneHigh"]
        anchor_price = ref_swing.price
        mid_zone = 0.5 * (zone_low + zone_high)
        pull_len = (n - 1) - (setup["troughIdx"] if direction == "short" else setup["peakIdx"])
        if pull_len < 1 or pull_len > 12:
            continue

        if direction == "short":
            if live_candle.high >= setup["originPrice"]:
                continue
            touched_zone = live_candle.high >= zone_low and live_candle.close <= zone_high + 0.15 * atr
            near_key = abs(live_candle.close - mid_zone) <= 0.55 * atr
        else:
            if live_candle.low <= setup["originPrice"]:
                continue
            touched_zone = live_candle.low <= zone_high and live_candle.close >= zone_low - 0.15 * atr
            near_key = abs(live_candle.close - mid_zone) <= 0.55 * atr

        if not (touched_zone and near_key):
            continue
        if _was_lingering_at_level(closed_candles, mid_zone, atr, lookback=3, band_atr=0.20):
            continue

        structure_pts = min(16.0, ref_swing.prominence_atr * 3.5 + setup["efficiency"] * 10.0)
        reaction_pts = min(11.0, 3.0 + (setup["reactionAtr"] - 2.8) * 3.5)
        score = 48.0 + structure_pts + reaction_pts + _liquidity_score(quote_volume)
        if score < MIN_SIGNAL_SCORE:
            continue

        zone_str = f"{_format_price(zone_low)}–{_format_price(zone_high)}"
        dist_atr = abs(live_candle.close - mid_zone) / atr
        alerts.append(
            _build_signal(
                symbol=symbol,
                interval=interval,
                pattern_type=PATTERN_POST_REACTION_PULLBACK,
                stage=STAGE_PRE_ALERT,
                direction=direction,
                signal_time_ms=live_candle.timestamp_ms,
                key_level=mid_zone,
                anchor_time_ms=ref_swing.timestamp_ms,
                sweep_extreme=setup["reactionExtreme"],
                score=score,
                summary=f"关键位 {_format_price(anchor_price)} 反应后盘中回踩窄区 {zone_str}",
                atr=atr,
                quote_volume=quote_volume,
                bars_ago=-1,
                distance_atr=dist_atr,
                reference_levels=[
                    {"label": "原关键位", "price": anchor_price, "color": "#f59e0b"},
                    {"label": "回调上沿", "price": zone_high, "color": "#38bdf8"},
                    {"label": "回调下沿", "price": zone_low, "color": "#38bdf8"},
                ],
            )
        )

    return alerts


def scan_symbol_candles(
    symbol: str,
    interval: str,
    closed_candles: Iterable,
    live_candle=None,
    quote_volume: float = 0.0,
    confirm_lookback: int = 2,
) -> list[dict]:
    """Scan a symbol's closed candles (and optional live candle) for high-SNR PA setups."""
    bars = normalize_candles(closed_candles)
    if len(bars) < 30:
        return []

    live_bar = normalize_candle_bar(live_candle) if live_candle is not None else None
    if live_bar is not None and live_bar.timestamp_ms <= bars[-1].timestamp_ms:
        live_bar = None

    atr_series = compute_atr(bars, period=14)
    closes = [bar.close for bar in bars]
    ema20 = compute_ema(closes, 20)
    ema60 = compute_ema(closes, 60)
    swings = detect_swings(bars, atr_series, left=3, right=3, min_prominence_atr=1.1)
    major_swings = detect_swings(bars, atr_series, left=5, right=5, min_prominence_atr=1.7)
    combined_swings = sorted(
        { (s.index, s.kind): s for s in (swings + major_swings) }.values(),
        key=lambda s: s.index,
    )

    confirmed_candidates: list[dict] = []
    confirmed_candidates.extend(
        detect_trend_continuation(
            symbol,
            interval,
            bars,
            atr_series,
            ema20,
            ema60,
            swings,
            quote_volume=quote_volume,
            confirm_lookback=confirm_lookback,
        )
    )
    confirmed_candidates.extend(
        detect_key_level_reversal(
            symbol,
            interval,
            bars,
            atr_series,
            major_swings,
            quote_volume=quote_volume,
            confirm_lookback=confirm_lookback,
        )
    )
    confirmed_candidates.extend(
        detect_post_reaction_pullback(
            symbol,
            interval,
            bars,
            atr_series,
            combined_swings,
            quote_volume=quote_volume,
            confirm_lookback=confirm_lookback,
        )
    )

    # Conflict resolution per (symbol, timeframe):
    # Confirmed setups take strict precedence and never coexist with opposing alerts.
    if confirmed_candidates:
        best_confirmed = max(
            confirmed_candidates,
            key=lambda item: (item["score"], item["signalTimeMs"]),
        )
        return [best_confirmed]

    if live_bar is None:
        return []

    pre_alert_candidates = detect_live_pre_alerts(
        symbol,
        interval,
        bars,
        live_bar,
        atr_series,
        ema20,
        ema60,
        swings,
        major_swings,
        quote_volume=quote_volume,
    )
    if not pre_alert_candidates:
        return []

    best_alert = max(
        pre_alert_candidates,
        key=lambda item: (item["score"], item["signalTimeMs"]),
    )
    return [best_alert]
