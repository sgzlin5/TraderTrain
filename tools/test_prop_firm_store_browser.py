"""Exercise real IndexedDB in an isolated headless Chrome profile."""
import asyncio
import argparse
import base64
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


async def run(ws_url, app_test=False, screenshot=None, passing=False, gc=False, precommit=False, gap=False, drill=False, split=False, gap_fail=False, dashboard=False, audit_split=False, audit_heal=False, audit_symbol=False, audit_period=False):
    async with websockets.connect(ws_url, max_size=8 * 1024 * 1024) as ws:
        if screenshot:
            await ws.send(json.dumps({'id': 999, 'method': 'Emulation.setDeviceMetricsOverride', 'params': {
                'width': 1440, 'height': 900, 'deviceScaleFactor': 1, 'mobile': False}}))
            while True:
                if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 999: break
        # Target discovery can precede the initial navigation's execution context.
        for request_id in range(10, 110):
            await ws.send(json.dumps({'id': request_id, 'method': 'Runtime.evaluate', 'params': {
                'expression': "location.protocol === 'http:' && document.readyState === 'complete'", 'returnByValue': True}}))
            while True:
                message = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if message.get('id') == request_id: break
            if message.get('result', {}).get('result', {}).get('value') is True: break
            await asyncio.sleep(0.1)
        else: raise RuntimeError('Test page did not finish loading')
        async def evaluate(request_id, expression):
            await ws.send(json.dumps({'id': request_id, 'method': 'Runtime.evaluate', 'params': {
                'expression': expression, 'awaitPromise': True, 'returnByValue': True}}))
            while True:
                reply = json.loads(await asyncio.wait_for(ws.recv(), 40))
                if reply.get('id') == request_id:
                    result = reply.get('result', {})
                    if result.get('exceptionDetails'): raise RuntimeError(json.dumps(result['exceptionDetails']))
                    return result['result'].get('value')
        if precommit:
            print(await evaluate(1, "import('/tools/test_prop_firm_store_browser.mjs').then(m => m.setupPrecommitReload())"))
            await evaluate(2, 'window.__precommitReloadMarker = true')
            await ws.send(json.dumps({'id': 3, 'method': 'Page.reload'}))
            while True:
                if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 3: break
            for request_id in range(400, 600):
                try:
                    if await evaluate(request_id, "location.protocol === 'http:' && document.readyState === 'complete' && !window.__precommitReloadMarker"): break
                except (KeyError, RuntimeError): pass
                await asyncio.sleep(0.1)
            else: raise RuntimeError('precommit page reload timed out')
            print(await evaluate(4, "import('/tools/test_prop_firm_store_browser.mjs').then(m => m.afterPrecommitReload())"))
            return
        if not app_test and not passing:
            print(await evaluate(1, "import('/tools/test_prop_firm_store_browser.mjs').then(m => m.run())"))
            return
        module = ('/tools/test_prop_firm_pass_browser.mjs' if passing
                  else '/tools/test_offline_drill.mjs' if drill else '/tools/test_prop_firm_app_browser.mjs')
        setup_name = 'setupSymbols' if audit_symbol else 'setupSplit' if split or audit_split else 'setupGc' if gc else 'setup'
        run_name = 'runPeriodAudit' if audit_period else 'runSymbolAudit' if audit_symbol else 'runHealAudit' if audit_heal else 'runSplitAudit' if audit_split else 'runDashboard' if dashboard else 'runSplit' if split else 'runGapFailure' if gap_fail else 'runGap' if gap else 'runGc' if gc else 'run'
        await evaluate(2, f"import('{module}').then(m => m.{setup_name}())")
        await ws.send(json.dumps({'id': 3, 'method': 'Page.navigate', 'params': {'url':
            await evaluate(4, "location.origin + '/app/dashboard.html'" if dashboard else "location.origin + '/app/index.html'")}}))
        while True:
            if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 3: break
        for request_id in range(200, 400):
            try:
                ready = "location.pathname === '/app/dashboard.html' && document.body.dataset.ui === 'vela'" if dashboard else "location.pathname === '/app/index.html' && window.__UI_READY__ === true"
                if await evaluate(request_id, ready):
                    break
            except (KeyError, RuntimeError): pass
            await asyncio.sleep(0.1)
        else:
            diagnostic = await evaluate(601, "({stage:window.__BOOT_STAGE__,error:window.__BOOT_ERR__,url:location.href,ready:document.readyState})")
            raise RuntimeError(f'Application boot timed out: {diagnostic}')
        print(await evaluate(5, f"import('{module}').then(m => m.{run_name}())"))
        if passing or gc or gap or drill or split or gap_fail or dashboard or audit_split or audit_heal or audit_symbol or audit_period: return
        if screenshot:
            await ws.send(json.dumps({'id': 9, 'method': 'Page.captureScreenshot', 'params': {'format': 'png'}}))
            while True:
                message = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if message.get('id') == 9: break
            screenshot.write_bytes(base64.b64decode(message['result']['data']))
        await evaluate(6, 'window.__pfReloadMarker = true')
        await ws.send(json.dumps({'id': 7, 'method': 'Page.reload'}))
        while True:
            if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 7: break
        for request_id in range(400, 600):
            try:
                if await evaluate(request_id, "!window.__pfReloadMarker && window.__UI_READY__ === true"): break
            except (KeyError, RuntimeError): pass
            await asyncio.sleep(0.1)
        else:
            diagnostic = await evaluate(602, "({stage:window.__BOOT_STAGE__,error:window.__BOOT_ERR__,url:location.href,ready:document.readyState})")
            raise RuntimeError(f'Application reload timed out: {diagnostic}')
        print(await evaluate(8, "import('/tools/test_prop_firm_app_browser.mjs').then(m => m.afterReload())"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--app', action='store_true')
    parser.add_argument('--screenshot', action='store_true')
    parser.add_argument('--passing', action='store_true')
    parser.add_argument('--gc', action='store_true')
    parser.add_argument('--precommit', action='store_true')
    parser.add_argument('--gap', action='store_true')
    parser.add_argument('--split', action='store_true')
    parser.add_argument('--gap-fail', action='store_true')
    parser.add_argument('--dashboard', action='store_true')
    parser.add_argument('--audit-split', action='store_true')
    parser.add_argument('--audit-heal', action='store_true')
    parser.add_argument('--audit-symbol', action='store_true')
    parser.add_argument('--audit-period', action='store_true')
    parser.add_argument('--drill', action='store_true', help='offline end-to-end drill (replay → bracket → report → journal → migration)')
    args = parser.parse_args()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    cache = (ROOT / '.cache').resolve()
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='pf-browser-', dir=cache, ignore_cleanup_errors=True) as profile:
        if not pathlib.Path(profile).resolve().is_relative_to(cache):
            raise RuntimeError('Browser profile must remain inside the test cache')
        chrome = subprocess.Popen([str(CHROME), '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
            '--remote-debugging-port=0', f'--user-data-dir={profile}',
            f'http://127.0.0.1:{server.server_port}/app/fixtures/'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            port_file = pathlib.Path(profile) / 'DevToolsActivePort'
            for _ in range(100):
                if port_file.exists(): break
                if chrome.poll() is not None: raise RuntimeError('Chrome exited before starting')
                time.sleep(0.1)
            port = port_file.read_text().splitlines()[0]
            page = None
            for _ in range(100):
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/json', timeout=5) as response:
                    pages = json.load(response)
                page = next((x for x in pages if x['type'] == 'page' and x['url'].startswith('http://127.0.0.1:')), None)
                if page: break
                time.sleep(0.1)
            if page is None: raise RuntimeError('Chrome did not load the test origin')
            screenshot = cache / 'pf-browser-preview.png' if args.screenshot else None
            asyncio.run(run(page['webSocketDebuggerUrl'], args.app or args.gc or args.gap or args.drill or args.split or args.gap_fail or args.dashboard or args.audit_split or args.audit_heal or args.audit_symbol or args.audit_period, screenshot,
                             args.passing, args.gc, args.precommit, args.gap, args.drill, args.split, args.gap_fail, args.dashboard, args.audit_split, args.audit_heal, args.audit_symbol, args.audit_period))
        finally:
            chrome.terminate()
            try: chrome.wait(timeout=5)
            except subprocess.TimeoutExpired: chrome.kill(); chrome.wait()
            server.shutdown()


if __name__ == '__main__':
    main()
