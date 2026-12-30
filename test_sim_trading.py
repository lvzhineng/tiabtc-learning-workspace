import json
import sqlite3
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path

import storage_admin
import study_server
from sim_trading_store import (
    SimTradingNotFoundError,
    SimTradingStore,
    compute_isolated_liq_price,
)
from workspace_schema import WORKSPACE_SCHEMA_VERSION


ACCOUNT_KEYS = {
    "id",
    "initialBalance",
    "balance",
    "feeMaker",
    "feeTaker",
    "defaultLeverage",
    "createdAt",
    "updatedAt",
}
POSITION_KEYS = {
    "id",
    "accountId",
    "market",
    "quoteSource",
    "symbol",
    "side",
    "status",
    "leverage",
    "margin",
    "initialMargin",
    "quantity",
    "initialQuantity",
    "entryPrice",
    "exitPrice",
    "tpPrice",
    "slPrice",
    "liqPrice",
    "openFee",
    "closeFee",
    "realizedPnl",
    "riskAmount",
    "closeReason",
    "note",
    "openedAtMs",
    "closedAtMs",
    "createdAt",
    "updatedAt",
}
ORDER_KEYS = {
    "id",
    "accountId",
    "market",
    "quoteSource",
    "symbol",
    "side",
    "orderType",
    "status",
    "limitPrice",
    "leverage",
    "margin",
    "quantity",
    "tpPrice",
    "slPrice",
    "riskAmount",
    "createdAtMs",
    "filledAtMs",
    "cancelledAtMs",
    "positionId",
    "createdAt",
    "updatedAt",
}
EQUITY_KEYS = {
    "id",
    "accountId",
    "timeMs",
    "balance",
    "equity",
    "eventType",
    "refId",
    "createdAt",
}
SAVED_RECORD_SUMMARY_KEYS = {
    "id",
    "title",
    "summaryNote",
    "saveMode",
    "markets",
    "symbols",
    "initialBalance",
    "finalEquity",
    "realizedPnl",
    "returnPct",
    "totalFees",
    "tradeCount",
    "winCount",
    "lossCount",
    "winRatePct",
    "profitFactor",
    "maxDrawdownPct",
    "context",
    "createdAt",
    "updatedAt",
}
SAVED_RECORD_FULL_KEYS = SAVED_RECORD_SUMMARY_KEYS | {"trades", "equityCurve"}


class TempDbMixin:
    def _setup_temp_db(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.addCleanup(setattr, study_server, "DATABASE_FILE", study_server.DATABASE_FILE)
        self.addCleanup(setattr, study_server, "STATE_FILE", study_server.STATE_FILE)
        self.addCleanup(setattr, study_server, "CREDENTIAL_KEY_FILE", study_server.CREDENTIAL_KEY_FILE)
        study_server.CREDENTIAL_KEY_FILE = Path(self.temporary_directory.name) / "fixture-key"
        study_server.DATABASE_FILE = Path(self.temporary_directory.name) / "sim-test.sqlite"
        study_server.STATE_FILE = Path(self.temporary_directory.name) / "learning-state.json"
        study_server.initialize_database()


class SimTradingStoreUnitTests(TempDbMixin, unittest.TestCase):
    def setUp(self):
        self._setup_temp_db()
        self.store = SimTradingStore(
            study_server.database,
            study_server.read_database,
            study_server.DATABASE_LOCK,
        )

    def test_auto_creates_default_account_and_init_snapshot(self):
        state = self.store.get_state()
        account = state["account"]
        self.assertEqual(set(account.keys()), ACCOUNT_KEYS)
        self.assertEqual(account["id"], "default")
        self.assertAlmostEqual(account["initialBalance"], 10000.0)
        self.assertAlmostEqual(account["balance"], 10000.0)
        self.assertAlmostEqual(account["feeMaker"], 0.0002)
        self.assertAlmostEqual(account["feeTaker"], 0.00055)
        self.assertAlmostEqual(account["defaultLeverage"], 10.0)
        self.assertEqual(state["openPositions"], [])
        self.assertEqual(state["closedPositions"], [])
        self.assertEqual(state["pendingOrders"], [])
        self.assertEqual(state["savedRecords"], [])
        self.assertEqual(len(state["equityCurve"]), 1)
        self.assertEqual(set(state["equityCurve"][0].keys()), EQUITY_KEYS)
        self.assertEqual(state["equityCurve"][0]["eventType"], "INIT")
        self.assertAlmostEqual(state["equityCurve"][0]["equity"], 10000.0)

    def test_isolated_liquidation_price_math(self):
        # LONG 10x at 100_000 -> 100_000 * (1 - 0.1 + 0.005) = 90_500
        self.assertAlmostEqual(compute_isolated_liq_price("LONG", 100000.0, 10.0), 90500.0)
        # SHORT 10x at 100_000 -> 100_000 * (1 + 0.1 - 0.005) = 109_500
        self.assertAlmostEqual(compute_isolated_liq_price("SHORT", 100000.0, 10.0), 109500.0)
        # LONG 1x -> 100 * max(0.0001, 0.005) = 0.5
        self.assertAlmostEqual(compute_isolated_liq_price("LONG", 100.0, 1.0), 0.5)

    def test_market_open_partial_close_and_full_close_accounting(self):
        res = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 100000,
            "tpPrice": 110000,
            "slPrice": 95000,
            "riskAmount": 500,
            "timeMs": 1_700_000_000_000,
            "note": "breakout",
        })
        pos = res["position"]
        self.assertEqual(set(pos.keys()), POSITION_KEYS)
        self.assertEqual(pos["status"], "OPEN")
        self.assertAlmostEqual(pos["quantity"], 0.1)
        self.assertAlmostEqual(pos["initialQuantity"], 0.1)
        self.assertAlmostEqual(pos["openFee"], 5.5)
        self.assertAlmostEqual(pos["liqPrice"], 90500.0)
        self.assertAlmostEqual(pos["realizedPnl"], -5.5)
        self.assertAlmostEqual(res["state"]["account"]["balance"], 9994.5)

        # Partial close 50% at 105_000
        p1 = self.store.close_position(pos["id"], {
            "exitPrice": 105000,
            "ratio": 0.5,
            "timeMs": 1_700_000_060_000,
        })
        pos1 = p1["position"]
        self.assertEqual(pos1["status"], "OPEN")
        self.assertAlmostEqual(pos1["quantity"], 0.05)
        self.assertAlmostEqual(pos1["margin"], 500.0)
        self.assertAlmostEqual(pos1["initialQuantity"], 0.1)
        self.assertAlmostEqual(pos1["initialMargin"], 1000.0)
        # gross1 = (105000 - 100000) * 0.05 = 250; closeFee1 = 105000 * 0.05 * 0.00055 = 2.8875
        expected_close_fee1 = 105000 * 0.05 * 0.00055
        expected_net1 = 250.0 - expected_close_fee1
        self.assertAlmostEqual(pos1["closeFee"], expected_close_fee1)
        self.assertAlmostEqual(pos1["realizedPnl"], -5.5 + expected_net1)
        self.assertAlmostEqual(p1["state"]["account"]["balance"], 9994.5 + expected_net1)

        # Close remaining 100% at 108_000
        p2 = self.store.close_position(pos["id"], {
            "exitPrice": 108000,
            "ratio": 1.0,
            "timeMs": 1_700_000_120_000,
            "closeReason": "MANUAL",
        })
        pos2 = p2["position"]
        self.assertEqual(pos2["status"], "CLOSED")
        self.assertEqual(pos2["closeReason"], "MANUAL")
        # Weighted average exit price across 50% @ 105_000 and 50% @ 108_000 = 106_500
        self.assertAlmostEqual(pos2["exitPrice"], 106500.0)
        self.assertLess(pos2["quantity"], pos2["initialQuantity"])
        expected_close_fee2 = 108000 * 0.05 * 0.00055
        expected_net2 = (108000 - 100000) * 0.05 - expected_close_fee2
        expected_total_realized = -5.5 + expected_net1 + expected_net2
        self.assertAlmostEqual(pos2["realizedPnl"], expected_total_realized)
        # Exact accounting invariant: initialBalance + realizedPnl == balance
        self.assertAlmostEqual(
            10000.0 + pos2["realizedPnl"],
            p2["state"]["account"]["balance"],
        )

    def test_limit_order_reserves_maker_fee_and_prevents_negative_balance(self):
        # 50x LIMIT with 10,000 margin needs 10,000 + 100 maker fee -> must fail
        with self.assertRaisesRegex(ValueError, "可用保证金不足"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "BTCUSDT",
                "side": "LONG",
                "orderType": "LIMIT",
                "leverage": 50,
                "margin": 10000,
                "limitPrice": 90000,
                "timeMs": 1_700_000_000_000,
            })

        # Two 50% (5,000 U) 50x LIMIT orders: first reserves 5,050 U, second needs 5,050 > 4,950 -> must fail
        first = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 50,
            "margin": 5000,
            "limitPrice": 90000,
            "timeMs": 1_700_000_000_000,
        })["order"]
        with self.assertRaisesRegex(ValueError, "可用保证金不足"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "ETHUSDT",
                "side": "LONG",
                "orderType": "LIMIT",
                "leverage": 50,
                "margin": 5000,
                "limitPrice": 3000,
                "timeMs": 1_700_000_010_000,
            })
        self.store.cancel_order(first["id"])

        # Exact max margin including maker fee: 10000 / (1 + 50 * 0.0002) = 10000 / 1.01
        max_margin = 10000.0 / (1.0 + 50.0 * 0.0002)
        max_order = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 50,
            "margin": max_margin,
            "limitPrice": 100000,
            "timeMs": 1_700_000_020_000,
        })["order"]
        settled = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": max_order["id"],
                    "fillPrice": 100000,
                    "timeMs": 1_700_000_060_000,
                },
                {
                    "type": "CLOSE_POSITION",
                    "positionId": f"order:{max_order['id']}",
                    "exitPrice": 50000,
                    "timeMs": 1_700_000_060_000,
                    "closeReason": "LIQUIDATION",
                },
            ]
        })
        self.assertEqual(settled["appliedCount"], 2)
        self.assertGreaterEqual(settled["state"]["account"]["balance"], 0.0)
        self.assertAlmostEqual(settled["state"]["account"]["balance"], 0.0)

        # Fee-rate increase after LIMIT placement cannot force fill into negative balance
        self.store.reset_account()
        lim = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 50,
            "margin": 9800,
            "limitPrice": 100000,
            "timeMs": 1_700_000_100_000,
        })["order"]
        self.store.update_settings({"feeMaker": 0.05})
        cancelled_on_fill = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": lim["id"],
                    "fillPrice": 100000,
                    "timeMs": 1_700_000_160_000,
                }
            ]
        })
        self.assertEqual(cancelled_on_fill["appliedCount"], 0)
        self.assertEqual(cancelled_on_fill["state"]["openPositions"], [])
        self.assertEqual(cancelled_on_fill["state"]["pendingOrders"], [])
        self.assertAlmostEqual(cancelled_on_fill["state"]["account"]["balance"], 10000.0)

    def test_gap_fill_limit_recomputes_quantity_for_consistent_notional_and_liq(self):
        lim = self.store.place_order({
            "market": "perpetual",
            "symbol": "ETHUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 10,
            "margin": 1000,
            "limitPrice": 3000,
            "timeMs": 1_700_000_000_000,
        })["order"]
        # Gap fill at 2500 -> notional = 10_000, recomputed quantity = 4.0
        settled = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": lim["id"],
                    "fillPrice": 2500,
                    "timeMs": 1_700_000_060_000,
                }
            ]
        })
        self.assertEqual(settled["appliedCount"], 1)
        pos = settled["state"]["openPositions"][0]
        self.assertAlmostEqual(pos["entryPrice"], 2500.0)
        self.assertAlmostEqual(pos["quantity"], 4.0)
        self.assertAlmostEqual(pos["initialQuantity"], 4.0)
        self.assertAlmostEqual(pos["entryPrice"] * pos["quantity"], pos["margin"] * pos["leverage"])
        self.assertAlmostEqual(pos["openFee"], 10000.0 * 0.0002)
        self.assertAlmostEqual(pos["liqPrice"], compute_isolated_liq_price("LONG", 2500.0, 10.0))

    def test_multi_leg_partial_close_weighted_average_exit_price(self):
        pos = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 100000,
            "timeMs": 1_700_000_000_000,
        })["position"]
        # Leg 1: close 25% (0.025) at 104,000 -> weighted exit = 104,000
        leg1 = self.store.close_position(pos["id"], {
            "exitPrice": 104000,
            "ratio": 0.25,
            "timeMs": 1_700_000_060_000,
        })["position"]
        self.assertAlmostEqual(leg1["exitPrice"], 104000.0)
        # Leg 2: close 50% of remaining 0.075 (= 0.0375) at 108,000 -> weighted = (104000*0.25 + 108000*0.375)/0.625 = 106,400
        leg2 = self.store.close_position(pos["id"], {
            "exitPrice": 108000,
            "ratio": 0.5,
            "timeMs": 1_700_000_120_000,
        })["position"]
        self.assertAlmostEqual(leg2["exitPrice"], 106400.0)
        # Leg 3: close final 0.0375 at 100,000 -> weighted = (106400*0.625 + 100000*0.375)/1.0 = 104,000
        leg3 = self.store.close_position(pos["id"], {
            "exitPrice": 100000,
            "ratio": 1.0,
            "timeMs": 1_700_000_180_000,
            "closeReason": "SL",
        })["position"]
        self.assertEqual(leg3["status"], "CLOSED")
        self.assertAlmostEqual(leg3["exitPrice"], 104000.0)
        self.assertAlmostEqual(leg3["quantity"], 0.0375)
        self.assertAlmostEqual(leg3["initialQuantity"], 0.1)

    def test_manual_close_and_archive_respect_isolation_and_quote_times(self):
        for side, price in (("LONG", 70), ("SHORT", 130)):
            self.store.reset_account()
            pos = self.store.place_order(dict(
                market="perpetual", symbol="BTCUSDT", side=side, margin=1000,
                price=100, leverage=50, timeMs=1000,
            ))["position"]
            with self.assertRaises(ValueError):
                self.store.close_position(pos["id"], {"timeMs": 999, "exitPrice": 100})
            archive = dict(title="test", saveMode="archive_reset", closeOpenPositions=True, timeMs=2000)
            with self.assertRaisesRegex(ValueError, "缺少"):
                self.store.save_record(archive)
            self.assertEqual(len(self.store.get_state()["openPositions"]), 1)
            if side == "LONG":
                result = self.store.close_position(pos["id"], {"exitPrice": price, "ratio": 0.25, "timeMs": 1500})
                closed = result["position"]
                self.assertAlmostEqual(result["state"]["account"]["balance"], 8972.5)
            else:
                result = self.store.save_record(dict(archive, markPrices={"perpetual:BTCUSDT": price},
                                                     markTimes={"perpetual:BTCUSDT": 1500}))
                closed = result["record"]["trades"][0]
                self.assertAlmostEqual(result["record"]["finalEquity"], 8972.5)
            self.assertEqual(closed["status"], "LIQUIDATED")
            self.assertEqual(closed["closedAtMs"], 1500)
            self.assertAlmostEqual(closed["realizedPnl"], -1027.5)

    def test_invalid_fill_rolls_back_batch_and_partial_close_updates_snapshot(self):
        order = dict(market="cfd", symbol="XAUUSD", side="LONG", price=100, margin=100, leverage=10, timeMs=1000)
        pos = self.store.place_order(order)["position"]
        pending = self.store.place_order(dict(order, orderType="LIMIT", limitPrice=98))["order"]
        for time_ms, price in ((999, 98), (1100, 99)):
            with self.assertRaises(ValueError):
                self.store.settle({"events": [
                    dict(type="CLOSE_POSITION", positionId=pos["id"], exitPrice=101, timeMs=1100),
                    dict(type="FILL_ORDER", orderId=pending["id"], fillPrice=price, timeMs=time_ms),
                ]})
        partial = self.store.close_position(pos["id"], dict(exitPrice=102, timeMs=1200, ratio=0.5))
        with self.assertRaises(ValueError):
            self.store.close_position(pos["id"], dict(exitPrice=101, timeMs=1150))
        rec = self.store.save_record(dict(title="snapshot", saveMode="snapshot", timeMs=1300,
                                          markPrices={"cfd:XAUUSD": 103}))["record"]
        self.assertAlmostEqual(rec["totalFees"], 1510 * 0.00055)
        self.assertAlmostEqual(rec["realizedPnl"], 10 - rec["totalFees"])
        self.assertAlmostEqual(rec["finalEquity"], 10000 + rec["realizedPnl"] + 15)
        self.assertEqual(rec["equityCurve"][-1]["equity"], rec["finalEquity"])
        self.assertEqual(self.store.get_state()["equityCurve"], partial["state"]["equityCurve"])

    def test_margin_availability_and_limit_order_lifecycle(self):
        # Insufficient margin on MARKET
        with self.assertRaisesRegex(ValueError, "可用保证金不足"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "BTCUSDT",
                "side": "LONG",
                "orderType": "MARKET",
                "leverage": 10,
                "margin": 10000,  # margin + fee > 10000
                "price": 100000,
                "timeMs": 1_700_000_000_000,
            })

        # Place LIMIT order locking 6000 U margin
        o1 = self.store.place_order({
            "market": "cfd",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 6000,
            "limitPrice": 2700,
            "tpPrice": 2600,
            "slPrice": 2750,
            "timeMs": 1_700_000_000_000,
        })
        order = o1["order"]
        self.assertEqual(set(order.keys()), ORDER_KEYS)
        self.assertEqual(order["status"], "PENDING")
        self.assertAlmostEqual(o1["state"]["account"]["balance"], 10000.0)

        # Second order needing 4500 U should fail (only 4000 available)
        with self.assertRaisesRegex(ValueError, "可用保证金不足"):
            self.store.place_order({
                "market": "cfd",
                "symbol": "F",
                "side": "LONG",
                "orderType": "LIMIT",
                "leverage": 2,
                "margin": 4500,
                "limitPrice": 11.5,
                "timeMs": 1_700_000_010_000,
            })

        # Cancel order releases margin
        canceled = self.store.cancel_order(order["id"])
        self.assertEqual(canceled["state"]["pendingOrders"], [])
        with self.assertRaisesRegex(ValueError, "无法撤销"):
            self.store.cancel_order(order["id"])

        # Now single-letter CFD stock order succeeds
        o2 = self.store.place_order({
            "market": "cfd",
            "symbol": "F",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 2,
            "margin": 4500,
            "limitPrice": 11.5,
            "timeMs": 1_700_000_020_000,
        })
        self.assertEqual(o2["order"]["symbol"], "F")

    def test_settle_limit_fill_same_candle_close_liquidation_and_idempotency(self):
        # 1. LIMIT order filled with gap fill + immediate SL on same candle via order:<orderId>
        lim = self.store.place_order({
            "market": "perpetual",
            "symbol": "ETHUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 10,
            "margin": 1000,
            "limitPrice": 3000,
            "tpPrice": 3200,
            "slPrice": 2900,
            "timeMs": 1_700_000_000_000,
        })["order"]

        events = [
            {
                "type": "FILL_ORDER",
                "orderId": lim["id"],
                "fillPrice": 2980,
                "timeMs": 1_700_000_060_000,
            },
            {
                "type": "CLOSE_POSITION",
                "positionId": f"order:{lim['id']}",
                "exitPrice": 2900,
                "timeMs": 1_700_000_060_000,
                "closeReason": "TP_SL_CONFLICT_SL",
            },
        ]
        settled = self.store.settle({"events": events})
        self.assertEqual(settled["appliedCount"], 2)
        self.assertEqual(settled["state"]["pendingOrders"], [])
        self.assertEqual(settled["state"]["openPositions"], [])
        self.assertEqual(len(settled["state"]["closedPositions"]), 1)
        closed = settled["state"]["closedPositions"][0]
        self.assertEqual(closed["closeReason"], "TP_SL_CONFLICT_SL")
        self.assertAlmostEqual(closed["entryPrice"], 2980.0)
        self.assertAlmostEqual(closed["liqPrice"], compute_isolated_liq_price("LONG", 2980.0, 10.0))
        # Maker fee = 10000 * 0.0002 = 2.0
        self.assertAlmostEqual(closed["openFee"], 2.0)

        # Re-sending identical settle batch is idempotent
        again = self.store.settle({"events": events})
        self.assertEqual(again["appliedCount"], 0)
        self.assertAlmostEqual(
            again["state"]["account"]["balance"],
            settled["state"]["account"]["balance"],
        )

        # 2. Liquidation caps isolated loss at -margin with closeFee=0
        bal_before = again["state"]["account"]["balance"]
        pos = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 20,
            "margin": 1000,
            "price": 100000,
            "timeMs": 1_700_000_120_000,
        })["position"]
        bal_after_open = bal_before - pos["openFee"]
        liq_res = self.store.settle({
            "events": [
                {
                    "type": "CLOSE_POSITION",
                    "positionId": pos["id"],
                    "exitPrice": 50000,  # massive crash gap well below liq price
                    "timeMs": 1_700_000_180_000,
                    "closeReason": "LIQUIDATION",
                }
            ]
        })
        self.assertEqual(liq_res["appliedCount"], 1)
        liq_pos = liq_res["state"]["closedPositions"][0]
        self.assertEqual(liq_pos["status"], "LIQUIDATED")
        self.assertEqual(liq_pos["closeReason"], "LIQUIDATION")
        self.assertAlmostEqual(liq_pos["closeFee"], 0.0)
        self.assertAlmostEqual(liq_pos["realizedPnl"], -1000.0 - pos["openFee"])
        self.assertAlmostEqual(liq_res["state"]["account"]["balance"], bal_after_open - 1000.0)

    def test_modify_position_trailing_sl_and_closed_note(self):
        pos = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 50000,
            "timeMs": 1_700_000_000_000,
        })["position"]

        # Trailing SL in profit (above entryPrice 50000, below tpPrice 60000) is allowed
        mod = self.store.modify_position(pos["id"], {
            "tpPrice": 60000,
            "slPrice": 52000,
            "note": "trailing stop",
        })
        self.assertAlmostEqual(mod["position"]["tpPrice"], 60000.0)
        self.assertAlmostEqual(mod["position"]["slPrice"], 52000.0)
        self.assertEqual(mod["position"]["note"], "trailing stop")

        # LONG rejects tp <= sl
        with self.assertRaisesRegex(ValueError, "多单止盈价必须高于止损价"):
            self.store.modify_position(pos["id"], {"tpPrice": 51000, "slPrice": 52000})

        # Clear TP/SL with null
        cleared = self.store.modify_position(pos["id"], {"tpPrice": None, "slPrice": None})
        self.assertIsNone(cleared["position"]["tpPrice"])
        self.assertIsNone(cleared["position"]["slPrice"])

        # Close position, then verify note edit works while tp/sl edit is rejected
        self.store.close_position(pos["id"], {"exitPrice": 53000, "timeMs": 1_700_000_060_000})
        note_updated = self.store.modify_position(pos["id"], {"note": "post-trade review"})
        self.assertEqual(note_updated["position"]["note"], "post-trade review")
        with self.assertRaisesRegex(ValueError, "已平仓位不可修改"):
            self.store.modify_position(pos["id"], {"tpPrice": 55000})

    def test_save_records_snapshot_and_archive_reset_and_crud(self):
        # Customize account settings to verify archive_reset preserves them
        self.store.update_settings({"feeMaker": 0.0001, "feeTaker": 0.0004, "defaultLeverage": 15})

        # Trade 1: Perpetual win
        p1 = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 100000,
            "timeMs": 1_700_000_000_000,
        })["position"]
        self.store.close_position(p1["id"], {"exitPrice": 104000, "timeMs": 1_700_000_060_000})

        # Trade 2: CFD open position + pending order
        self.store.place_order({
            "market": "cfd",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 2700,
            "timeMs": 1_700_000_120_000,
        })
        self.store.place_order({
            "market": "cfd",
            "symbol": "NAS100",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 500,
            "limitPrice": 20000,
            "timeMs": 1_700_000_130_000,
        })

        # Snapshot keeps active account intact
        snap = self.store.save_record({
            "title": "Mid-session snapshot",
            "summaryNote": "Holding gold short",
            "saveMode": "snapshot",
            "markPrices": {"cfd:XAUUSD": 2673},  # +1% -> +100 U unrealized
            "timeMs": 1_700_000_180_000,
            "context": {"market": "cfd", "symbol": "XAUUSD", "timeframe": "15"},
        })
        rec_snap = snap["record"]
        self.assertEqual(set(rec_snap.keys()), SAVED_RECORD_FULL_KEYS)
        self.assertEqual(rec_snap["saveMode"], "snapshot")
        self.assertEqual(rec_snap["tradeCount"], 1)
        self.assertEqual(rec_snap["winCount"], 1)
        self.assertEqual(rec_snap["lossCount"], 0)
        self.assertIsNone(rec_snap["profitFactor"])
        self.assertEqual(len(snap["state"]["openPositions"]), 1)
        self.assertEqual(len(snap["state"]["pendingOrders"]), 1)

        # archive_reset without closeOpenPositions must fail with exact message
        with self.assertRaisesRegex(
            ValueError,
            "存在未平仓位或挂单，请先平仓或勾选自动结算后再归档重置",
        ):
            self.store.save_record({
                "title": "Should fail",
                "saveMode": "archive_reset",
                "closeOpenPositions": False,
                "timeMs": 1_700_000_240_000,
            })

        # archive_reset with closeOpenPositions=True closes open position at markPrices (loss) and cancels pending
        archived = self.store.save_record({
            "title": "Round 1 Archive",
            "summaryNote": "Good discipline",
            "saveMode": "archive_reset",
            "closeOpenPositions": True,
            "markPrices": {"cfd:XAUUSD": 2727},  # -1% -> -100 U gross loss
            "timeMs": 1_700_000_240_000,
        })
        rec_arch = archived["record"]
        self.assertEqual(rec_arch["saveMode"], "archive_reset")
        self.assertEqual(rec_arch["tradeCount"], 2)
        self.assertEqual(rec_arch["winCount"], 1)
        self.assertEqual(rec_arch["lossCount"], 1)
        self.assertAlmostEqual(rec_arch["winRatePct"], 50.0)
        self.assertIsNotNone(rec_arch["profitFactor"])
        self.assertGreater(rec_arch["profitFactor"], 1.0)
        self.assertGreater(rec_arch["maxDrawdownPct"], 0.0)
        self.assertEqual(rec_arch["markets"], ["cfd", "perpetual"])
        self.assertEqual(rec_arch["symbols"], ["BTCUSDT", "XAUUSD"])
        self.assertEqual(len(rec_arch["trades"]), 2)
        self.assertTrue(any(t["closeReason"] == "ARCHIVE_CLOSE" for t in rec_arch["trades"]))

        # Active account is reset to 10,000 U, fees & leverage preserved, saved records preserved
        new_state = archived["state"]
        self.assertAlmostEqual(new_state["account"]["balance"], 10000.0)
        self.assertAlmostEqual(new_state["account"]["feeMaker"], 0.0001)
        self.assertAlmostEqual(new_state["account"]["feeTaker"], 0.0004)
        self.assertAlmostEqual(new_state["account"]["defaultLeverage"], 15.0)
        self.assertEqual(new_state["openPositions"], [])
        self.assertEqual(new_state["closedPositions"], [])
        self.assertEqual(new_state["pendingOrders"], [])
        self.assertEqual(len(new_state["equityCurve"]), 1)
        self.assertEqual(new_state["equityCurve"][0]["eventType"], "INIT")
        self.assertEqual(len(new_state["savedRecords"]), 2)
        self.assertEqual(set(new_state["savedRecords"][0].keys()), SAVED_RECORD_SUMMARY_KEYS)

        # Record get, update, delete
        fetched = self.store.get_record(rec_arch["id"])
        self.assertEqual(fetched["title"], "Round 1 Archive")
        updated = self.store.update_record(rec_arch["id"], {
            "title": "Round 1 Renamed",
            "summaryNote": "Updated review notes",
        })
        self.assertEqual(updated["record"]["title"], "Round 1 Renamed")
        self.assertEqual(updated["record"]["summaryNote"], "Updated review notes")
        deleted = self.store.delete_record(rec_arch["id"])
        self.assertEqual(deleted, {"deleted": True})
        with self.assertRaises(SimTradingNotFoundError):
            self.store.get_record(rec_arch["id"])

    def test_storage_backup_and_restore_includes_sim_tables(self):
        for table in (
            "sim_accounts",
            "sim_positions",
            "sim_orders",
            "sim_equity_snapshots",
            "sim_saved_records",
        ):
            self.assertIn(table, storage_admin.ASSET_TABLES)

        p = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 90000,
            "timeMs": 1_700_000_000_000,
        })["position"]
        self.store.close_position(p["id"], {"exitPrice": 91000, "timeMs": 1_700_000_060_000})
        saved = self.store.save_record({
            "title": "Backup Round",
            "saveMode": "snapshot",
            "timeMs": 1_700_000_120_000,
        })["record"]

        backup = study_server.export_workspace_backup()
        self.assertEqual(len(backup["tables"]["sim_accounts"]), 1)
        self.assertEqual(len(backup["tables"]["sim_positions"]), 1)
        self.assertEqual(len(backup["tables"]["sim_saved_records"]), 1)

        # A populated local ledger survives a merge, while saved records still restore.
        self.store.delete_record(saved["id"])
        local = self.store.place_order(dict(
            market="cfd", symbol="XAUUSD", side="SHORT", price=2500, margin=250,
            timeMs=1_700_000_180_000,
        ))["state"]
        result = study_server.restore_workspace_backup(backup)
        self.assertTrue(any("本机模拟账户" in w for w in result["warnings"]))
        merged = self.store.get_state()
        for key in ("account", "openPositions", "closedPositions", "pendingOrders", "equityCurve"):
            self.assertEqual(merged[key], local[key])
        self.assertEqual(merged["savedRecords"][0]["id"], saved["id"])

        # A reset account has a different INIT id. It must not create a second curve.
        empty = self.store.reset_account()["state"]
        incomplete = dict(backup, tables=dict(backup["tables"]))
        incomplete["tables"].pop("sim_positions")
        result = study_server.restore_workspace_backup(incomplete)
        self.assertTrue(any("不完整" in w for w in result["warnings"]))
        self.assertEqual(self.store.get_state(), empty)
        study_server.restore_workspace_backup(backup)
        self.assertEqual(self.store.get_state()["equityCurve"], saved["equityCurve"])

        # Restore into a fresh database
        fresh_db = Path(self.temporary_directory.name) / "restored.sqlite"
        study_server.DATABASE_FILE = fresh_db
        study_server.initialize_database()
        result = study_server.restore_workspace_backup(backup)
        self.assertTrue(result["ok"])
        restored_state = self.store.get_state()
        self.assertEqual(len(restored_state["closedPositions"]), 1)
        self.assertEqual(len(restored_state["savedRecords"]), 1)
        self.assertEqual(restored_state["savedRecords"][0]["id"], saved["id"])

        # Storage summary reports simSavedRecords count
        summary = study_server.get_storage_summary()
        self.assertEqual(summary["assets"]["simSavedRecords"], 1)

        # Backup/restore preserves exness quote_source on both positions and orders
        exness_db = Path(self.temporary_directory.name) / "exness-src.sqlite"
        study_server.DATABASE_FILE = exness_db
        study_server.initialize_database()
        self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 2700,
            "timeMs": 1_700_000_000_000,
        })
        self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "BTCUSD",
            "side": "SHORT",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 300,
            "limitPrice": 95000,
            "timeMs": 1_700_000_010_000,
        })
        exness_backup = study_server.export_workspace_backup()
        self.assertEqual(exness_backup["tables"]["sim_positions"][0]["quote_source"], "exness")
        self.assertEqual(exness_backup["tables"]["sim_orders"][0]["quote_source"], "exness")

        exness_restore_db = Path(self.temporary_directory.name) / "exness-restored.sqlite"
        study_server.DATABASE_FILE = exness_restore_db
        study_server.initialize_database()
        res_ex = study_server.restore_workspace_backup(exness_backup)
        self.assertEqual(res_ex["warnings"], [])
        st_ex = self.store.get_state()
        self.assertEqual(st_ex["openPositions"][0]["quoteSource"], "exness")
        self.assertEqual(st_ex["pendingOrders"][0]["quoteSource"], "exness")

        # Legacy backup without quote_source column still restores cleanly
        legacy_backup = json.loads(json.dumps(backup))
        for row in legacy_backup["tables"]["sim_positions"]:
            row.pop("quote_source", None)
        for row in legacy_backup["tables"]["sim_orders"]:
            row.pop("quote_source", None)
        legacy_restore_db = Path(self.temporary_directory.name) / "legacy-backup-restored.sqlite"
        study_server.DATABASE_FILE = legacy_restore_db
        study_server.initialize_database()
        res_legacy = study_server.restore_workspace_backup(legacy_backup)
        self.assertEqual(res_legacy["warnings"], [])
        st_legacy = self.store.get_state()
        self.assertEqual(len(st_legacy["closedPositions"]), 1)
        self.assertEqual(st_legacy["closedPositions"][0]["quoteSource"], "bybit")

    def test_quote_source_validation_and_isolation(self):
        # Perpetual defaults to bybit and rejects gate/exness
        perp = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 100000,
            "timeMs": 1_700_000_000_000,
        })["position"]
        self.assertEqual(perp["quoteSource"], "bybit")

        for bad_source in ("gate", "exness", "unknown"):
            with self.assertRaisesRegex(ValueError, "bybit"):
                self.store.place_order({
                    "market": "perpetual",
                    "quoteSource": bad_source,
                    "symbol": "BTCUSDT",
                    "side": "LONG",
                    "margin": 100,
                    "price": 100000,
                    "timeMs": 1_700_000_001_000,
                })

        # CFD defaults to gate, accepts gate/exness, rejects bybit
        gate_pos = self.store.place_order({
            "market": "cfd",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 2700,
            "timeMs": 1_700_000_002_000,
        })["position"]
        self.assertEqual(gate_pos["quoteSource"], "gate")

        exness_pos = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 2698,
            "timeMs": 1_700_000_003_000,
        })["position"]
        self.assertEqual(exness_pos["quoteSource"], "exness")

        with self.assertRaisesRegex(ValueError, "gate 或 exness"):
            self.store.place_order({
                "market": "cfd",
                "quoteSource": "bybit",
                "symbol": "XAUUSD",
                "side": "LONG",
                "margin": 100,
                "price": 2700,
                "timeMs": 1_700_000_004_000,
            })

        # LIMIT order with exness keeps quoteSource after settle FILL_ORDER
        exness_lim = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAGUSD",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 400,
            "limitPrice": 30.0,
            "timeMs": 1_700_000_005_000,
        })["order"]
        self.assertEqual(exness_lim["quoteSource"], "exness")
        settled = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": exness_lim["id"],
                    "fillPrice": 29.8,
                    "timeMs": 1_700_000_060_000,
                }
            ]
        })
        filled_pos = next(
            p for p in settled["state"]["openPositions"] if p["symbol"] == "XAGUSD"
        )
        self.assertEqual(filled_pos["quoteSource"], "exness")

    def test_legacy_sim_tables_without_quote_source_migrate_idempotently(self):
        legacy_db = Path(self.temporary_directory.name) / "legacy-sim-no-qs.sqlite"
        conn = sqlite3.connect(legacy_db)
        conn.executescript(
            """
            CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE cfd_cache_ranges (
                symbol TEXT NOT NULL, interval TEXT NOT NULL,
                start_timestamp INTEGER NOT NULL, end_timestamp INTEGER NOT NULL,
                fetched_at REAL NOT NULL,
                PRIMARY KEY (symbol, interval, start_timestamp, end_timestamp)
            );
            CREATE TABLE position_fills (
                venue TEXT NOT NULL, exec_id TEXT NOT NULL, chart_symbol TEXT NOT NULL,
                side TEXT NOT NULL, time_ms INTEGER NOT NULL, synced_at TEXT NOT NULL,
                PRIMARY KEY (venue, exec_id)
            );
            CREATE TABLE exchange_positions (
                venue TEXT NOT NULL, position_id TEXT NOT NULL, unified_symbol TEXT NOT NULL,
                chart_symbol TEXT NOT NULL, side TEXT NOT NULL, status TEXT NOT NULL,
                entry_time_ms INTEGER NOT NULL, synced_at TEXT NOT NULL,
                PRIMARY KEY (venue, position_id)
            );
            CREATE TABLE chart_drawings (
                id TEXT PRIMARY KEY, video_id TEXT NOT NULL, symbol TEXT NOT NULL,
                interval TEXT NOT NULL, tool_type TEXT NOT NULL, tool_json TEXT NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE sim_accounts (
                id TEXT PRIMARY KEY, initial_balance REAL NOT NULL DEFAULT 10000.0,
                balance REAL NOT NULL, fee_maker REAL NOT NULL DEFAULT 0.0002,
                fee_taker REAL NOT NULL DEFAULT 0.00055, default_leverage REAL NOT NULL DEFAULT 10.0,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE sim_positions (
                id TEXT PRIMARY KEY, account_id TEXT NOT NULL, market TEXT NOT NULL,
                symbol TEXT NOT NULL, side TEXT NOT NULL, status TEXT NOT NULL,
                leverage REAL NOT NULL, margin REAL NOT NULL, initial_margin REAL NOT NULL,
                quantity REAL NOT NULL, initial_quantity REAL NOT NULL, entry_price REAL NOT NULL,
                exit_price REAL, tp_price REAL, sl_price REAL, liq_price REAL NOT NULL,
                open_fee REAL NOT NULL DEFAULT 0.0, close_fee REAL NOT NULL DEFAULT 0.0,
                realized_pnl REAL NOT NULL DEFAULT 0.0, risk_amount REAL, close_reason TEXT,
                note TEXT NOT NULL DEFAULT '', opened_at_ms INTEGER NOT NULL, closed_at_ms INTEGER,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE sim_orders (
                id TEXT PRIMARY KEY, account_id TEXT NOT NULL, market TEXT NOT NULL,
                symbol TEXT NOT NULL, side TEXT NOT NULL, order_type TEXT NOT NULL DEFAULT 'LIMIT',
                status TEXT NOT NULL, limit_price REAL NOT NULL, leverage REAL NOT NULL,
                margin REAL NOT NULL, quantity REAL NOT NULL, tp_price REAL, sl_price REAL,
                risk_amount REAL, created_at_ms INTEGER NOT NULL, filled_at_ms INTEGER,
                cancelled_at_ms INTEGER, position_id TEXT, created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE sim_equity_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,
                time_ms INTEGER NOT NULL, balance REAL NOT NULL, equity REAL NOT NULL,
                event_type TEXT NOT NULL, ref_id TEXT, created_at TEXT NOT NULL
            );
            INSERT INTO sim_accounts VALUES (
                'default', 10000.0, 9994.5, 0.0002, 0.00055, 10.0,
                '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'
            );
            INSERT INTO sim_equity_snapshots (account_id, time_ms, balance, equity, event_type, ref_id, created_at)
            VALUES ('default', 1700000000000, 10000.0, 10000.0, 'INIT', NULL, '2025-01-01T00:00:00Z');
            INSERT INTO sim_positions VALUES (
                'pos-perp', 'default', 'perpetual', 'BTCUSDT', 'LONG', 'OPEN',
                10.0, 1000.0, 1000.0, 0.1, 0.1, 100000.0,
                NULL, NULL, NULL, 90500.0, 5.5, 0.0, -5.5, NULL, NULL, '',
                1700000000000, NULL, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'
            );
            INSERT INTO sim_positions VALUES (
                'pos-cfd', 'default', 'cfd', 'XAUUSD', 'SHORT', 'OPEN',
                10.0, 500.0, 500.0, 2.0, 2.0, 2500.0,
                NULL, NULL, NULL, 2737.5, 2.75, 0.0, -2.75, NULL, NULL, '',
                1700000001000, NULL, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'
            );
            INSERT INTO sim_orders VALUES (
                'ord-cfd', 'default', 'cfd', 'NAS100', 'LONG', 'LIMIT', 'PENDING',
                20000.0, 5.0, 500.0, 0.125, NULL, NULL, NULL,
                1700000002000, NULL, NULL, NULL, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'
            );
            """
        )
        conn.execute(f"PRAGMA user_version = {WORKSPACE_SCHEMA_VERSION}")
        conn.commit()
        conn.close()

        study_server.DATABASE_FILE = legacy_db
        # Run twice to confirm full idempotency and no user_version bump
        study_server.initialize_database()
        study_server.initialize_database()

        with study_server.read_database() as connection:
            version = int(connection.execute("PRAGMA user_version").fetchone()[0])
            self.assertEqual(version, WORKSPACE_SCHEMA_VERSION)
            pos_cols = {row[1] for row in connection.execute("PRAGMA table_info(sim_positions)")}
            ord_cols = {row[1] for row in connection.execute("PRAGMA table_info(sim_orders)")}
            self.assertIn("quote_source", pos_cols)
            self.assertIn("quote_source", ord_cols)

        state = self.store.get_state()
        by_id = {p["id"]: p for p in state["openPositions"]}
        self.assertEqual(by_id["pos-perp"]["quoteSource"], "bybit")
        self.assertEqual(by_id["pos-cfd"]["quoteSource"], "gate")
        self.assertEqual(state["pendingOrders"][0]["id"], "ord-cfd")
        self.assertEqual(state["pendingOrders"][0]["quoteSource"], "gate")

        # Filling migrated order normalizes quote_source onto resulting position
        filled = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": "ord-cfd",
                    "fillPrice": 20000.0,
                    "timeMs": 1_700_000_060_000,
                }
            ]
        })
        nas_pos = next(p for p in filled["state"]["openPositions"] if p["symbol"] == "NAS100")
        self.assertEqual(nas_pos["quoteSource"], "gate")

    def test_modify_order_price_tpsl_and_funding_check(self):
        # Large margin (9000 U @ 10x reserves 9018 U) proves old reservation is credited back
        order = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 10,
            "margin": 9000,
            "limitPrice": 100000,
            "tpPrice": 110000,
            "slPrice": 95000,
            "timeMs": 1_700_000_000_000,
        })["order"]

        # Modify limitPrice only -> recomputes quantity, keeps TP/SL
        mod1 = self.store.modify_order(order["id"], {"limitPrice": 98000})
        o1 = mod1["order"]
        self.assertAlmostEqual(o1["limitPrice"], 98000.0)
        self.assertAlmostEqual(o1["quantity"], 90000.0 / 98000.0)
        self.assertAlmostEqual(o1["tpPrice"], 110000.0)
        self.assertAlmostEqual(o1["slPrice"], 95000.0)

        # Modify TP/SL only -> preserves limitPrice & quantity
        mod2 = self.store.modify_order(order["id"], {"tpPrice": 108000, "slPrice": 94000})
        o2 = mod2["order"]
        self.assertAlmostEqual(o2["limitPrice"], 98000.0)
        self.assertAlmostEqual(o2["quantity"], 90000.0 / 98000.0)
        self.assertAlmostEqual(o2["tpPrice"], 108000.0)
        self.assertAlmostEqual(o2["slPrice"], 94000.0)

        # Reject invalid limitPrice that makes existing TP invalid (108000 <= 109000)
        with self.assertRaisesRegex(ValueError, "多单止盈价必须高于入场价"):
            self.store.modify_order(order["id"], {"limitPrice": 109000})

        # Reject limitPrice whose new liq_price (105000 * 0.905 = 95025) passes existing SL (94000)
        with self.assertRaisesRegex(ValueError, "强平前触发"):
            self.store.modify_order(order["id"], {"limitPrice": 105000})

        # Reject invalid SL direction on LONG
        with self.assertRaisesRegex(ValueError, "多单止损价必须低于入场价"):
            self.store.modify_order(order["id"], {"slPrice": 98000})

        # Clear TP and SL with None
        cleared = self.store.modify_order(order["id"], {"tpPrice": None, "slPrice": None})
        self.assertIsNone(cleared["order"]["tpPrice"])
        self.assertIsNone(cleared["order"]["slPrice"])

        # Reject clearing limitPrice, empty payload, or unsupported field
        with self.assertRaises(ValueError):
            self.store.modify_order(order["id"], {"limitPrice": None})
        with self.assertRaises(ValueError):
            self.store.modify_order(order["id"], {})
        with self.assertRaises(ValueError):
            self.store.modify_order(order["id"], {"leverage": 20})

        # Raising maker fee does not block modifying existing pending order price/TP/SL
        self.store.update_settings({"feeMaker": 0.02})  # needs 9000 + 1800 = 10800 > 10000
        mod_after_fee = self.store.modify_order(order["id"], {"limitPrice": 97000})["order"]
        self.assertAlmostEqual(mod_after_fee["limitPrice"], 97000.0)
        self.store.update_settings({"feeMaker": 0.0002})

        # SHORT order validation
        self.store.cancel_order(order["id"])
        with self.assertRaisesRegex(ValueError, "无法修改"):
            self.store.modify_order(order["id"], {"limitPrice": 96000})
        with self.assertRaises(SimTradingNotFoundError):
            self.store.modify_order("nonexistent-order", {"limitPrice": 96000})

        short_ord = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "LIMIT",
            "leverage": 10,
            "margin": 500,
            "limitPrice": 2700,
            "tpPrice": 2650,
            "slPrice": 2750,
            "timeMs": 1_700_000_010_000,
        })["order"]
        with self.assertRaisesRegex(ValueError, "空单止盈价必须低于入场价"):
            self.store.modify_order(short_ord["id"], {"tpPrice": 2700})
        with self.assertRaisesRegex(ValueError, "空单止损价必须高于入场价"):
            self.store.modify_order(short_ord["id"], {"slPrice": 2690})
        with self.assertRaisesRegex(ValueError, "强平前触发"):
            self.store.modify_order(short_ord["id"], {"slPrice": 2960})  # liq = 2700 * 1.095 = 2956.5
        mod_short = self.store.modify_order(short_ord["id"], {
            "limitPrice": 2720,
            "tpPrice": 2660,
            "slPrice": 2780,
        })["order"]
        self.assertAlmostEqual(mod_short["limitPrice"], 2720.0)
        self.assertAlmostEqual(mod_short["quantity"], 5000.0 / 2720.0)
        self.assertEqual(mod_short["quoteSource"], "exness")

    def test_modify_position_mark_price_inversion_and_breakeven_sl(self):
        # LONG position: entry=100, leverage=10 -> liq=90.5
        long_pos = self.store.place_order({
            "market": "perpetual",
            "symbol": "SOLUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 100,
            "timeMs": 1_700_000_000_000,
        })["position"]

        # With markPrice=106: breakeven SL (100) and profit-locking SL (103) are allowed
        be = self.store.modify_position(long_pos["id"], {"slPrice": 100, "markPrice": 106})
        self.assertAlmostEqual(be["position"]["slPrice"], 100.0)
        lock = self.store.modify_position(long_pos["id"], {
            "slPrice": 103,
            "tpPrice": 115,
            "markPrice": 106,
        })
        self.assertAlmostEqual(lock["position"]["slPrice"], 103.0)
        self.assertAlmostEqual(lock["position"]["tpPrice"], 115.0)

        # Reject inverted TP (<= markPrice) and inverted SL (>= markPrice)
        with self.assertRaisesRegex(ValueError, "多单止盈价必须高于当前价"):
            self.store.modify_position(long_pos["id"], {"tpPrice": 106, "markPrice": 106})
        with self.assertRaisesRegex(ValueError, "多单止损价必须低于当前价"):
            self.store.modify_position(long_pos["id"], {"slPrice": 106, "markPrice": 106})
        with self.assertRaisesRegex(ValueError, "强平前触发"):
            self.store.modify_position(long_pos["id"], {"slPrice": 90.0, "markPrice": 95})

        # Clearing TP/SL or updating note with markPrice succeeds
        self.store.modify_position(long_pos["id"], {"tpPrice": None, "slPrice": None, "markPrice": 106})
        noted = self.store.modify_position(long_pos["id"], {"note": "moving stop", "markPrice": 106})
        self.assertEqual(noted["position"]["note"], "moving stop")

        # Reject markPrice-only payload or non-positive markPrice
        with self.assertRaises(ValueError):
            self.store.modify_position(long_pos["id"], {"markPrice": 106})
        with self.assertRaises(ValueError):
            self.store.modify_position(long_pos["id"], {"tpPrice": 110, "markPrice": 0})

        # SHORT position: entry=100, leverage=10 -> liq=109.5
        short_pos = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 100,
            "timeMs": 1_700_000_010_000,
        })["position"]
        # With markPrice=94: breakeven SL (100) and profit-locking SL (97) are allowed
        mod_short = self.store.modify_position(short_pos["id"], {
            "slPrice": 97,
            "tpPrice": 88,
            "markPrice": 94,
        })
        self.assertAlmostEqual(mod_short["position"]["slPrice"], 97.0)
        self.assertAlmostEqual(mod_short["position"]["tpPrice"], 88.0)

        with self.assertRaisesRegex(ValueError, "空单止盈价必须低于当前价"):
            self.store.modify_position(short_pos["id"], {"tpPrice": 94, "markPrice": 94})
        with self.assertRaisesRegex(ValueError, "空单止损价必须高于当前价"):
            self.store.modify_position(short_pos["id"], {"slPrice": 94, "markPrice": 94})
        with self.assertRaisesRegex(ValueError, "强平前触发"):
            self.store.modify_position(short_pos["id"], {"slPrice": 110, "markPrice": 105})

        # Closed position still allows note edit even if markPrice is included
        self.store.close_position(short_pos["id"], {"exitPrice": 92, "timeMs": 1_700_000_060_000})
        closed_note = self.store.modify_position(short_pos["id"], {
            "note": "closed review",
            "markPrice": 92,
        })
        self.assertEqual(closed_note["position"]["note"], "closed review")

    def test_save_record_scoped_and_legacy_mark_keys_and_exness_isolation(self):
        # Open perpetual (bybit), cfd (gate), and cfd (exness) on same symbol XAUUSD
        self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 100000,
            "timeMs": 1_700_000_000_000,
        })
        self.store.place_order({
            "market": "cfd",
            "quoteSource": "gate",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 2500,
            "timeMs": 1_700_000_000_000,
        })
        self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 2500,
            "timeMs": 1_700_000_000_000,
        })

        # Exness must NOT fall back to legacy cfd:XAUUSD key
        with self.assertRaisesRegex(ValueError, "缺少"):
            self.store.save_record({
                "title": "Missing Exness Scoped Quote",
                "saveMode": "snapshot",
                "markPrices": {
                    "perpetual:BTCUSDT": 101000,
                    "cfd:XAUUSD": 2525,
                },
                "timeMs": 1_700_000_060_000,
            })

        # Legacy keys work for bybit/gate while exness uses scoped key; scoped overrides legacy
        snap = self.store.save_record({
            "title": "Mixed Scoped And Legacy Keys",
            "saveMode": "snapshot",
            "markPrices": {
                "perpetual:BTCUSDT": 101000,         # legacy fallback for bybit (+100 U)
                "cfd:XAUUSD": 2400,                  # legacy key ignored because scoped key exists
                "cfd:gate:XAUUSD": 2525,             # scoped key for gate (+100 U)
                "cfd:exness:XAUUSD": 2550,           # scoped key for exness (+200 U)
            },
            "markTimes": {
                "perpetual:BTCUSDT": 1_700_000_050_000,
                "cfd:XAUUSD": 1_700_000_010_000,
                "cfd:gate:XAUUSD": 1_700_000_055_000,
                "cfd:exness:XAUUSD": 1_700_000_060_000,
            },
            "timeMs": 1_700_000_060_000,
        })["record"]
        # 3 open positions each had open_fee = 10000 * 0.00055 = 5.5 -> balance = 10000 - 16.5 = 9983.5
        # unrealized = 100 + 100 + 200 = 400 -> finalEquity = 10383.5
        self.assertAlmostEqual(snap["finalEquity"], 10383.5)

        # archive_reset closes gate and exness XAUUSD independently with their own markPrices & markTimes
        archived = self.store.save_record({
            "title": "Archive Isolated Sources",
            "saveMode": "archive_reset",
            "closeOpenPositions": True,
            "markPrices": {
                "perpetual:bybit:BTCUSDT": 102000,
                "cfd:gate:XAUUSD": 2510,
                "cfd:exness:XAUUSD": 2540,
            },
            "markTimes": {
                "perpetual:bybit:BTCUSDT": 1_700_000_100_000,
                "cfd:gate:XAUUSD": 1_700_000_110_000,
                "cfd:exness:XAUUSD": 1_700_000_120_000,
            },
            "timeMs": 1_700_000_120_000,
        })["record"]
        trades_by_key = {
            (t["market"], t["quoteSource"], t["symbol"]): t for t in archived["trades"]
        }
        self.assertAlmostEqual(trades_by_key[("perpetual", "bybit", "BTCUSDT")]["exitPrice"], 102000.0)
        self.assertEqual(trades_by_key[("perpetual", "bybit", "BTCUSDT")]["closedAtMs"], 1_700_000_100_000)
        self.assertAlmostEqual(trades_by_key[("cfd", "gate", "XAUUSD")]["exitPrice"], 2510.0)
        self.assertEqual(trades_by_key[("cfd", "gate", "XAUUSD")]["closedAtMs"], 1_700_000_110_000)
        self.assertAlmostEqual(trades_by_key[("cfd", "exness", "XAUUSD")]["exitPrice"], 2540.0)
        self.assertEqual(trades_by_key[("cfd", "exness", "XAUUSD")]["closedAtMs"], 1_700_000_120_000)

    def test_existing_v3_database_upgrades_without_altering_legacy_tables(self):
        legacy_db = Path(self.temporary_directory.name) / "legacy-v3.sqlite"
        conn = sqlite3.connect(legacy_db)
        conn.executescript(
            """
            CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE cfd_cache_ranges (
                symbol TEXT NOT NULL, interval TEXT NOT NULL,
                start_timestamp INTEGER NOT NULL, end_timestamp INTEGER NOT NULL,
                fetched_at REAL NOT NULL,
                PRIMARY KEY (symbol, interval, start_timestamp, end_timestamp)
            );
            CREATE TABLE position_fills (
                venue TEXT NOT NULL, exec_id TEXT NOT NULL, chart_symbol TEXT NOT NULL,
                side TEXT NOT NULL, time_ms INTEGER NOT NULL, synced_at TEXT NOT NULL,
                PRIMARY KEY (venue, exec_id)
            );
            CREATE TABLE exchange_positions (
                venue TEXT NOT NULL, position_id TEXT NOT NULL, unified_symbol TEXT NOT NULL,
                chart_symbol TEXT NOT NULL, side TEXT NOT NULL, status TEXT NOT NULL,
                entry_time_ms INTEGER NOT NULL, synced_at TEXT NOT NULL,
                PRIMARY KEY (venue, position_id)
            );
            CREATE TABLE chart_drawings (
                id TEXT PRIMARY KEY, video_id TEXT NOT NULL, symbol TEXT NOT NULL,
                interval TEXT NOT NULL, tool_type TEXT NOT NULL, tool_json TEXT NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE paper_trades (
                id TEXT PRIMARY KEY, video_id TEXT NOT NULL, symbol TEXT NOT NULL,
                interval TEXT NOT NULL, direction TEXT NOT NULL, entry_price REAL NOT NULL,
                tp_price REAL NOT NULL, sl_price REAL NOT NULL, rr_ratio REAL NOT NULL,
                status TEXT NOT NULL, pnl_r REAL DEFAULT 0, created_at TEXT NOT NULL, closed_at TEXT
            );
            INSERT INTO paper_trades VALUES (
                'legacy-1', '__global__', 'BTCUSDT', '60', 'LONG',
                40000, 42000, 39000, 2.0, 'OPEN', 0, '2025-01-01T00:00:00Z', NULL
            );
            """
        )
        conn.execute(f"PRAGMA user_version = {WORKSPACE_SCHEMA_VERSION}")
        conn.commit()
        conn.close()

        study_server.DATABASE_FILE = legacy_db
        study_server.initialize_database()
        # Legacy paper_trades preserved
        self.assertEqual(len(study_server.get_paper_trades()), 1)
        # New sim trading works immediately
        state = self.store.get_state()
        self.assertAlmostEqual(state["account"]["balance"], 10000.0)

    def test_stop_order_placement_validation_and_taker_fee_reservation(self):
        # 1. Price field priority: triggerPrice > limitPrice > price; markPrice anti-inversion
        buy_stop = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 1000,
            "triggerPrice": 105000,
            "limitPrice": 104000,
            "price": 103000,
            "markPrice": 100000,
            "tpPrice": 115000,
            "slPrice": 99000,
            "riskAmount": 570,
            "timeMs": 1_700_000_000_000,
        })["order"]
        self.assertEqual(set(buy_stop.keys()), ORDER_KEYS)
        self.assertEqual(buy_stop["orderType"], "STOP")
        self.assertEqual(buy_stop["status"], "PENDING")
        self.assertAlmostEqual(buy_stop["limitPrice"], 105000.0)
        self.assertAlmostEqual(buy_stop["quantity"], 10000.0 / 105000.0)

        # Fallback: limitPrice over price; exness quoteSource preserved
        sell_stop = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "limitPrice": 2650,
            "price": 2640,
            "markPrice": 2700,
            "tpPrice": 2550,
            "slPrice": 2720,
            "timeMs": 1_700_000_001_000,
        })["order"]
        self.assertEqual(sell_stop["orderType"], "STOP")
        self.assertEqual(sell_stop["quoteSource"], "exness")
        self.assertAlmostEqual(sell_stop["limitPrice"], 2650.0)

        # Fallback: price only
        fallback_stop = self.store.place_order({
            "market": "perpetual",
            "symbol": "ETHUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 5,
            "margin": 200,
            "price": 3200,
            "timeMs": 1_700_000_002_000,
        })["order"]
        self.assertAlmostEqual(fallback_stop["limitPrice"], 3200.0)

        # markPrice anti-inversion checks for Buy Stop and Sell Stop
        for bad_trigger in (100000, 99500):
            with self.assertRaisesRegex(ValueError, "做多突破价必须高于当前价"):
                self.store.place_order({
                    "market": "perpetual",
                    "symbol": "BTCUSDT",
                    "side": "LONG",
                    "orderType": "STOP",
                    "leverage": 10,
                    "margin": 200,
                    "triggerPrice": bad_trigger,
                    "markPrice": 100000,
                    "timeMs": 1_700_000_003_000,
                })
        for bad_trigger in (2700, 2710):
            with self.assertRaisesRegex(ValueError, "做空突破价必须低于当前价"):
                self.store.place_order({
                    "market": "cfd",
                    "symbol": "XAUUSD",
                    "side": "SHORT",
                    "orderType": "STOP",
                    "leverage": 10,
                    "margin": 200,
                    "triggerPrice": bad_trigger,
                    "markPrice": 2700,
                    "timeMs": 1_700_000_004_000,
                })
        with self.assertRaises(ValueError):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "BTCUSDT",
                "side": "LONG",
                "orderType": "STOP",
                "leverage": 10,
                "margin": 200,
                "triggerPrice": 105000,
                "markPrice": 0,
                "timeMs": 1_700_000_005_000,
            })

        # TP/SL direction and liquidation checks relative to triggerPrice
        with self.assertRaisesRegex(ValueError, "多单止盈价必须高于入场价"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "BTCUSDT",
                "side": "LONG",
                "orderType": "STOP",
                "leverage": 10,
                "margin": 200,
                "triggerPrice": 105000,
                "tpPrice": 105000,
                "timeMs": 1_700_000_006_000,
            })
        with self.assertRaisesRegex(ValueError, "强平前触发"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "BTCUSDT",
                "side": "LONG",
                "orderType": "STOP",
                "leverage": 10,
                "margin": 200,
                "triggerPrice": 100000,
                "slPrice": 90000,  # liq = 90500
                "timeMs": 1_700_000_007_000,
            })

        # 2. Taker fee reservation on STOP orders (higher than maker fee on LIMIT)
        self.store.reset_account()
        # 50x with margin=9800 -> maker reserve = 9800 + 98 = 9898 (fits), taker reserve = 9800 + 269.5 = 10069.5 (exceeds 10000)
        with self.assertRaisesRegex(ValueError, "可用保证金不足"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "BTCUSDT",
                "side": "LONG",
                "orderType": "STOP",
                "leverage": 50,
                "margin": 9800,
                "triggerPrice": 105000,
                "timeMs": 1_700_000_010_000,
            })

        # Mixed STOP + LIMIT reservation: STOP 5000 @ 50x reserves 5000 + 137.5 = 5137.5; remaining = 4862.5
        stop_half = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 50,
            "margin": 5000,
            "triggerPrice": 105000,
            "timeMs": 1_700_000_011_000,
        })["order"]
        # LIMIT 4850 @ 50x needs 4850 + 48.5 = 4898.5 > 4862.5 -> rejected because STOP reserved taker fee
        with self.assertRaisesRegex(ValueError, "可用保证金不足"):
            self.store.place_order({
                "market": "perpetual",
                "symbol": "ETHUSDT",
                "side": "LONG",
                "orderType": "LIMIT",
                "leverage": 50,
                "margin": 4850,
                "limitPrice": 3000,
                "timeMs": 1_700_000_012_000,
            })
        # LIMIT 4800 @ 50x needs 4800 + 48 = 4848 <= 4862.5 -> succeeds
        self.store.place_order({
            "market": "perpetual",
            "symbol": "ETHUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 50,
            "margin": 4800,
            "limitPrice": 3000,
            "timeMs": 1_700_000_013_000,
        })
        self.store.cancel_order(stop_half["id"])

        # Exact max STOP margin including taker fee: 10000 / (1 + 50 * 0.00055)
        self.store.reset_account()
        max_stop_margin = 10000.0 / (1.0 + 50.0 * 0.00055)
        max_stop = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 50,
            "margin": max_stop_margin,
            "triggerPrice": 100000,
            "timeMs": 1_700_000_020_000,
        })["order"]
        settled = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": max_stop["id"],
                    "fillPrice": 100000,
                    "timeMs": 1_700_000_060_000,
                },
                {
                    "type": "CLOSE_POSITION",
                    "positionId": f"order:{max_stop['id']}",
                    "exitPrice": 50000,
                    "timeMs": 1_700_000_060_000,
                    "closeReason": "LIQUIDATION",
                },
            ]
        })
        self.assertEqual(settled["appliedCount"], 2)
        self.assertAlmostEqual(settled["state"]["account"]["balance"], 0.0)

    def test_modify_stop_order_trigger_price_tpsl_and_taker_funding(self):
        # 9000 U @ 10x STOP reserves 9000 + 49.5 = 9049.5
        stop_long = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 9000,
            "triggerPrice": 105000,
            "markPrice": 100000,
            "tpPrice": 115000,
            "slPrice": 99000,
            "timeMs": 1_700_000_000_000,
        })["order"]

        # Modify via triggerPrice with valid markPrice -> recomputes quantity, keeps TP/SL
        mod1 = self.store.modify_order(stop_long["id"], {
            "triggerPrice": 106000,
            "markPrice": 101000,
        })["order"]
        self.assertAlmostEqual(mod1["limitPrice"], 106000.0)
        self.assertAlmostEqual(mod1["quantity"], 90000.0 / 106000.0)
        self.assertAlmostEqual(mod1["tpPrice"], 115000.0)
        self.assertAlmostEqual(mod1["slPrice"], 99000.0)

        # Modify via limitPrice + TP/SL
        mod2 = self.store.modify_order(stop_long["id"], {
            "limitPrice": 104000,
            "tpPrice": 112000,
            "slPrice": 98000,
            "markPrice": 101000,
        })["order"]
        self.assertAlmostEqual(mod2["limitPrice"], 104000.0)
        self.assertAlmostEqual(mod2["quantity"], 90000.0 / 104000.0)
        self.assertAlmostEqual(mod2["tpPrice"], 112000.0)
        self.assertAlmostEqual(mod2["slPrice"], 98000.0)

        # Reject inverted triggerPrice vs markPrice, markPrice-only payload, conflicting price fields
        with self.assertRaisesRegex(ValueError, "做多突破价必须高于当前价"):
            self.store.modify_order(stop_long["id"], {"triggerPrice": 101000, "markPrice": 101000})
        with self.assertRaisesRegex(ValueError, "挂单修改参数无效"):
            self.store.modify_order(stop_long["id"], {"markPrice": 101000})
        with self.assertRaisesRegex(ValueError, "不能不一致"):
            self.store.modify_order(stop_long["id"], {"triggerPrice": 105000, "limitPrice": 106000})

        # Reject triggerPrice making existing SL cross liquidation (108500 * 0.905 = 98192.5 > 98000)
        with self.assertRaisesRegex(ValueError, "强平前触发"):
            self.store.modify_order(stop_long["id"], {"triggerPrice": 108500})

        # Raising feeMaker or feeTaker does not block modifying existing STOP order trigger/TP/SL
        self.store.update_settings({"feeMaker": 0.02})
        still_ok = self.store.modify_order(stop_long["id"], {"tpPrice": 113000})["order"]
        self.assertAlmostEqual(still_ok["tpPrice"], 113000.0)
        self.store.update_settings({"feeMaker": 0.0002, "feeTaker": 0.02})
        still_ok_taker = self.store.modify_order(stop_long["id"], {"triggerPrice": 103000})["order"]
        self.assertAlmostEqual(still_ok_taker["limitPrice"], 103000.0)
        self.store.update_settings({"feeTaker": 0.00055})

        # SHORT STOP modify + markPrice anti-inversion
        self.store.cancel_order(stop_long["id"])
        stop_short = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "triggerPrice": 2650,
            "markPrice": 2700,
            "tpPrice": 2580,
            "slPrice": 2710,
            "timeMs": 1_700_000_010_000,
        })["order"]
        with self.assertRaisesRegex(ValueError, "做空突破价必须低于当前价"):
            self.store.modify_order(stop_short["id"], {"triggerPrice": 2700, "markPrice": 2700})
        mod_short = self.store.modify_order(stop_short["id"], {
            "triggerPrice": 2660,
            "tpPrice": None,
            "slPrice": 2720,
            "markPrice": 2700,
        })["order"]
        self.assertAlmostEqual(mod_short["limitPrice"], 2660.0)
        self.assertIsNone(mod_short["tpPrice"])
        self.assertAlmostEqual(mod_short["slPrice"], 2720.0)

    def test_settle_stop_order_trigger_gap_same_candle_exit_and_reverse_rejection(self):
        # 1. Buy Stop gap-up fill above triggerPrice -> taker fee, STOP_FILL snapshot, recomputed qty/liq
        buy_stop = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 1000,
            "triggerPrice": 100000,
            "tpPrice": 110000,
            "slPrice": 95000,
            "riskAmount": 500,
            "timeMs": 1_700_000_000_000,
        })["order"]

        # Reverse inferior price (< triggerPrice) must raise and roll back
        with self.assertRaisesRegex(ValueError, "多单突破成交价不能低于触发价"):
            self.store.settle({
                "events": [
                    {
                        "type": "FILL_ORDER",
                        "orderId": buy_stop["id"],
                        "fillPrice": 99999,
                        "timeMs": 1_700_000_060_000,
                    }
                ]
            })
        self.assertEqual(len(self.store.get_state()["pendingOrders"]), 1)

        # Timestamp <= created_at_ms must raise
        with self.assertRaises(ValueError):
            self.store.settle({
                "events": [
                    {
                        "type": "FILL_ORDER",
                        "orderId": buy_stop["id"],
                        "fillPrice": 100000,
                        "timeMs": 1_700_000_000_000,
                    }
                ]
            })

        # Gap-up fill at open = 102000
        gap_long = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": buy_stop["id"],
                    "fillPrice": 102000,
                    "timeMs": 1_700_000_060_000,
                }
            ]
        })
        self.assertEqual(gap_long["appliedCount"], 1)
        pos_long = gap_long["state"]["openPositions"][0]
        self.assertAlmostEqual(pos_long["entryPrice"], 102000.0)
        self.assertAlmostEqual(pos_long["quantity"], 10000.0 / 102000.0)
        self.assertAlmostEqual(pos_long["openFee"], 10000.0 * 0.00055)
        self.assertAlmostEqual(pos_long["liqPrice"], compute_isolated_liq_price("LONG", 102000.0, 10.0))
        self.assertAlmostEqual(pos_long["tpPrice"], 110000.0)
        self.assertAlmostEqual(pos_long["slPrice"], 95000.0)
        gap_qty = 10000.0 / 102000.0
        expected_gap_risk = (
            abs(102000.0 - 95000.0) * gap_qty
            + gap_qty * (102000.0 * 0.00055 + 95000.0 * 0.00055)
        )
        self.assertAlmostEqual(pos_long["riskAmount"], expected_gap_risk)
        self.assertEqual(gap_long["state"]["equityCurve"][-1]["eventType"], "STOP_FILL")
        self.assertEqual(gap_long["state"]["equityCurve"][-1]["refId"], pos_long["id"])

        # 2. Sell Stop gap-down fill + same-candle immediate SL + idempotency
        sell_stop = self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 1000,
            "triggerPrice": 2650,
            "tpPrice": 2550,
            "slPrice": 2720,
            "timeMs": 1_700_000_100_000,
        })["order"]

        # Reverse inferior price (> triggerPrice) must raise and roll back earlier event in same batch
        with self.assertRaisesRegex(ValueError, "空单突破成交价不能高于触发价"):
            self.store.settle({
                "events": [
                    {
                        "type": "CLOSE_POSITION",
                        "positionId": pos_long["id"],
                        "exitPrice": 105000,
                        "timeMs": 1_700_000_120_000,
                        "closeReason": "MANUAL",
                    },
                    {
                        "type": "FILL_ORDER",
                        "orderId": sell_stop["id"],
                        "fillPrice": 2651,
                        "timeMs": 1_700_000_120_000,
                    },
                ]
            })
        # Batch rolled back: pos_long is still OPEN and sell_stop is still PENDING
        self.assertEqual(len(self.store.get_state()["openPositions"]), 1)
        self.assertEqual(len(self.store.get_state()["pendingOrders"]), 1)

        same_bar_events = [
            {
                "type": "FILL_ORDER",
                "orderId": sell_stop["id"],
                "fillPrice": 2630,  # gap-down open below trigger 2650
                "timeMs": 1_700_000_180_000,
            },
            {
                "type": "CLOSE_POSITION",
                "positionId": f"order:{sell_stop['id']}",
                "exitPrice": 2720,
                "timeMs": 1_700_000_180_000,
                "closeReason": "SL",
            },
        ]
        settled_short = self.store.settle({"events": same_bar_events})
        self.assertEqual(settled_short["appliedCount"], 2)
        closed_short = settled_short["state"]["closedPositions"][0]
        self.assertEqual(closed_short["quoteSource"], "exness")
        self.assertEqual(closed_short["closeReason"], "SL")
        self.assertAlmostEqual(closed_short["entryPrice"], 2630.0)
        self.assertAlmostEqual(closed_short["exitPrice"], 2720.0)
        self.assertAlmostEqual(closed_short["openFee"], 10000.0 * 0.00055)
        self.assertEqual(settled_short["state"]["equityCurve"][-2]["eventType"], "STOP_FILL")
        self.assertEqual(settled_short["state"]["equityCurve"][-1]["eventType"], "SL")

        # Re-sending identical batch is idempotent
        again = self.store.settle({"events": same_bar_events})
        self.assertEqual(again["appliedCount"], 0)

        # 3. Normal exact trigger fill + feeTaker increase auto-cancel when balance insufficient
        self.store.reset_account()
        stop_cancel = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 50,
            "margin": 9500,
            "triggerPrice": 100000,
            "timeMs": 1_700_000_200_000,
        })["order"]
        self.store.update_settings({"feeTaker": 0.05})
        auto_cancelled = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": stop_cancel["id"],
                    "fillPrice": 100000,
                    "timeMs": 1_700_000_260_000,
                }
            ]
        })
        self.assertEqual(auto_cancelled["appliedCount"], 0)
        self.assertEqual(auto_cancelled["state"]["openPositions"], [])
        self.assertEqual(auto_cancelled["state"]["pendingOrders"], [])
        self.assertAlmostEqual(auto_cancelled["state"]["account"]["balance"], 10000.0)

    def test_modify_order_syncs_and_clears_risk_amount(self):
        fee_maker = 0.0002
        fee_taker = 0.00055

        # 1. LIMIT order uses fee_maker for open + fee_taker for close
        lim = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 10,
            "margin": 1000,
            "limitPrice": 100000,
            "tpPrice": 110000,
            "slPrice": 95000,
            "riskAmount": 550.0,
            "timeMs": 1_700_000_000_000,
        })["order"]
        self.assertAlmostEqual(lim["riskAmount"], 550.0)

        # Modifying only tpPrice preserves existing riskAmount
        tp_only = self.store.modify_order(lim["id"], {"tpPrice": 112000})["order"]
        self.assertAlmostEqual(tp_only["riskAmount"], 550.0)

        # Modifying limitPrice recomputes riskAmount with new quantity and maker/taker fees
        mod_price = self.store.modify_order(lim["id"], {"limitPrice": 98000})["order"]
        qty1 = 10000.0 / 98000.0
        expected_risk1 = abs(98000.0 - 95000.0) * qty1 + qty1 * (
            98000.0 * fee_maker + 95000.0 * fee_taker
        )
        self.assertAlmostEqual(mod_price["riskAmount"], expected_risk1)

        # Modifying slPrice recomputes riskAmount
        mod_sl = self.store.modify_order(lim["id"], {"slPrice": 94000})["order"]
        expected_risk2 = abs(98000.0 - 94000.0) * qty1 + qty1 * (
            98000.0 * fee_maker + 94000.0 * fee_taker
        )
        self.assertAlmostEqual(mod_sl["riskAmount"], expected_risk2)

        # Clearing slPrice clears riskAmount
        cleared_lim = self.store.modify_order(lim["id"], {"slPrice": None})["order"]
        self.assertIsNone(cleared_lim["slPrice"])
        self.assertIsNone(cleared_lim["riskAmount"])

        # Re-adding slPrice recalculates riskAmount from scratch
        readded_sl = self.store.modify_order(lim["id"], {"slPrice": 93000})["order"]
        expected_risk3 = abs(98000.0 - 93000.0) * qty1 + qty1 * (
            98000.0 * fee_maker + 93000.0 * fee_taker
        )
        self.assertAlmostEqual(readded_sl["riskAmount"], expected_risk3)

        # 2. STOP order uses fee_taker for both open and close
        stop = self.store.place_order({
            "market": "cfd",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "triggerPrice": 2650,
            "tpPrice": 2550,
            "slPrice": 2720,
            "riskAmount": 140.0,
            "timeMs": 1_700_000_010_000,
        })["order"]

        mod_stop_price = self.store.modify_order(stop["id"], {"triggerPrice": 2640})["order"]
        qty_stop = 5000.0 / 2640.0
        expected_stop_risk1 = abs(2640.0 - 2720.0) * qty_stop + qty_stop * (
            2640.0 * fee_taker + 2720.0 * fee_taker
        )
        self.assertAlmostEqual(mod_stop_price["riskAmount"], expected_stop_risk1)

        mod_stop_sl = self.store.modify_order(stop["id"], {"slPrice": 2730})["order"]
        expected_stop_risk2 = abs(2640.0 - 2730.0) * qty_stop + qty_stop * (
            2640.0 * fee_taker + 2730.0 * fee_taker
        )
        self.assertAlmostEqual(mod_stop_sl["riskAmount"], expected_stop_risk2)

        cleared_stop = self.store.modify_order(stop["id"], {"slPrice": None})["order"]
        self.assertIsNone(cleared_stop["slPrice"])
        self.assertIsNone(cleared_stop["riskAmount"])

    def test_stop_order_gap_fill_clears_sl_and_risk_when_liq_overtakes_sl(self):
        # 1. LONG STOP gap-up: liq(100000)=90500 < sl(93000), but gap fill @ 105000 -> liq=95025 >= 93000
        buy_stop = self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 1000,
            "triggerPrice": 100000,
            "tpPrice": 120000,
            "slPrice": 93000,
            "riskAmount": 750,
            "timeMs": 1_700_000_000_000,
        })["order"]
        settled_long = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": buy_stop["id"],
                    "fillPrice": 105000,
                    "timeMs": 1_700_000_060_000,
                }
            ]
        })
        self.assertEqual(settled_long["appliedCount"], 1)
        pos_long = settled_long["state"]["openPositions"][0]
        self.assertAlmostEqual(pos_long["entryPrice"], 105000.0)
        self.assertAlmostEqual(pos_long["liqPrice"], 105000.0 * 0.905)
        self.assertAlmostEqual(pos_long["tpPrice"], 120000.0)
        self.assertIsNone(pos_long["slPrice"])
        self.assertIsNone(pos_long["riskAmount"])

        # 1b. LONG STOP gap-up where SL remains above liq -> recomputes riskAmount; gap past TP without paired close clears inverted TP
        buy_stop2 = self.store.place_order({
            "market": "perpetual",
            "symbol": "ETHUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 1000,
            "triggerPrice": 3000,
            "tpPrice": 3200,
            "slPrice": 2950,
            "riskAmount": 200,
            "timeMs": 1_700_000_070_000,
        })["order"]
        settled_gap_tp = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": buy_stop2["id"],
                    "fillPrice": 3250,  # past tp=3200; liq=3250*0.905=2941.25 < sl=2950
                    "timeMs": 1_700_000_120_000,
                }
            ]
        })
        self.assertEqual(settled_gap_tp["appliedCount"], 1)
        pos_gap = next(p for p in settled_gap_tp["state"]["openPositions"] if p["symbol"] == "ETHUSDT")
        self.assertIsNone(pos_gap["tpPrice"])
        self.assertAlmostEqual(pos_gap["slPrice"], 2950.0)
        expected_qty = 10000.0 / 3250.0
        expected_risk = (
            abs(3250.0 - 2950.0) * expected_qty
            + expected_qty * (3250.0 * 0.00055 + 2950.0 * 0.00055)
        )
        self.assertAlmostEqual(pos_gap["riskAmount"], expected_risk)

        paired = self.store.place_order({
            "market": "perpetual", "symbol": "ETHUSDT", "side": "LONG",
            "orderType": "STOP", "leverage": 10, "margin": 100,
            "triggerPrice": 3000, "tpPrice": 3200, "timeMs": 1_700_000_130_000,
        })["order"]
        result = self.store.settle({"events": [
            {"type": "FILL_ORDER", "orderId": paired["id"], "fillPrice": 3250,
             "timeMs": 1_700_000_180_000},
            {"type": "CLOSE_POSITION", "positionId": f"order:{paired['id']}",
             "exitPrice": 3250, "closeReason": "TP", "timeMs": 1_700_000_180_000},
        ]})
        self.assertEqual(result["appliedCount"], 2)
        self.assertEqual(result["state"]["closedPositions"][0]["tpPrice"], 3200)

        # 1c. Legacy saved record without quoteSource in trades_json is normalized on read
        with study_server.database() as conn:
            conn.execute(
                """INSERT INTO sim_saved_records VALUES (
                    'legacy-qs-rec', 'Legacy 385dfc2', '', 'archive_reset', '["cfd","perpetual"]',
                    '["BTCUSDT","XAUUSD"]', 10000, 10100, 100, 1.0, 5.0, 2, 2, 0, 100.0, NULL, 0.0, NULL,
                    '[{"id":"t1","market":"cfd","symbol":"XAUUSD"},{"id":"t2","market":"perpetual","symbol":"BTCUSDT"}]',
                    '[]', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00'
                )"""
            )
        legacy_rec = self.store.get_record("legacy-qs-rec")
        self.assertEqual(legacy_rec["trades"][0]["quoteSource"], "gate")
        self.assertEqual(legacy_rec["trades"][1]["quoteSource"], "bybit")

        # 2. SHORT STOP gap-down: liq(1000)=1095 > sl(1070), but gap fill @ 950 -> liq=1040.25 <= 1070
        sell_stop = self.store.place_order({
            "market": "cfd",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "triggerPrice": 1000,
            "tpPrice": 850,
            "slPrice": 1070,
            "riskAmount": 400,
            "timeMs": 1_700_000_100_000,
        })["order"]
        settled_short = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": sell_stop["id"],
                    "fillPrice": 950,
                    "timeMs": 1_700_000_160_000,
                }
            ]
        })
        self.assertEqual(settled_short["appliedCount"], 1)
        pos_short = next(
            p for p in settled_short["state"]["openPositions"] if p["symbol"] == "XAUUSD"
        )
        self.assertAlmostEqual(pos_short["entryPrice"], 950.0)
        self.assertAlmostEqual(pos_short["liqPrice"], 950.0 * 1.095)
        self.assertAlmostEqual(pos_short["tpPrice"], 850.0)
        self.assertIsNone(pos_short["slPrice"])
        self.assertIsNone(pos_short["riskAmount"])

        # 3. Exact equality boundary: liq_price == sl_price also clears slPrice & riskAmount
        boundary_stop = self.store.place_order({
            "market": "perpetual",
            "symbol": "ETHUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "triggerPrice": 100,
            "slPrice": 95.025,
            "riskAmount": 250,
            "timeMs": 1_700_000_200_000,
        })["order"]
        settled_boundary = self.store.settle({
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": boundary_stop["id"],
                    "fillPrice": 105,
                    "timeMs": 1_700_000_260_000,
                }
            ]
        })
        pos_boundary = next(
            p for p in settled_boundary["state"]["openPositions"] if p["symbol"] == "ETHUSDT"
        )
        self.assertAlmostEqual(pos_boundary["liqPrice"], 95.025)
        self.assertIsNone(pos_boundary["slPrice"])
        self.assertIsNone(pos_boundary["riskAmount"])

    def test_storage_restore_normalizes_null_quote_source(self):
        self.store.place_order({
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 500,
            "price": 100000,
            "timeMs": 1_700_000_000_000,
        })
        self.store.place_order({
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "SHORT",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 300,
            "limitPrice": 2700,
            "timeMs": 1_700_000_010_000,
        })
        backup = study_server.export_workspace_backup()
        for row in backup["tables"]["sim_positions"]:
            row["quote_source"] = None
        for row in backup["tables"]["sim_orders"]:
            row["quote_source"] = None

        restore_db = Path(self.temporary_directory.name) / "null-qs-restored.sqlite"
        study_server.DATABASE_FILE = restore_db
        study_server.initialize_database()
        result = study_server.restore_workspace_backup(backup)
        self.assertTrue(result["ok"])
        self.assertEqual(result["warnings"], [])

        state = self.store.get_state()
        self.assertEqual(len(state["openPositions"]), 1)
        self.assertEqual(state["openPositions"][0]["quoteSource"], "bybit")
        self.assertEqual(len(state["pendingOrders"]), 1)
        self.assertEqual(state["pendingOrders"][0]["quoteSource"], "gate")

        with study_server.read_database() as conn:
            self.assertEqual(
                conn.execute("SELECT quote_source FROM sim_positions").fetchone()[0], ""
            )
            self.assertEqual(
                conn.execute("SELECT quote_source FROM sim_orders").fetchone()[0], ""
            )


class SimTradingHttpApiTests(TempDbMixin, unittest.TestCase):
    def setUp(self):
        self._setup_temp_db()

        class QuietStudyHandler(study_server.StudyHandler):
            def log_message(self, format, *args):
                return

        self.http_server = ThreadingHTTPServer(("127.0.0.1", 0), QuietStudyHandler)
        self.server_thread = threading.Thread(
            target=self.http_server.serve_forever, daemon=True
        )
        self.server_thread.start()
        self.addCleanup(self._stop_server)
        self.port = self.http_server.server_address[1]

    def _stop_server(self):
        self.http_server.shutdown()
        self.http_server.server_close()
        self.server_thread.join(timeout=3)

    def request(self, method, path, payload=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=5)
        body = None
        headers = {}
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        raw_body = response.read()
        connection.close()
        return response.status, json.loads(raw_body.decode("utf-8"))

    def test_full_http_contract_lifecycle(self):
        # Health capability
        status, health = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertIn("simTrading", health["capabilities"])

        # 1. GET /api/sim-trading/state
        status, state = self.request("GET", "/api/sim-trading/state")
        self.assertEqual(status, 200)
        self.assertEqual(
            set(state.keys()),
            {"account", "openPositions", "closedPositions", "pendingOrders", "equityCurve", "savedRecords"},
        )
        self.assertEqual(set(state["account"].keys()), ACCOUNT_KEYS)

        # 2. POST /api/sim-trading/settings
        status, settings_res = self.request("POST", "/api/sim-trading/settings", {
            "feeMaker": 0.00015,
            "feeTaker": 0.0005,
            "defaultLeverage": 20,
        })
        self.assertEqual(status, 200)
        self.assertAlmostEqual(settings_res["account"]["defaultLeverage"], 20.0)

        # 3. POST /api/sim-trading/orders (MARKET)
        status, order_res = self.request("POST", "/api/sim-trading/orders", {
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "MARKET",
            "leverage": 10,
            "margin": 1000,
            "price": 100000,
            "tpPrice": 105000,
            "slPrice": 98000,
            "timeMs": 1_700_000_000_000,
        })
        self.assertEqual(status, 200)
        pos_id = order_res["position"]["id"]

        # 4. POST /api/sim-trading/positions/<id>/modify (with markPrice check)
        status, mod_res = self.request("POST", f"/api/sim-trading/positions/{pos_id}/modify", {
            "tpPrice": 106000,
            "slPrice": 99000,
            "markPrice": 101000,
            "note": "tightened stop",
        })
        self.assertEqual(status, 200)
        self.assertEqual(mod_res["position"]["note"], "tightened stop")
        status, bad_mod = self.request("POST", f"/api/sim-trading/positions/{pos_id}/modify", {
            "slPrice": 102000,
            "markPrice": 101000,
        })
        self.assertEqual(status, 400)
        self.assertIn("error", bad_mod)

        # 5. POST /api/sim-trading/positions/<id>/close
        status, close_res = self.request("POST", f"/api/sim-trading/positions/{pos_id}/close", {
            "exitPrice": 104000,
            "ratio": 1.0,
            "timeMs": 1_700_000_060_000,
            "closeReason": "MANUAL",
        })
        self.assertEqual(status, 200)
        self.assertEqual(close_res["position"]["status"], "CLOSED")

        # 6. POST /api/sim-trading/orders (LIMIT, exness) + modify + cancel
        status, lim_res = self.request("POST", "/api/sim-trading/orders", {
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 500,
            "limitPrice": 2650,
            "tpPrice": 2700,
            "slPrice": 2600,
            "timeMs": 1_700_000_120_000,
        })
        self.assertEqual(status, 200)
        self.assertEqual(lim_res["order"]["quoteSource"], "exness")
        lim_id = lim_res["order"]["id"]
        status, mod_ord_res = self.request("POST", f"/api/sim-trading/orders/{lim_id}/modify", {
            "limitPrice": 2640,
            "tpPrice": 2720,
            "slPrice": None,
        })
        self.assertEqual(status, 200)
        self.assertAlmostEqual(mod_ord_res["order"]["limitPrice"], 2640.0)
        self.assertAlmostEqual(mod_ord_res["order"]["quantity"], 2500.0 / 2640.0)
        self.assertAlmostEqual(mod_ord_res["order"]["tpPrice"], 2720.0)
        self.assertIsNone(mod_ord_res["order"]["slPrice"])
        status, cancel_res = self.request("POST", f"/api/sim-trading/orders/{lim_id}/cancel")
        self.assertEqual(status, 200)
        self.assertEqual(cancel_res["state"]["pendingOrders"], [])

        # 7. POST /api/sim-trading/settle
        status, lim2_res = self.request("POST", "/api/sim-trading/orders", {
            "market": "cfd",
            "symbol": "NAS100",
            "side": "SHORT",
            "orderType": "LIMIT",
            "leverage": 10,
            "margin": 500,
            "limitPrice": 21000,
            "tpPrice": 20500,
            "slPrice": 21200,
            "timeMs": 1_700_000_180_000,
        })
        self.assertEqual(status, 200)
        lim2_id = lim2_res["order"]["id"]
        status, settle_res = self.request("POST", "/api/sim-trading/settle", {
            "events": [
                {"type": "FILL_ORDER", "orderId": lim2_id, "fillPrice": 21000, "timeMs": 1_700_000_240_000},
                {
                    "type": "CLOSE_POSITION",
                    "positionId": f"order:{lim2_id}",
                    "exitPrice": 20500,
                    "timeMs": 1_700_000_300_000,
                    "closeReason": "TP",
                },
            ]
        })
        self.assertEqual(status, 200)
        self.assertEqual(settle_res["appliedCount"], 2)
        self.assertEqual(len(settle_res["state"]["closedPositions"]), 2)

        # 8. POST /api/sim-trading/records
        status, save_res = self.request("POST", "/api/sim-trading/records", {
            "title": "HTTP Test Archive",
            "summaryNote": "2 wins",
            "saveMode": "archive_reset",
            "closeOpenPositions": False,
            "timeMs": 1_700_000_360_000,
        })
        self.assertEqual(status, 201)
        record_id = save_res["record"]["id"]
        self.assertEqual(set(save_res["record"].keys()), SAVED_RECORD_FULL_KEYS)
        self.assertAlmostEqual(save_res["state"]["account"]["balance"], 10000.0)

        # 9. GET /api/sim-trading/records/<id> & storage summary
        status, rec = self.request("GET", f"/api/sim-trading/records/{record_id}")
        self.assertEqual(status, 200)
        self.assertEqual(len(rec["trades"]), 2)
        status, storage_summary = self.request("GET", "/api/storage/summary")
        self.assertEqual(status, 200)
        self.assertEqual(storage_summary["assets"]["simSavedRecords"], 1)

        # 10. PUT /api/sim-trading/records/<id>
        status, put_res = self.request("PUT", f"/api/sim-trading/records/{record_id}", {
            "title": "HTTP Test Archive Updated",
            "summaryNote": "Updated",
        })
        self.assertEqual(status, 200)
        self.assertEqual(put_res["record"]["title"], "HTTP Test Archive Updated")

        # 11. DELETE /api/sim-trading/records/<id>
        status, del_res = self.request("DELETE", f"/api/sim-trading/records/{record_id}")
        self.assertEqual(status, 200)
        self.assertEqual(del_res, {"deleted": True})

        # 12. POST /api/sim-trading/reset
        status, reset_res = self.request("POST", "/api/sim-trading/reset")
        self.assertEqual(status, 200)
        self.assertAlmostEqual(reset_res["state"]["account"]["balance"], 10000.0)

        # Error status codes (404 / 400)
        status, err = self.request("GET", "/api/sim-trading/records/nonexistent-id")
        self.assertEqual(status, 404)
        self.assertIn("error", err)
        status, err = self.request("POST", "/api/sim-trading/orders/nonexistent-id/cancel")
        self.assertEqual(status, 404)
        self.assertIn("error", err)
        status, err = self.request("POST", "/api/sim-trading/orders/nonexistent-id/modify", {"limitPrice": 100})
        self.assertEqual(status, 404)
        self.assertIn("error", err)
        status, err = self.request("POST", "/api/sim-trading/orders", {"market": "invalid"})
        self.assertEqual(status, 400)
        self.assertIn("error", err)
        status, err = self.request("POST", "/api/sim-trading/orders", {
            "market": "perpetual",
            "quoteSource": "exness",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "margin": 100,
            "price": 100000,
        })
        self.assertEqual(status, 400)
        self.assertIn("error", err)

    def test_stop_order_http_lifecycle(self):
        # Inverted Buy Stop rejected with 400
        status, err = self.request("POST", "/api/sim-trading/orders", {
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "triggerPrice": 99000,
            "markPrice": 100000,
            "timeMs": 1_700_000_000_000,
        })
        self.assertEqual(status, 400)
        self.assertIn("error", err)

        # Valid Buy Stop placed, modified via triggerPrice, and settled with STOP_FILL + taker fee
        status, created = self.request("POST", "/api/sim-trading/orders", {
            "market": "perpetual",
            "symbol": "BTCUSDT",
            "side": "LONG",
            "orderType": "STOP",
            "leverage": 10,
            "margin": 500,
            "triggerPrice": 102000,
            "markPrice": 100000,
            "tpPrice": 108000,
            "slPrice": 98000,
            "timeMs": 1_700_000_000_000,
        })
        self.assertEqual(status, 200)
        stop_id = created["order"]["id"]
        self.assertEqual(created["order"]["orderType"], "STOP")
        self.assertAlmostEqual(created["order"]["limitPrice"], 102000.0)

        status, modified = self.request("POST", f"/api/sim-trading/orders/{stop_id}/modify", {
            "triggerPrice": 103000,
            "markPrice": 101000,
        })
        self.assertEqual(status, 200)
        self.assertAlmostEqual(modified["order"]["limitPrice"], 103000.0)

        status, settled = self.request("POST", "/api/sim-trading/settle", {
            "events": [
                {
                    "type": "FILL_ORDER",
                    "orderId": stop_id,
                    "fillPrice": 103500,
                    "timeMs": 1_700_000_060_000,
                }
            ]
        })
        self.assertEqual(status, 200)
        self.assertEqual(settled["appliedCount"], 1)
        pos = settled["state"]["openPositions"][0]
        self.assertAlmostEqual(pos["entryPrice"], 103500.0)
        self.assertAlmostEqual(pos["openFee"], 5000.0 * 0.00055)
        self.assertEqual(settled["state"]["equityCurve"][-1]["eventType"], "STOP_FILL")

    def test_storage_restore_null_quote_source_and_integrity_error_400(self):
        status, _ = self.request("POST", "/api/sim-trading/orders", {
            "market": "cfd",
            "quoteSource": "exness",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 400,
            "limitPrice": 2650,
            "timeMs": 1_700_000_000_000,
        })
        self.assertEqual(status, 200)

        status, backup = self.request("GET", "/api/storage/export")
        self.assertEqual(status, 200)
        for row in backup["tables"]["sim_orders"]:
            row["quote_source"] = None

        # Reset account so restore imports sim_orders cleanly via HTTP
        status, _ = self.request("POST", "/api/sim-trading/reset")
        self.assertEqual(status, 200)
        status, restored = self.request("POST", "/api/storage/restore", backup)
        self.assertEqual(status, 200)
        self.assertTrue(restored["ok"])
        self.assertEqual(restored["warnings"], [])

        # Corrupt a NOT NULL column in backup to ensure IntegrityError returns 400 with Chinese message
        bad_backup = json.loads(json.dumps(backup))
        bad_backup["tables"]["sim_saved_records"] = [
            {
                "id": "bad-record-1",
                "title": None,
                "summary_note": "",
                "save_mode": "snapshot",
                "markets_json": "[]",
                "symbols_json": "[]",
                "initial_balance": 10000.0,
                "final_equity": 10000.0,
                "realized_pnl": 0.0,
                "return_pct": 0.0,
                "total_fees": 0.0,
                "trade_count": 0,
                "win_count": 0,
                "loss_count": 0,
                "win_rate_pct": 0.0,
                "profit_factor": None,
                "max_drawdown_pct": 0.0,
                "context_json": None,
                "trades_json": "[]",
                "equity_curve_json": "[]",
                "created_at": "2026-01-01T00:00:00Z",
                "updated_at": "2026-01-01T00:00:00Z",
            }
        ]
        status, err_body = self.request("POST", "/api/storage/restore", bad_backup)
        self.assertEqual(status, 400)
        self.assertIn("error", err_body)
        self.assertIn("数据完整性校验失败", err_body["error"])


if __name__ == "__main__":
    unittest.main()
