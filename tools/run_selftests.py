#!/usr/bin/env python3
"""跑一遍 ?selftest=N 自检并输出汇总（走 Chrome 远程调试协议）。

用法：
  python tools/run_selftests.py --port 9222 --base http://127.0.0.1:8733 --tests 1-49
  python tools/run_selftests.py --tests 2,11,44 --json out.json --fresh

前提：Chrome 以 --remote-debugging-port=<port> 启动，且已打开 base 页面（脚本会自动新建标签）。
"""
import argparse
import asyncio
import json
import sys
import time
import urllib.request

import websockets


async def cdp_ws(port):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=5) as r:
        info = json.load(r)
    return info["webSocketDebuggerUrl"]


class Browser:
    def __init__(self, port):
        self.port = port
        self.ws = None
        self.seq = 0

    async def connect(self):
        url = await cdp_ws(self.port)
        self.ws = await websockets.connect(url, max_size=64 * 1024 * 1024)
        # 复用已有的 page target，没有就新建
        res = await self.send("Target.getTargets")
        page = next((t for t in res["targetInfos"] if t["type"] == "page"), None)
        if page:
            att = await self.send("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})
            self.session = att["sessionId"]
        else:
            nt = await self.send("Target.createTarget", {"url": "about:blank"})
            att = await self.send("Target.attachToTarget", {"targetId": nt["targetId"], "flatten": True})
            self.session = att["sessionId"]

    async def send(self, method, params=None, session=True, timeout=40):
        self.seq += 1
        msg = {"id": self.seq, "method": method, "params": params or {}}
        if session and getattr(self, "session", None):
            msg["sessionId"] = self.session
        await self.ws.send(json.dumps(msg))
        while True:
            raw = await asyncio.wait_for(self.ws.recv(), timeout=timeout)
            data = json.loads(raw)
            if data.get("id") == self.seq:
                if "error" in data:
                    raise RuntimeError(f"{method}: {data['error']}")
                return data.get("result", {})

    async def evaluate(self, expr, timeout=40):
        res = await self.send("Runtime.evaluate",
                              {"expression": expr, "awaitPromise": True, "returnByValue": True},
                              timeout=timeout)
        if "exceptionDetails" in res:
            return None
        return res.get("result", {}).get("value")

    async def goto(self, url):
        await self.send("Page.navigate", {"url": url})
        await asyncio.sleep(0.4)

    async def close(self):
        try:
            await self.ws.close()
        except Exception:
            pass


def parse_tests(spec):
    out = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return sorted(set(out))



async def pump_input(br):
    """页面里的 realClick() 只能排队：Vela 交互层要 isTrusted，合成事件无效。
    这里把 window.__TT_INPUT__ 里的点击用 CDP Input 域真发一遍，再回执 ACK。"""
    try:
        raw = await br.evaluate("JSON.stringify(window.__TT_INPUT__ || [])")
        items = json.loads(raw) if raw else []
    except Exception:
        return
    for it in items:
        x, y = it.get("x"), it.get("y")
        if x is None or y is None:
            continue
        try:
            await br.send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y, "button": "none", "clickCount": 0})
            await br.send("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1})
            await asyncio.sleep(0.02)
            await br.send("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1})
        except Exception:
            continue
        try:
            await br.evaluate(
                f"window.__TT_INPUT_ACK__ = {int(it['id'])}; "
                f"window.__TT_INPUT__ = (window.__TT_INPUT__ || []).filter(o => o.id > {int(it['id'])});"
            )
        except Exception:
            pass


async def wait_ready(br, timeout_s):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if await br.evaluate("window.__UI_READY__ === true"):
                return True
        except Exception:
            pass
        await asyncio.sleep(0.3)
    return False


async def wait_profile(br, timeout_s):
    """等 boot 真把数据档案装进来（换页偶发读到空列表 → 工作区 0 格）。"""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if await br.evaluate("(window.__APP__ && window.__APP__.profiles ? window.__APP__.profiles.length : 0) > 0"):
                return True
        except Exception:
            pass
        await asyncio.sleep(0.3)
    return False


async def run_one(br, base, n, fresh, timeout_s, ready_timeout=25):
    url = f"{base}/app/index.html?selftest={n}" + ("&fresh=1" if fresh else "")
    t0 = time.time()
    await br.goto(url)
    # 等页面就绪（有的用例自己等，这里只兜底）
    if not await wait_ready(br, ready_timeout):
        # 换页偶发不 boot（上一页还没拆干净/模块缓存时序），重载一次再等；
        # 仍不就带上 boot 阶段一起报，别只丢一个 TIMEOUT。
        try:
            await br.send("Page.reload", {})
        except Exception:
            pass
        if not await wait_ready(br, ready_timeout):
            try:
                diag = await br.evaluate("JSON.stringify({stage:window.__BOOT_STAGE__,err:window.__BOOT_ERR__,ready:document.readyState})")
            except Exception:
                diag = "{}"
            return {"test": n, "pass": None, "ms": round((time.time() - t0) * 1000),
                    "state": "TIMEOUT", "boot": diag}
    # 除 #1（它自己负责导入）之外，都要求 boot 已经装上档案，否则工作区是 0 格
    if n != 1 and not await wait_profile(br, 8):
        try:
            await br.send("Page.reload", {})
            await wait_ready(br, ready_timeout)
        except Exception:
            pass
    res = None
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        raw = await br.evaluate("window.__RESULT__ && window.__RESULT__.done ? JSON.stringify(window.__RESULT__) : ''")
        if raw:
            res = json.loads(raw)
            break
        await pump_input(br)
        await asyncio.sleep(0.15)
    ms = round((time.time() - t0) * 1000)
    if not res:
        return {"test": n, "pass": None, "ms": ms, "state": "TIMEOUT"}
    return {"test": n, "pass": bool(res.get("pass")), "ms": res.get("elapsedMs", ms),
            "skip": res.get("skip") or None,
            "checks": res.get("checks") or {},
            "errors": (res.get("errors") or [])[:1], "state": "done"}


# 退场项：这些用例考的是 klinecharts 时代的「扩展包 overlay」能力，能力本身已随第 1 批 #7a
# 一起下线（Vela 用官方原生绘图工具 + vela-draw 自绘层）。它们不是「跳过」，而是**没有考的对象**：
# 单独列一节、不计入通过数，也不算红（见 docs/VELA-REMAINING.md §2.2）。
RETIRED = {
    5: ("扩展包 overlay", "扩展包已删除（第 1 批 #7a）；Vela 用官方原生绘图工具"),
    6: ("chart.createOverlay 兼容面", "Vela 无此接口，绘图走 vela-draw 自绘层"),
    7: ("chart.createOverlay 兼容面", "同上（第 6 条的子用例）"),
    9: ("扩展包 overlay 绘制", "扩展包已删除（第 1 批 #7a），无扩展 overlay 可画"),
    14: ("扩展包 overlay 绘制", "同上"),
    17: ("扩展包 overlay 绘制", "同上"),
}


async def main_async(args):
    br = Browser(args.port)
    await br.connect()
    tests = parse_tests(args.tests)
    results = []
    for n in tests:
        if n in RETIRED:
            cap, why = RETIRED[n]
            r = {"test": n, "pass": None, "ms": 0, "state": "RETIRED",
                 "retired": cap, "reason": why, "errors": []}
            results.append(r)
            print(f"[退场   ] #{n:<3} {cap} —— {why}", flush=True)
            continue
        try:
            r = await run_one(br, args.base, n, args.fresh, args.timeout)
        except Exception as e:            # CDP 卡住/浏览器崩了：重连后继续
            print(f"[RECONN] #{n} {type(e).__name__}: {e}", flush=True)
            await br.close()
            br = Browser(args.port)
            await br.connect()
            r = {"test": n, "pass": None, "ms": 0, "state": "CDP_ERROR", "errors": [str(e)[:120]]}
        results.append(r)
        r["state"] = r.get("state") or "done"
        if r.get("state") == "RETIRED":
            pass                                  # 已在上面打过「退场」行
        else:
            mark = "PASS" if r["pass"] else ("FAIL" if r["pass"] is False else "TIMEOUT")
            print(f"[{mark:7}] #{n:<3} {r.get('ms')} ms {r.get('errors') or ''}", flush=True)
    await br.close()

    ran = [r for r in results if r.get("state") != "RETIRED"]
    retired = [r for r in results if r.get("state") == "RETIRED"]
    ok = [r for r in ran if r["pass"]]
    bad = [r for r in ran if not r["pass"]]
    print(f"\n合计 {len(results)}：通过 {len(ok)}，未通过 {len(bad)}，退场 {len(retired)}")
    if bad:
        print("未通过：", ", ".join(f"#{r['test']}({r['state']})" for r in bad))
    if retired:
        print("退场：", ", ".join(f"#{r['test']}({r.get('retired')})" for r in retired))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump({"when": time.strftime("%Y-%m-%d %H:%M:%S"), "results": results}, f, ensure_ascii=False, indent=1)
        print(f"报告：{args.json}")
    return 0 if not bad else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default="9222", help="Chrome 远程调试端口")
    ap.add_argument("--base", default="http://127.0.0.1:8733")
    ap.add_argument("--tests", default="1-49")
    ap.add_argument("--fresh", action="store_true", help="每个用例前清会话/成交/提醒/SMC 指标")
    ap.add_argument("--timeout", type=int, default=90, help="单个用例最长等待秒数")
    ap.add_argument("--json", default="")
    args = ap.parse_args()
    try:
        sys.exit(asyncio.run(main_async(args)))
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
