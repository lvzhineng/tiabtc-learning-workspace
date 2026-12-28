"""Read-only Binance Spot review. One UTC year per run, December for warm-up."""
import datetime as dt
import json
import math
import threading
import time
from functools import lru_cache
from pathlib import Path

import requests

import workspace_config
from .config import EQUITY0, RISK_PER_TRADE, STRATEGIES, SYMBOLS
from .engine import BAR_MS, Group, week_index

CACHE = Path(__file__).resolve().parents[1] / ".run" / "binance-spot-15m"
LOCK = threading.Lock()
UTC = dt.timezone.utc


def midnight(year, month=1):
    return int(dt.datetime(year, month, 1, tzinfo=UTC).timestamp() * 1000)


def check(rows, start, step=BAR_MS):
    if any(len(b) != 6 or b[0] != start + i * step or
           not all(math.isfinite(v) for v in b) or b[5] < 0 or
           not 0 < b[3] <= min(b[1], b[4]) <= max(b[1], b[4]) <= b[2]
           for i, b in enumerate(rows)):
        raise RuntimeError("Binance 行情有缺口或异常，已停止计算。")


def cached_window(path, symbol, start, end, step, offline, refresh=False):
    if path.exists() and (offline or not refresh):
        return path, path.stat().st_mtime_ns
    bars = json.loads(path.read_text(encoding="utf8")) if path.exists() else []
    check(bars, start, step)
    cursor = start + len(bars) * step
    if cursor < end and not offline and (refresh or not bars):
        path.parent.mkdir(exist_ok=True, parents=True)
        proxy = workspace_config.effective_proxy_url()
        with requests.Session() as session:
            if proxy:
                session.proxies.update(https=proxy)
            while cursor < end:
                response = session.get("https://data-api.binance.vision/api/v3/klines",
                    params=dict(symbol=symbol, interval=f"{step // 60000}m", startTime=cursor,
                                limit=min(1000, (end - cursor) // step)), timeout=15)
                response.raise_for_status()
                batch = [[int(k[0]), *map(float, k[1:6])] for k in response.json() if k[0] < end]
                if not batch:
                    raise RuntimeError("Binance 未返回完整行情，请稍后重试。")
                check(batch, cursor, step)
                bars.extend(batch)
                cursor += len(batch) * step
                time.sleep(.12)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(bars, separators=(",", ":")), encoding="utf8")
        tmp.replace(path)
    if not bars:
        raise RuntimeError("离线模式下没有该品种的 Binance 缓存。")
    return path, path.stat().st_mtime_ns


def candles(symbol, year, offline, refresh):
    end = min(midnight(year + 1), int(time.time() * 1000) // BAR_MS * BAR_MS)
    return cached_window(CACHE / f"{symbol}-{year}.json", symbol, midnight(year - 1, 12),
                         end, BAR_MS, offline, refresh)


@lru_cache(maxsize=3)
def analyze(path, version, year):
    bars = json.loads(path.read_text(encoding="utf8"))
    check(bars, midnight(year - 1, 12))
    if not bars or bars[-1][0] + BAR_MS > min(midnight(year + 1), int(time.time() * 1000)):
        raise RuntimeError("Binance 本地缓存时间范围异常。")
    configs = sorted(STRATEGIES, key=lambda s: s["rank"])
    group = Group([s["cfg"] for s in configs], [midnight(year)] * len(configs))
    a = next(e for s, e in zip(configs, group.engines) if s["key"] == "A")
    trend, weeks = [], {}
    for bar in bars:
        group.on_bar(*bar)
        # A new period has no VWAP until the first non-zero volume bar.
        trend.append([acc.spv / acc.sv if acc.sv > 0 else None for acc in (a.yacc, a.qacc)])
        if a.levels and a.week not in weeks:
            weeks[a.week] = [*a.levels, a.range[0], a.range[2]]
    trades = sorted((dict(t, strategy=s["key"]) for s, e in zip(configs, group.engines)
                     for t in e.trades if t["entry_ts"] >= midnight(year)), key=lambda t: t["exit_ts"])
    equity = EQUITY0
    for trade in trades:
        # Derive chart annotations only from the original excursion, including its reclaim bar.
        info = trade["info"]
        first = (info["arm_ts"] - bars[0][0]) // BAR_MS - 2
        last = (info["ts"] - bars[0][0]) // BAR_MS
        extreme_col = 3 if trade["side"] == "L" else 2
        info["extreme_ts"] = next(b[0] for b in bars[first:last] if b[extreme_col] == info["extreme"])
        for i in range(first, last, 2):
            avg = sum(b[5] for b in bars[i-20:i]) / 10
            volume = bars[i][5] + bars[i+1][5]
            if avg > 0 and volume >= 2 * avg:
                info["volume_ts"] = bars[i+1][0]
                info["multiple"] = volume / avg
                break
        trade["profit"] = equity * RISK_PER_TRADE * trade["R"]
        equity += trade["profit"]
    return bars, trend, weeks, trades, equity


STEPS = {"1": 60000, "5": 300000, "15": BAR_MS, "60": 3600000,
         "240": 14400000, "D": 86400000, "W": 604800000}


def chart_window(symbol, interval, trade, bars, trend, weeks, offline, page):
    step = STEPS[interval]
    origin = bars[0][0]
    through = bars[-1][0] + BAR_MS
    entry = trade["entry_ts"] if trade else through - BAR_MS
    exit_end = trade["exit_ts"] + BAR_MS if trade else through
    if step < BAR_MS:
        # Overlap adjacent pages by 240 bars. Page boundaries align to 15m.
        stride = 2760 * step
        pages = (exit_end - entry + stride - 1) // stride
        page = min(max(page, 0), pages - 1)
        start = max(origin, entry + page * stride - 120 * step)
        end = min(through, entry + (page + 1) * stride + 120 * step, exit_end + 120 * step)
        if not trade:
            start = max(origin, through - 480 * step)
        path = CACHE.parent / "binance-spot-detail" / f"{symbol}-{interval}-{start}-{end}.json"
        with LOCK:
            cached_window(path, symbol, start, end, step, offline)
            detail = json.loads(path.read_text(encoding="utf8"))
        check(detail, start, step)
        if len(detail) * step != end - start:
            raise RuntimeError("分钟行情不完整。")
        # Hold the most recent closed 15m VWAP until the next 15m close.
        rows = [[*b, *trend[(b[0] + step - origin) // BAR_MS - 1], weeks.get(week_index(b[0]))]
                for b in detail]
        return rows, page, pages

    offset = 4 * 86400000 if interval == "W" else 0
    def floor(ts):
        return (ts - offset) // step * step + offset

    start = floor(trade["info"]["arm_ts"] - BAR_MS) - 192 * step if trade else floor(through) - 480 * step
    start = max(start, floor(origin + step - 1))
    end = min(through, floor(exit_end - 1) + 193 * step)
    rows = []
    for ts in range(start, end, step):
        i = (ts - origin) // BAR_MS
        group = bars[i:i + step // BAR_MS]
        rows.append([ts, group[0][1], max(b[2] for b in group), min(b[3] for b in group),
                     group[-1][4], sum(b[5] for b in group), *trend[i + len(group) - 1],
                     weeks.get(week_index(ts))])
    return rows, 0, 1


def review(query, offline):
    symbol = query.get("symbol", ["BTCUSDT"])[0]
    year = int(query.get("year", ["0"])[0])
    if symbol not in SYMBOLS or not 2021 <= year <= dt.datetime.now(UTC).year:
        raise ValueError("无效的策略品种或年份")
    entry = int(query.get("entry", ["0"])[0])
    interval = query.get("interval", ["15"])[0]
    if interval not in STEPS:
        raise ValueError("不支持的策略图表周期")
    page = int(query.get("page", ["0"])[0])
    with LOCK:
        path, version = candles(symbol, year, offline, query.get("refresh") == ["1"])
        bars, trend, weeks, trades, equity = analyze(path, version, year)
    trade = next((t for t in trades if t["entry_ts"] == entry), None)
    if not trade and trades:
        trade = trades[-1]
    rows, page, pages = chart_window(symbol, interval, trade, bars, trend, weeks, offline, page)
    signal = trend[(trade["entry_ts"] - bars[0][0]) // BAR_MS - 1] if trade else None
    return dict(symbol=symbol, symbols=SYMBOLS, year=year, through=bars[-1][0] + BAR_MS,
                equity=equity, initial=EQUITY0, trades=trades[::-1], selected=trade,
                candles=rows, interval=interval, page=page, pages=pages, signalTrend=signal)
