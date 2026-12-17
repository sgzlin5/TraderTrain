"""Validate daily challenge fills against the published one-minute snapshot."""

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


def invalid_trade(message):
    raise ScoreError(400, "bad_trades", message)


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
        previous_close = question["startTs"]
        last_ts = max(bars)
        for trade in trades:
            if not isinstance(trade, dict):
                invalid_trade("成交明细格式不正确")
            side, qty = trade.get("side"), trade.get("qty")
            opened, closed = trade.get("openTs"), trade.get("closeTs")
            if side not in ("long", "short") or type(qty) is not int or not 1 <= qty <= 4:
                invalid_trade("成交方向或手数不符合挑战规则")
            if type(opened) is not int or type(closed) is not int or not previous_close <= opened <= closed:
                invalid_trade("成交顺序不符合挑战规则")
            if opened not in bars or closed not in bars:
                invalid_trade("成交时间不在题面行情内")
            entry, exit_price, stop = (trade.get(field) for field in ("entry", "exit", "initialStop"))
            if any(type(price) not in (int, float) or not 0 < price <= 1e8
                   for price in (entry, exit_price, stop)):
                invalid_trade("成交价格或初始止损价无效")
            if not bars[opened][2] - 1e-8 <= entry <= bars[opened][1] + 1e-8:
                invalid_trade("开仓价超出对应分钟行情")
            opening, high, low, close = bars[closed]
            direction = 1 if side == "long" else -1
            why = trade.get("why")
            if why == "manual" or why == "challenge-close":
                valid_exit = abs(exit_price - close) <= 1e-8 and (why != "challenge-close" or closed == last_ts)
            elif why == "TP":
                valid_exit = exit_price <= high + 1e-8 if direction == 1 else exit_price >= low - 1e-8
                valid_exit = valid_exit and trade.get("tp") == exit_price
            elif why == "SL":
                active_stop = trade.get("sl")
                valid_exit = type(active_stop) in (int, float) and 0 < active_stop <= 1e8
                if valid_exit:
                    protective_open = entry if closed == opened else opening
                    expected = min(active_stop, protective_open) if direction == 1 else max(active_stop, protective_open)
                    hit = low <= active_stop + 1e-8 if direction == 1 else high >= active_stop - 1e-8
                    valid_exit = hit and abs(exit_price - expected) <= 1e-8
            else:
                valid_exit = False
            if not valid_exit:
                invalid_trade("平仓价或成交原因与行情不一致")
            risk = direction * (entry - stop) * qty * point_value
            if not 0 < risk <= equity:
                invalid_trade("初始止损方向或风险不符合挑战规则")
            risk_sum += risk
            gross = direction * (exit_price - entry) * qty * point_value
            equity = round(equity + round(gross, 2) - 2 * qty * fee, 2)
            previous_close = closed
        net = round(equity - 50000, 2)
        return net, round(risk_sum, 2), len(trades), round(net / risk_sum, 2), int(risk_sum >= 100)
