"""VWAP Lab volume-weighted moments for closed 15-minute bars."""
import math


class Acc:
    """Running volume-weighted mean / std of hlc3 (same maths as TradingView's VWAP bands)."""

    __slots__ = ("sv", "spv", "sp2v", "hi", "lo")

    def __init__(self):
        self.sv = self.spv = self.sp2v = 0.0
        self.hi, self.lo = float("-inf"), float("inf")

    def add(self, h, l, c, v):
        tp = (h + l + c) / 3.0
        self.sv += v
        self.spv += tp * v
        self.sp2v += tp * tp * v
        if h > self.hi:
            self.hi = h
        if l < self.lo:
            self.lo = l

    def range_levels(self):
        """Return (period low, VWAP, period high): the levels where stops and liquidations pile up."""
        if self.sv <= 0:
            return None
        return (self.lo, self.spv / self.sv, self.hi)

    def levels(self):
        """Return (VAL, VWAP, VAH) = (vwap - σ, vwap, vwap + σ)."""
        if self.sv <= 0:
            return None
        vwap = self.spv / self.sv
        sd = math.sqrt(max(self.sp2v / self.sv - vwap * vwap, 0.0))
        return (vwap - sd, vwap, vwap + sd)
