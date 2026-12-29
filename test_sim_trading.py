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

        # 4. POST /api/sim-trading/positions/<id>/modify
        status, mod_res = self.request("POST", f"/api/sim-trading/positions/{pos_id}/modify", {
            "tpPrice": 106000,
            "slPrice": 99000,
            "note": "tightened stop",
        })
        self.assertEqual(status, 200)
        self.assertEqual(mod_res["position"]["note"], "tightened stop")

        # 5. POST /api/sim-trading/positions/<id>/close
        status, close_res = self.request("POST", f"/api/sim-trading/positions/{pos_id}/close", {
            "exitPrice": 104000,
            "ratio": 1.0,
            "timeMs": 1_700_000_060_000,
            "closeReason": "MANUAL",
        })
        self.assertEqual(status, 200)
        self.assertEqual(close_res["position"]["status"], "CLOSED")

        # 6. POST /api/sim-trading/orders (LIMIT) + cancel
        status, lim_res = self.request("POST", "/api/sim-trading/orders", {
            "market": "cfd",
            "symbol": "XAUUSD",
            "side": "LONG",
            "orderType": "LIMIT",
            "leverage": 5,
            "margin": 500,
            "limitPrice": 2650,
            "timeMs": 1_700_000_120_000,
        })
        self.assertEqual(status, 200)
        lim_id = lim_res["order"]["id"]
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

        # 9. GET /api/sim-trading/records/<id>
        status, rec = self.request("GET", f"/api/sim-trading/records/{record_id}")
        self.assertEqual(status, 200)
        self.assertEqual(len(rec["trades"]), 2)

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
        status, err = self.request("POST", "/api/sim-trading/orders", {"market": "invalid"})
        self.assertEqual(status, 400)
        self.assertIn("error", err)


if __name__ == "__main__":
    unittest.main()
