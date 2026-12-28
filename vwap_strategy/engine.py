"""Strategy engine: one bar-by-bar state machine shared by the backtests and the paper trader.

Setup ("跌破收回" / value-area reclaim), on the previous period's levels (VAL / VWAP / VAH = VWAP ± 1σ),
where the period is a week (default) or a day:
  arm      a trigger-timeframe candle (30m default, or 15m) closes outside the value area
  trigger  a later candle closes back inside, with a body in the trade direction
  filters  optional higher-timeframe trend filter and high-volume-candle confirmation
  entry    next bar's open (market)
  stop     extreme of the excursion outside, never closer than min_stop
  T1       previous-week VWAP: close half (limit), move stop to breakeven
  T2       opposite side of the value area: close the rest (limit)
  time     anything still open is closed at the end of the period

Bars are 15m (ts_ms, open, high, low, close, volume). If one bar touches both the stop
and a target, the stop is assumed to fill first.
"""
import collections
import dataclasses
import datetime as dt
import math

from .indicators import Acc

BAR_MS = 900_000
HALF_HOUR = 1_800_000
DAY_MS = 86_400_000
ROLL_N = 365 * 96            # 15m bars in 365 days
MIN_PERIOD_BARS = {"W": 600, "D": 90}   # ignore levels from badly incomplete periods


@dataclasses.dataclass(frozen=True)
class Config:
    name: str = "baseline"
    sides: str = "LS"
    min_stop: float = 0.003      # stop is never closer than 0.3%
    period: str = "W"            # value area from the previous week (W) or previous UTC day (D)
    tf_min: int = 30             # trigger candle: 30 or 15 minutes
    trend: str = "none"          # none | roll365 | yq (year+quarter VWAP) | mw (month+week VWAP)
    vol_k: float = 0.0           # 0 = off; else need a trigger candle >= vol_k × mean volume of the previous vol_n
    vol_n: int = 10
    band: str = "sd"             # sd = value area (VWAP ± 1σ) | range = previous period's low / VWAP / high
    exit_mode: str = "t1t2"      # t1t2 = half at T1 then T2 | t1_all = everything at T1 | trail = half at T1, rest trails 1R
    sweep: str = "none"          # none | day | dN (rolling N days, e.g. d3) | week: only trade if the false break also ran past that prior high/low
    t2: str = "band"             # band = T2 at the opposite band edge | range = at last week's high/low (never nearer than the band)
    confirm: int = 0             # 1 = wait one more trigger candle that opens AND closes back inside before entering
    short_exit: str = ""         # exit_mode for shorts only ("" = same as exit_mode). Also: t2_be = nothing closed at T1,
                                 # stop to entry there, all out at T2 | t2_hold = nothing closed and the stop stays put
    t1_frac: float = 0.5         # share of the position closed at T1 in t1t2 / trail modes
    cost_mkt: float = 0.0007     # market fills: taker fee 0.05% + slippage 0.02%
    cost_lim: float = 0.0002     # limit fills at targets: maker fee 0.02%


def week_index(ts_ms):
    """Weeks run Monday 00:00 UTC → Sunday 24:00 UTC (1970-01-05 was a Monday)."""
    return (ts_ms // DAY_MS - 4) // 7


def period_index(ts_ms, period):
    return week_index(ts_ms) if period == "W" else ts_ms // DAY_MS


def period_end_ms(ts_ms, period):
    """UTC timestamp at which the period containing ts_ms ends."""
    if period == "W":
        return ((week_index(ts_ms) + 1) * 7 + 4) * DAY_MS
    return (ts_ms // DAY_MS + 1) * DAY_MS


class Engine:
    def __init__(self, cfg: Config, trade_from: int = 0):
        self.cfg = cfg
        self.trade_from = trade_from     # no new setups before this timestamp
        self.trades = []
        self.week = None
        self.wacc = None
        self.wcount = 0
        self.levels = None               # previous week's (VAL, VWAP, VAH)
        self.armed_long = self.armed_short = False
        self.exc_low = self.exc_high = 0.0
        self.hv_long = self.hv_short = False
        self.pos = None
        self.pending = None
        self.bucket = None
        self.o30 = self.h30 = self.l30 = self.v30 = 0.0
        self.vols = collections.deque(maxlen=cfg.vol_n)
        self.roll = collections.deque()
        self.roll_pv = self.roll_v = 0.0
        self.day = None
        self.ykey = self.qkey = self.mkey = self.wkey = None
        self.yacc = self.qacc = self.macc = self.wkacc = None
        self.tf_ms = cfg.tf_min * 60_000
        self.last_ts = None
        self.last_close = None
        # landmark highs / lows ("where the stops sit"): previous UTC day, rolling 3 and 7 days, previous week
        self.range = None                # previous period's (low, VWAP, high)
        self.dkey = None
        self.day_lo = self.day_hi = None
        self.pd = (None, None)           # previous UTC day's (low, high)
        days = {"d3": 3, "d7": 7}
        want = getattr(cfg, "sweep", "none")
        if want[:1] == "d" and want[1:].isdigit():       # any "dN" = rolling N-day high / low
            days[want] = int(want[1:])
        self.win = {k: (n * 96, collections.deque(), collections.deque()) for k, n in days.items()}
        self.nbar = 0
        self.ref_now = None              # landmarks as they stood when the last trigger candle closed
        self.ref_long = self.ref_short = None
        self.pending_info = None
        self.blocked = None              # set by Group: callable, True while another signal type holds this market
        self.veto = None                 # experiments: callable(info) -> True to skip a setup that passed every rule
        self.arm_long_ts = self.arm_short_ts = None
        self.prev30 = None               # (open, close) of the previous trigger candle
        self.confirming = None           # (side, stop, info) waiting for the confirmation candle

    def _track(self, ts, h, l):
        d = ts // DAY_MS
        if d != self.dkey:
            if self.dkey is not None:
                self.pd = (self.day_lo, self.day_hi)
            self.dkey, self.day_lo, self.day_hi = d, l, h
        else:
            self.day_lo, self.day_hi = min(self.day_lo, l), max(self.day_hi, h)
        i = self.nbar
        for n, lo_q, hi_q in self.win.values():
            while lo_q and lo_q[-1][1] >= l:
                lo_q.pop()
            lo_q.append((i, l))
            while hi_q and hi_q[-1][1] <= h:
                hi_q.pop()
            hi_q.append((i, h))
            while lo_q[0][0] <= i - n:
                lo_q.popleft()
            while hi_q[0][0] <= i - n:
                hi_q.popleft()
        self.nbar = i + 1

    def _landmarks(self):
        out = {"day": self.pd, "week": (self.range[0], self.range[2]) if self.range else (None, None)}
        for k, (n, lo_q, hi_q) in self.win.items():
            out[k] = (lo_q[0][1], hi_q[0][1]) if self.nbar >= n else (None, None)
        return out

    def _swept(self, side):
        """Which landmarks the current false break ran past (they are the ones standing before it began)."""
        ref = self.ref_long if side == "L" else self.ref_short
        if not ref:
            return ()
        if side == "L":
            return tuple(k for k, (lo, hi) in ref.items() if lo is not None and self.exc_low < lo)
        return tuple(k for k, (lo, hi) in ref.items() if hi is not None and self.exc_high > hi)

    # ---- trend reference -------------------------------------------------
    def _update_trend(self, ts, h, l, c, v):
        tp = (h + l + c) / 3.0
        self.roll.append((tp * v, v))
        self.roll_pv += tp * v
        self.roll_v += v
        if len(self.roll) > ROLL_N:
            pv0, v0 = self.roll.popleft()
            self.roll_pv -= pv0
            self.roll_v -= v0
        day = ts // DAY_MS
        if day != self.day:
            self.day = day
            d = dt.datetime.fromtimestamp(ts / 1000, dt.timezone.utc)
            yk, qk, mk, wk = d.year, (d.year, (d.month - 1) // 3), (d.year, d.month), week_index(ts)
            if yk != self.ykey:
                self.ykey, self.yacc = yk, Acc()
            if qk != self.qkey:
                self.qkey, self.qacc = qk, Acc()
            if mk != self.mkey:
                self.mkey, self.macc = mk, Acc()
            if wk != self.wkey:
                self.wkey, self.wkacc = wk, Acc()
        self.yacc.add(h, l, c, v)
        self.qacc.add(h, l, c, v)
        self.macc.add(h, l, c, v)
        self.wkacc.add(h, l, c, v)

    def roll365(self):
        if len(self.roll) < ROLL_N or self.roll_v <= 0:
            return None
        return self.roll_pv / self.roll_v

    def _trend_ok(self, side, c):
        t = self.cfg.trend
        if t == "none":
            return True
        if t == "roll365":
            ref = self.roll365()
            if ref is None:
                return False
            return c > ref if side == "L" else c < ref
        if t == "yq":
            if self.yacc.sv <= 0 or self.qacc.sv <= 0:
                return False
            y = self.yacc.spv / self.yacc.sv
            q = self.qacc.spv / self.qacc.sv
            return (c > y and c > q) if side == "L" else (c < y and c < q)
        if t == "mw":
            if self.macc.sv <= 0 or self.wkacc.sv <= 0:
                return False
            m = self.macc.spv / self.macc.sv
            w = self.wkacc.spv / self.wkacc.sv
            return (c > m and c > w) if side == "L" else (c < m and c < w)
        raise ValueError(t)

    # ---- position handling -----------------------------------------------
    def _fill(self, px, frac, cost_exit):
        p = self.pos
        sign = 1.0 if p["side"] == "L" else -1.0
        p["exit_price"] = px
        p["pnl"] += frac * (sign * (px - p["entry"]) - self.cfg.cost_mkt * p["entry"] - cost_exit * px)
        p["rem"] -= frac

    def _close(self, ts, reason):
        p = self.pos
        self.trades.append({
            "entry_ts": p["ts"], "exit_ts": ts, "exit_price": p["exit_price"], "side": p["side"], "entry": p["entry"],
            "stop0": p["stop0"], "t1": p["t1"], "t2": p["t2"],
            "risk_pct": p["risk"] / p["entry"] * 100, "R": p["pnl"] / p["risk"],
            "hold_h": (ts - p["ts"]) / 3_600_000, "hit_t1": p["t1done"], "reason": reason,
            "swept": p.get("swept", ()), "t1_ts": p.get("t1ts"), "t1_frac": p.get("t1frac", 0.0), "info": p.get("info"),
        })
        self.pos = None

    def _step(self, ts, o, h, l):
        """Advance the open position through one 15m bar (stop is checked before targets)."""
        p, cfg = self.pos, self.cfg
        long = p["side"] == "L"
        mode = cfg.short_exit if (cfg.short_exit and not long) else cfg.exit_mode
        adverse, favor = (l, h) if long else (h, l)
        hit = (lambda px: favor >= px) if long else (lambda px: favor <= px)
        if (adverse <= p["stop"]) if long else (adverse >= p["stop"]):
            gapped = (o < p["stop"]) if long else (o > p["stop"])
            self._fill(o if gapped else p["stop"], p["rem"], cfg.cost_mkt)
            locked = (p["stop"] > p["entry"]) if long else (p["stop"] < p["entry"])
            return self._close(ts, "trail" if locked else "breakeven" if p["stop"] == p["entry"] else "stop")
        if not p["t1done"] and hit(p["t1"]):
            if mode == "t1_all":
                self._fill(p["t1"], p["rem"], cfg.cost_lim)
                p["t1done"] = True
                return self._close(ts, "T1")
            if mode in ("t2_be", "t2_hold"):         # nothing is closed at T1
                p["t1ts"] = ts
                p["t1done"], p["best"] = True, p["t1"]
                if mode == "t2_be":
                    p["stop"] = p["entry"]
            else:
                self._fill(p["t1"], cfg.t1_frac, cfg.cost_lim)
                p["t1done"], p["stop"], p["best"], p["t1ts"], p["t1frac"] = True, p["entry"], p["t1"], ts, cfg.t1_frac
        if p["t1done"]:
            if mode == "trail":
                # the rest rides with a stop 1R behind the best price seen so far (effective from the next bar)
                p["best"] = max(p["best"], favor) if long else min(p["best"], favor)
                p["stop"] = max(p["stop"], p["best"] - p["risk"]) if long else min(p["stop"], p["best"] + p["risk"])
            elif hit(p["t2"]):
                self._fill(p["t2"], p["rem"], cfg.cost_lim)
                return self._close(ts, "T2")

    def _open(self, ts, o):
        side, stop = self.pending
        self.pending = None
        info, self.pending_info = self.pending_info or {}, None
        val, mid, vah = self.levels
        if self.cfg.t2 == "range" and self.range:
            val, vah = min(val, self.range[0]), max(vah, self.range[2])
        ms = self.cfg.min_stop
        if side == "L":
            stop = min(stop, o * (1 - ms))
            if o < mid:
                self.pos = {"side": "L", "entry": o, "stop": stop, "stop0": stop, "risk": o - stop,
                            "t1": mid, "t2": vah, "rem": 1.0, "pnl": 0.0, "t1done": False, "ts": ts}
        else:
            stop = max(stop, o * (1 + ms))
            if o > mid:
                self.pos = {"side": "S", "entry": o, "stop": stop, "stop0": stop, "risk": stop - o,
                            "t1": mid, "t2": val, "rem": 1.0, "pnl": 0.0, "t1done": False, "ts": ts}
        if self.pos is not None and self.pos["ts"] == ts:
            self.pos["swept"] = info.get("swept", ())
            self.pos["info"] = info

    # ---- main entry point --------------------------------------------------
    def on_bar(self, ts, o, h, l, c, v):
        cfg = self.cfg
        wk = period_index(ts, cfg.period)
        if wk != self.week:
            if self.pos is not None:              # data gap swallowed the week's last bar
                self._fill(o, self.pos["rem"], cfg.cost_mkt)
                self._close(ts, "week-end")
            done = rng = None
            if self.wacc and self.wcount >= MIN_PERIOD_BARS[cfg.period]:
                rng = self.wacc.range_levels()
                done = self.wacc.levels() if cfg.band == "sd" else rng
            self.levels, self.range = done, rng
            self.week, self.wacc, self.wcount = wk, Acc(), 0
            self.armed_long = self.armed_short = False
            self.pending = None
            self.confirming = None
        self.wacc.add(h, l, c, v)
        self.wcount += 1
        self._update_trend(ts, h, l, c, v)
        self._track(ts, h, l)

        if self.pending is not None:
            self._open(ts, o)
        if self.pos is not None:
            self._step(ts, o, h, l)

        b = ts // self.tf_ms
        if b != self.bucket:
            self.bucket, self.o30, self.h30, self.l30, self.v30 = b, o, h, l, v
        else:
            self.h30, self.l30, self.v30 = max(self.h30, h), min(self.l30, l), self.v30 + v

        week_last = period_index(ts + BAR_MS, cfg.period) != wk
        if (ts + BAR_MS) % self.tf_ms == 0:       # this 15m bar completes a trigger candle
            hv = False
            if cfg.vol_k > 0 and len(self.vols) == cfg.vol_n:
                hv = self.v30 >= cfg.vol_k * (sum(self.vols) / cfg.vol_n)
            vavg = sum(self.vols) / len(self.vols) if self.vols else None
            self.vols.append(self.v30)
            if self.pos is None and self.levels is not None and not week_last:
                val, mid, vah = self.levels
                live = ts >= self.trade_from      # setups are tracked before trade_from, but never entered
                if self.confirming is not None:   # the candle after the reclaim must open and close inside too
                    side, stop, info = self.confirming
                    self.confirming = None
                    ok = (self.o30 > val and c > val) if side == "L" else (self.o30 < vah and c < vah)
                    if ok and self.pending is None and not (self.blocked and self.blocked()):
                        self.pending = (side, min(stop, self.l30) if side == "L" else max(stop, self.h30))
                        self.pending_info = info
                        self.armed_long = self.armed_short = False
                if "L" in cfg.sides:
                    if not self.armed_long:
                        if c < val:
                            self.armed_long, self.exc_low, self.hv_long = True, self.l30, hv
                            self.ref_long, self.arm_long_ts = self.ref_now, ts + BAR_MS
                    else:
                        self.exc_low = min(self.exc_low, self.l30)
                        self.hv_long = self.hv_long or hv
                        if c > val and c > self.o30:
                            self.armed_long = False
                            swept = self._swept("L")
                            info = self._info("L", ts, c, vavg, swept, val, vah)
                            if (live and self._trend_ok("L", c) and (cfg.vol_k == 0 or self.hv_long)
                                    and (cfg.sweep == "none" or cfg.sweep in swept)
                                    and not (self.veto and self.veto(info))
                                    and not (self.blocked and self.blocked())):
                                if cfg.confirm:
                                    self.confirming = ("L", self.exc_low, info)
                                else:
                                    self.pending = ("L", self.exc_low)
                                    self.pending_info = info
                                    self.armed_short = False
                if "S" in cfg.sides and self.pending is None and self.confirming is None:
                    if not self.armed_short:
                        if c > vah:
                            self.armed_short, self.exc_high, self.hv_short = True, self.h30, hv
                            self.ref_short, self.arm_short_ts = self.ref_now, ts + BAR_MS
                    else:
                        self.exc_high = max(self.exc_high, self.h30)
                        self.hv_short = self.hv_short or hv
                        if c < vah and c < self.o30:
                            self.armed_short = False
                            swept = self._swept("S")
                            info = self._info("S", ts, c, vavg, swept, val, vah)
                            if (live and self._trend_ok("S", c) and (cfg.vol_k == 0 or self.hv_short)
                                    and (cfg.sweep == "none" or cfg.sweep in swept)
                                    and not (self.veto and self.veto(info))
                                    and not (self.blocked and self.blocked())):
                                if cfg.confirm:
                                    self.confirming = ("S", self.exc_high, info)
                                else:
                                    self.pending = ("S", self.exc_high)
                                    self.pending_info = info
                                    self.armed_long = False
            self.ref_now = self._landmarks()
            self.prev30 = (self.o30, c)

        if week_last and self.pos is not None:
            self._fill(c, self.pos["rem"], cfg.cost_mkt)
            self._close(ts, "week-end")
        self.last_ts, self.last_close = ts, c

    def _info(self, side, ts, c, vavg, swept, val, vah):
        """Everything known about a setup when its reclaim candle closes (for tickets and for experiments)."""
        long = side == "L"
        ref = self.ref_long if long else self.ref_short
        return {"side": side, "ts": ts + BAR_MS, "arm_ts": self.arm_long_ts if long else self.arm_short_ts,
                "extreme": self.exc_low if long else self.exc_high, "edge": val if long else vah, "width": vah - val,
                "o": self.o30, "h": self.h30, "l": self.l30, "c": c, "v": self.v30, "vavg": vavg, "prev": self.prev30,
                "swept": swept, "ref": (ref or {}).get(self.cfg.sweep)}

    def _need(self, side):
        """For an armed setup under a sweep rule: (the prior low/high it must run past, whether it has)."""
        k = self.cfg.sweep
        ref = self.ref_long if side == "L" else self.ref_short
        if k == "none" or not ref or k not in ref:
            return None
        level = ref[k][0 if side == "L" else 1]
        return (level, level is not None and k in self._swept(side))

    def snapshot(self):
        return {
            "need_long": self._need("L") if self.armed_long else None,
            "need_short": self._need("S") if self.armed_short else None,
            "blocked": bool(self.blocked and self.blocked()),
            "ts": self.last_ts, "close": self.last_close, "levels": self.levels,
            "dev_levels": self.wacc.levels() if self.wacc else None,
            "roll365": self.roll365(),
            "year_vwap": self.yacc.spv / self.yacc.sv if self.yacc and self.yacc.sv > 0 else None,
            "quarter_vwap": self.qacc.spv / self.qacc.sv if self.qacc and self.qacc.sv > 0 else None,
            "month_vwap": self.macc.spv / self.macc.sv if self.macc and self.macc.sv > 0 else None,
            "week_vwap": self.wkacc.spv / self.wkacc.sv if self.wkacc and self.wkacc.sv > 0 else None,
            "hv_long": self.hv_long, "hv_short": self.hv_short,
            "armed_long": self.armed_long, "armed_short": self.armed_short,
            "exc_low": self.exc_low, "exc_high": self.exc_high,
            "pending": self.pending, "pos": dict(self.pos) if self.pos else None,
        }


class Group:
    """Several configs on ONE market, run as one book: at most one position (or pending entry) at a time.

    Engines are given in priority order: if two fire on the same bar, the earlier one trades.
    """

    def __init__(self, cfgs, starts, veto=None):
        self.engines = [Engine(c, t) for c, t in zip(cfgs, starts)]
        for e in self.engines:
            e.veto = veto
            e.blocked = lambda me=e: any(x is not me and (x.pos is not None or x.pending is not None)
                                         for x in self.engines)

    def on_bar(self, ts, o, h, l, c, v):
        # whoever holds the market goes first, so a position closed inside this bar frees it for the others
        for e in sorted(self.engines, key=lambda e: e.pos is None and e.pending is None):
            e.on_bar(ts, o, h, l, c, v)


def run_group(bars, cfgs, starts, veto=None) -> Group:
    g = Group(cfgs, starts, veto)
    for bar in bars:
        g.on_bar(*bar)
    return g
