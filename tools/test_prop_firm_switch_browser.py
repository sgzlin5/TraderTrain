"""换考核品种（同一考试号 ES→GC）的浏览器端到端回归。

拉起隔离的 headless Chrome + 临时 http 服务，写入两份 1 分钟合成行情，
在 ES 上开考、持仓时尝试换品种（应被拒）、平仓后换到 GC（账本延续）、
再用 GC 下平一单验证 $100/点，最后退出考试确认回到 ES 档案。
"""
import asyncio
import functools
import http.server
import json
import pathlib
import subprocess
import tempfile
import threading
import time
import urllib.request

import websockets

ROOT = pathlib.Path(__file__).resolve().parents[1]
CHROME = pathlib.Path(r'C:\Program Files\Google\Chrome\Application\chrome.exe')
MODULE = '/tools/test_prop_firm_switch_browser.mjs'


async def drive(ws_url):
    async with websockets.connect(ws_url, max_size=8 * 1024 * 1024) as ws:
        async def evaluate(request_id, expression):
            await ws.send(json.dumps({'id': request_id, 'method': 'Runtime.evaluate', 'params': {
                'expression': expression, 'awaitPromise': True, 'returnByValue': True}}))
            while True:
                reply = json.loads(await asyncio.wait_for(ws.recv(), 60))
                if reply.get('id') == request_id:
                    result = reply.get('result', {})
                    if result.get('exceptionDetails'):
                        raise RuntimeError(json.dumps(result['exceptionDetails'])[:1200])
                    return result['result'].get('value')

        # 等初始页面可用
        for request_id in range(10, 110):
            if await evaluate(request_id, "location.protocol === 'http:' && document.readyState === 'complete'"):
                break
            await asyncio.sleep(0.1)
        else:
            raise RuntimeError('test page did not load')

        print('setup:', await evaluate(200, f"import('{MODULE}').then(m => m.setupSwitch())"))

        await ws.send(json.dumps({'id': 201, 'method': 'Page.navigate',
                                  'params': {'url': await evaluate(202, "location.origin + '/app/index.html'")}}))
        while True:
            if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 201:
                break
        for request_id in range(210, 400):
            try:
                if await evaluate(request_id, "location.pathname === '/app/index.html' && window.__UI_READY__ === true"):
                    break
            except (KeyError, RuntimeError):
                pass
            await asyncio.sleep(0.1)
        else:
            diagnostic = await evaluate(401, "({stage:window.__BOOT_STAGE__,error:window.__BOOT_ERR__,href:location.href})")
            raise RuntimeError(f'application boot timed out: {diagnostic}')

        print('run:', await evaluate(402, f"import('{MODULE}').then(m => m.runSwitch())"))


def main():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    cache = (ROOT / '.cache').resolve()
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='pf-switch-', dir=cache, ignore_cleanup_errors=True) as profile:
        chrome = subprocess.Popen([str(CHROME), '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
                                   '--remote-debugging-port=0', f'--user-data-dir={profile}',
                                   f'http://127.0.0.1:{server.server_port}/app/fixtures/'],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            port_file = pathlib.Path(profile) / 'DevToolsActivePort'
            for _ in range(150):
                if port_file.exists():
                    break
                if chrome.poll() is not None:
                    raise RuntimeError('chrome exited before starting')
                time.sleep(0.1)
            port = port_file.read_text().splitlines()[0]
            page = None
            for _ in range(100):
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/json', timeout=5) as response:
                    pages = json.load(response)
                page = next((x for x in pages if x['type'] == 'page' and x['url'].startswith('http://127.0.0.1:')), None)
                if page:
                    break
                time.sleep(0.1)
            if page is None:
                raise RuntimeError('chrome did not open the test origin')
            asyncio.run(drive(page['webSocketDebuggerUrl']))
        finally:
            chrome.terminate()
            try:
                chrome.wait(timeout=5)
            except subprocess.TimeoutExpired:
                chrome.kill()
                chrome.wait()
            server.shutdown()


if __name__ == '__main__':
    main()
