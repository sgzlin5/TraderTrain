"""Validate daily challenge fills against the published one-minute snapshot."""

import bisect
import hashlib
import os
from pathlib import Path
import struct


CONTRACTS = {"ES": (50, 1.75), "NQ": (20, 1.75), "GC": (100, 2.30)}
RECORD = struct.Struct("<qiiiif")
PRICE_SCALE = 1000


class ScoreError(ValueError):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code


PRICE_EPS = 1e-8


def invalid_trade(message):
    raise ScoreError(400, "bad_trades", message)


def _price_ok(price):
    return type(price) in (int, float) and 0 < price <= 1e8


def verify_entry_order(trade, side, opened, bars, ordered_ts):
    """Verify that the fill price is reachable by the submitted order type."""
    order = trade.get("entryOrder")
    if not isinstance(order, dict):
        invalid_trade("缺少开仓订单信息")
    kind = order.get("kind")
    entry = trade["entry"]
    opening, high, low, close = bars[opened]
    if kind == "market":
        if abs(entry - close) > PRICE_EPS:
            invalid_trade("市价开仓价与行情收盘价不一致")
        return kind
    if kind not in ("limit", "stop", "stopLimit"):
        invalid_trade("开仓订单类型无效")
    price = order.get("price")
    if not _price_ok(price):
        invalid_trade("挂单价格无效")
    placed_ts = order.get("ts")
    if type(placed_ts) is not int or placed_ts not in bars or placed_ts >= opened:
        invalid_trade("挂单时间无效")
    if kind == "stopLimit":
        limit = order.get("limit")
        if not _price_ok(limit):
            invalid_trade("止损限价单缺少有效限价")
        lo = bisect.bisect_right(ordered_ts, placed_ts)
        hi = bisect.bisect_left(ordered_ts, opened)
        triggered = False
        for ts in ordered_ts[lo:hi]:
            _, bar_high, bar_low, _ = bars[ts]
            if ((bar_high >= price - PRICE_EPS) if side == "long"
                    else (bar_low <= price + PRICE_EPS)):
                triggered = True
                break
        if not triggered:
            invalid_trade("止损限价单在成交前尚未触发")
        reference = limit
        if side == "long":
            if low > reference + PRICE_EPS:
                invalid_trade("限价单未触及成交价")
            expected = min(reference, opening)
        else:
            if high < reference - PRICE_EPS:
                invalid_trade("限价单未触及成交价")
            expected = max(reference, opening)
    elif kind == "limit":
        if side == "long":
            if low > price + PRICE_EPS:
                invalid_trade("限价单未触及成交价")
            expected = min(price, opening)
        else:
            if high < price - PRICE_EPS:
                invalid_trade("限价单未触及成交价")
            expected = max(price, opening)
    else:  # stop
        if side == "long":
            if high < price - PRICE_EPS:
                invalid_trade("止损单未触发")
            expected = max(price, opening)
        else:
            if low > price + PRICE_EPS:
                invalid_trade("止损单未触发")
            expected = min(price, opening)
    if abs(entry - expected) > PRICE_EPS:
        invalid_trade("开仓价与订单类型/行情不一致")
    return kind


def collect_stop_events(trade, opened, closed, bars, direction):
    """Validate the client-recorded stop changes and return [(effective_after_ts, price)]."""
    raw = trade.get("stopHistory", [])
    if raw is None:
        raw = []
    if not isinstance(raw, list) or len(raw) > 1000:
        invalid_trade("止损变更记录格式无效")
    events = []
    last_ts = opened
    current = trade.get("initialStop")
    for event in raw:
        if not isinstance(event, dict):
            invalid_trade("止损变更记录格式无效")
        ts, price = event.get("ts"), event.get("price")
        if type(ts) is not int or ts not in bars or ts < opened or ts > closed or ts < last_ts:
            invalid_trade("止损变更时间无效")
        if not _price_ok(price):
            invalid_trade("止损变更价格无效")
        close = bars[ts][3]
        if direction == 1 and not price < close - PRICE_EPS:
            invalid_trade("多头止损价方向无效")
        if direction == -1 and not price > close + PRICE_EPS:
            invalid_trade("空头止损价方向无效")
        events.append((ts, price))
        last_ts = ts
        current = price
    final_sl = trade.get("sl")
    if not _price_ok(final_sl) or abs(final_sl - current) > PRICE_EPS:
        invalid_trade("止损变更记录与最终止损不一致")
    return events


def entry_bar_stop_hit(order_kind, side, opened, entry, bars, stop):
    """Mirror TradeSim's post-fill extreme handling for the entry bar."""
    if order_kind == "market":
        return False
    opening, high, low, close = bars[opened]
    if order_kind in ("limit", "stopLimit"):
        eval_low, eval_high = low, high
    else:
        intrabar = abs(entry - opening) > PRICE_EPS
        if side == "long":
            eval_low = min(entry, close) if intrabar else low
            eval_high = high
        else:
            eval_high = max(entry, close) if intrabar else high
            eval_low = low
    return eval_low <= stop + PRICE_EPS if side == "long" else eval_high >= stop - PRICE_EPS


class DailyScoreVerifier:
    def __init__(self, data_dir):
        self.data_dir = Path(data_dir)
        self.verified_files = {}

    def bars_for(self, question):
        symbol, year = question["symbol"], str(question["year"])
        if symbol not in CONTRACTS or len(year) != 4 or not year.isascii() or not year.isdecimal():
            raise ScoreError(503, "score_data_unavailable", "每日题行情配置无效")
        name = f"{symbol}-1m"
        path = self.data_dir / name / f"{name}-{year}.bin"
        try:
            with path.open("rb") as stream:
                stat = os.fstat(stream.fileno())
                if not stat.st_size or stat.st_size % RECORD.size:
                    raise ValueError("invalid record size")
                stamp = (stat.st_size, stat.st_mtime_ns, stat.st_ino, question["dataSha"])
                if self.verified_files.get(path) != stamp:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != question["dataSha"].lower():
                        raise ValueError("snapshot mismatch")
                    self.verified_files[path] = stamp
                lo, hi = 0, stat.st_size // RECORD.size
                start, end = question["startTs"], question["endTs"]
                while lo < hi:
                    mid = (lo + hi) // 2
                    stream.seek(mid * RECORD.size)
                    timestamp = RECORD.unpack(stream.read(RECORD.size))[0]
                    if timestamp < start:
                        lo = mid + 1
                    else:
                        hi = mid
                stream.seek(lo * RECORD.size)
                bars = {}
                while raw := stream.read(RECORD.size):
                    timestamp, opening, high, low, close, _ = RECORD.unpack(raw)
                    if timestamp >= end:
                        break
                    bars[timestamp] = (opening / PRICE_SCALE, high / PRICE_SCALE, low / PRICE_SCALE, close / PRICE_SCALE)
                if start not in bars:
                    raise ValueError("missing opening candle")
                return bars
        except (OSError, ValueError, struct.error) as error:
            raise ScoreError(503, "score_data_unavailable", "服务端缺少与题面匹配的行情，成绩可稍后重试") from error

    def verify(self, question, trades):
        if not isinstance(trades, list) or len(trades) > 1000:
            invalid_trade("缺少有效的成交明细")
        if not trades:
            return 0.0, 0.0, 0, None, 0
        bars = self.bars_for(question)
        point_value, fee = CONTRACTS[question["symbol"]]
        equity, risk_sum = 50000.0, 0.0
        last_ts = max(bars)
        ordered_ts = sorted(bars)
        previous_close = None
        for trade in trades:
            if not isinstance(trade, dict):
                invalid_trade("成交明细格式不正确")
            side, qty = trade.get("side"), trade.get("qty")
            opened, closed = trade.get("openTs"), trade.get("closeTs")
            if side not in ("long", "short") or type(qty) is not int or not 1 <= qty <= 4:
                invalid_trade("成交方向或手数不符合挑战规则")
            if type(opened) is not int or type(closed) is not int or closed < opened:
                invalid_trade("成交顺序不符合挑战规则")
            if previous_close is None:
                if opened < question["startTs"]:
                    invalid_trade("成交顺序不符合挑战规则")
            elif opened <= previous_close:
                # 同一时间戳不能重复开仓/平仓，防止同分钟多笔叠单刷分。
                invalid_trade("成交顺序不符合挑战规则")
            if opened not in bars or closed not in bars:
                invalid_trade("成交时间不在题面行情内")
            entry, exit_price, stop = (trade.get(field) for field in ("entry", "exit", "initialStop"))
            if any(not _price_ok(price) for price in (entry, exit_price, stop)):
                invalid_trade("成交价格或初始止损价无效")
            direction = 1 if side == "long" else -1
            order_kind = verify_entry_order(trade, side, opened, bars, ordered_ts)
            risk = direction * (entry - stop) * qty * point_value
            if not 0 < risk <= equity:
                invalid_trade("初始止损方向或风险不符合挑战规则")
            events = collect_stop_events(trade, opened, closed, bars, direction)
            exit_open, exit_high, exit_low, exit_close = bars[closed]
            why = trade.get("why")
            same_bar = closed == opened
            if why in ("manual", "challenge-close"):
                valid_exit = abs(exit_price - exit_close) <= PRICE_EPS and (why != "challenge-close" or closed == last_ts)
                # 同分钟开平仓只接受与收市价相同的市价单，不能利用当根 low→close 制造收益。
                if same_bar:
                    valid_exit = valid_exit and abs(entry - exit_close) <= PRICE_EPS
            elif why == "TP":
                tp = trade.get("tp")
                side_ok = exit_price > entry + PRICE_EPS if direction == 1 else exit_price < entry - PRICE_EPS
                hit = exit_price <= exit_high + PRICE_EPS if direction == 1 else exit_price >= exit_low - PRICE_EPS
                valid_exit = (not same_bar) and side_ok and hit and _price_ok(tp) and tp == exit_price
            elif why == "SL":
                valid_exit = True
            else:
                valid_exit = False
            if not valid_exit:
                invalid_trade("平仓价或成交原因与行情不一致")

            # 逐根模拟移动后的有效止损，确认平仓原因与第一根触及止损的 K 线一致。
            hit_bar = hit_stop = hit_expected = None
            if entry_bar_stop_hit(order_kind, side, opened, entry, bars, stop):
                hit_bar = opened
                hit_stop = stop
                hit_expected = min(stop, entry) if direction == 1 else max(stop, entry)
            else:
                start_idx = bisect.bisect_right(ordered_ts, opened)
                end_idx = bisect.bisect_right(ordered_ts, closed)
                event_idx = 0
                active_stop = stop
                for ts in ordered_ts[start_idx:end_idx]:
                    while event_idx < len(events) and events[event_idx][0] < ts:
                        active_stop = events[event_idx][1]
                        event_idx += 1
                    bar_open, bar_high, bar_low, _bar_close = bars[ts]
                    stopped = bar_low <= active_stop + PRICE_EPS if direction == 1 else bar_high >= active_stop - PRICE_EPS
                    if stopped:
                        hit_bar = ts
                        hit_stop = active_stop
                        hit_expected = min(active_stop, bar_open) if direction == 1 else max(active_stop, bar_open)
                        break
            if why == "SL":
                if hit_bar != closed or abs(exit_price - hit_expected) > PRICE_EPS or abs(trade.get("sl") - hit_stop) > PRICE_EPS:
                    invalid_trade("平仓价或成交原因与行情不一致")
            elif hit_bar is not None:
                invalid_trade("持仓期间已触及止损，不能按该原因平仓")
            risk_sum += risk
            gross = direction * (exit_price - entry) * qty * point_value
            equity = round(equity + round(gross, 2) - 2 * qty * fee, 2)
            previous_close = closed
        net = round(equity - 50000, 2)
        return net, round(risk_sum, 2), len(trades), round(net / risk_sum, 2), int(risk_sum >= 100)
