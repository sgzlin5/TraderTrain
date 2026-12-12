"""Run the native workspace against a local IndexedDB fixture in isolated Chrome."""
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
CACHE = ROOT / '.cache' / 'native-workspace-test'
CHROME = pathlib.Path(r'C:\Program Files\Google\Chrome\Application\chrome.exe')


async def check(url, ui=False, screenshot=None):
    async with websockets.connect(url, max_size=8 * 1024 * 1024) as ws:
        if screenshot:
            await ws.send(json.dumps({'id': 900, 'method': 'Emulation.setDeviceMetricsOverride', 'params': {
                'width': 1440, 'height': 900, 'deviceScaleFactor': 1, 'mobile': False}}))
            while True:
                if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 900: break
        for request_id in range(1, 401):
            expression = '''(() => {
              if (!location.pathname.endsWith('/native-workspace.html')) return {status:'loading'};
              const status = document.getElementById('status');
              const start = document.getElementById('startReplay');
              if (!status || !start) return {status:'loading'};
              if (status.classList.contains('error')) return {status:'error', error:status.textContent};
              if (!window.__uiPhase && !start.disabled) { window.__uiPhase = 'starting'; start.click(); }
              if (window.__uiPhase === 'starting' && status.textContent.startsWith('回放已开始')) {
                const step = document.getElementById('backtestStep');
                if (step.disabled) return {status:'error', error:'step is disabled'};
                const before = status.textContent;
                step.click();
                if (!status.textContent.startsWith('回放进度') || status.textContent.slice(5) === before.slice(6)) return {status:'error', error:'step did not advance: ' + status.textContent};
                return {status:'pass', result:{profile:document.getElementById('profile').value, before, after:status.textContent}};
              }
              return {status:'loading', phase:window.__uiPhase, message:status.textContent};
            })()''' if ui else '({...(window.__nativeWorkspaceTest || {status:"loading"}),stage:window.__nativeStage,calls:window.__nativeCalls?.slice(-3)})'
            await ws.send(json.dumps({'id': request_id, 'method': 'Runtime.evaluate', 'params': {
                'expression': expression, 'returnByValue': True}}))
            while True:
                message = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if message.get('id') == request_id:
                    break
            state = message.get('result', {}).get('result', {}).get('value', {})
            if state.get('status') == 'pass':
                if screenshot:
                    await ws.send(json.dumps({'id': 901, 'method': 'Page.captureScreenshot', 'params': {'format': 'png'}}))
                    while True:
                        result = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        if result.get('id') == 901: break
                    screenshot.write_bytes(base64.b64decode(result['result']['data']))
                print('PASS: native workspace and local IndexedDB provider', json.dumps(state['result']))
                return
            if state.get('status') == 'error':
                raise RuntimeError(state.get('error'))
            await asyncio.sleep(0.1)
        raise TimeoutError(f'native workspace test timed out: {state}')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--real', action='store_true', help='use local XAUUSD and ES year files')
    parser.add_argument('--lookahead', action='store_true', help='compare native indicator inputs with different future bars')
    parser.add_argument('--ui', action='store_true', help='open the native workspace preview with a local fixture')
    parser.add_argument('--journal', action='store_true', help='verify bundled Journal Core in the browser')
    parser.add_argument('--screenshot', action='store_true', help='capture the native workspace preview at desktop size')
    args = parser.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    subprocess.run(['node', str(ROOT / 'node_modules' / 'esbuild' / 'bin' / 'esbuild'),
                    str(ROOT / 'tools' / 'test_native_workspace_entry.mjs'), '--bundle', '--format=esm',
                    f'--outfile={CACHE / "bundle.js"}'], cwd=ROOT, check=True)
    (CACHE / 'index.html').write_text('<!doctype html><meta charset="utf-8"><style>html,body,#chart{height:100%;margin:0}</style><div id="chart"></div><script type="module" src="bundle.js"></script>', encoding='utf-8')
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix='profile-', dir=CACHE, ignore_cleanup_errors=True) as profile:
        chrome = subprocess.Popen([str(CHROME), '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
            '--remote-debugging-port=0', f'--user-data-dir={profile}',
            f'http://127.0.0.1:{server.server_port}/.cache/native-workspace-test/index.html' + ('?ui=1' if args.ui else '?lookahead=1' if args.lookahead else '?journal=1' if args.journal else '?real=1' if args.real else '')],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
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
                page = next((p for p in pages if p['type'] == 'page' and '127.0.0.1' in p['url']), None)
                if page: break
                time.sleep(0.1)
            if not page: raise RuntimeError('Chrome did not open test page')
            asyncio.run(check(page['webSocketDebuggerUrl'], args.ui, CACHE / 'native-preview.png' if args.screenshot else None))
        finally:
            chrome.terminate()
            try: chrome.wait(timeout=5)
            except subprocess.TimeoutExpired: chrome.kill(); chrome.wait()
            server.shutdown()


if __name__ == '__main__':
    main()
