"""Original VWAP Lab model parameters. No account or order execution."""
from .engine import Config

SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT",
           "ADAUSDT", "AVAXUSDT", "LINKUSDT", "DOTUSDT", "LTCUSDT", "TRXUSDT"]
EQUITY0 = 10_000.0          # paper money, in USDT
# A stopped-out trade loses this share of equity. The 12 markets are correlated and several positions are often
# open together, so keep it small.
RISK_PER_TRADE = 0.005

# Shorts close nothing at T1: the stop moves to entry there and the whole position goes out at T2 (or at entry, or
# at the end of the week). Longs close half at T1 and the rest at T2.
SHORT_EXIT = dict(short_exit="t2_be")

# ONE model with two kinds of entry signal, run as ONE book (desk.run_book): a market holds at most one position,
# and if both signals fire on the same candle the lower "rank" trades. Same idea in both: price runs past a level
# where stops and liquidations sit, fails, and closes back inside.
#   A  false break of last week's VALUE AREA (VWAP ± 1σ) that also ran past the 3-day high / low
#   B  false break of last week's HIGH / LOW, then a close back inside
# Filters used by both:
#   trend="yq"   longs only above both the year's and the quarter's developing VWAP, shorts only below both
#   vol_k=2.0    the false break / reclaim must include a 30m candle with >= 2x the average volume of the prior 10
STRATEGIES = [
    {"key": "A", "label": "價值區收回＋掃過 3 日高低點", "rank": 2,
     "cfg": Config(name="價值區收回 + 掃過 3 日高低點 + 趨勢(年+季 VWAP) + 放量 K 線 x2",
                   trend="yq", vol_k=2.0, sweep="d3", **SHORT_EXIT)},
    {"key": "B", "label": "掃上週高低點", "rank": 1,
     "cfg": Config(name="掃上週高低點 + 趨勢(年+季 VWAP) + 放量 K 線 x2",
                   band="range", trend="yq", vol_k=2.0, **SHORT_EXIT)},
]
