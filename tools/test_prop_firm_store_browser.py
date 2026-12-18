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
DAILY_FIXTURE = {}


class BrowserTestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, baseline_root=None, **kwargs):
        self.baseline_root = baseline_root
        super().__init__(*args, **kwargs)

    def translate_path(self, path):
        local = pathlib.Path(super().translate_path(path))
        if self.baseline_root:
            relative = local.relative_to(ROOT)
            if relative.parts and relative.parts[0] == 'app':
                return str(self.baseline_root / relative)
        return str(local)

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        question = DAILY_FIXTURE.get('question')
        path = self.path.split('?')[0]
        if question and path == '/api/license/status':
            return self._json({'ok': True, 'licensed': True, 'user': {'sid': 'browser-test'}})
        if question and path == '/api/cloud/daily-question':
            return self._json({'ok': True, 'question': question})
        if question and path == '/api/cloud/daily-status':
            return self._json({'ok': True, 'issueDay': question['issueDay'], 'questionVersion': question['questionVersion'],
                               'attempted': bool(DAILY_FIXTURE.get('attempt')), 'completed': bool(DAILY_FIXTURE.get('completed'))})
        if question and path == '/api/leaderboard':
            return self._json({'ok': True, 'entries': []})
        return super().do_GET()

    def do_POST(self):
        question = DAILY_FIXTURE.get('question')
        if not question or self.path not in ('/api/cloud/daily-start', '/api/scores'):
            return self.send_error(501)
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        attempt = body.get('attemptId')
        if not attempt or any(body.get(key) != question[key] for key in ('issueDay', 'questionVersion')):
            return self._json({'ok': False, 'error': 'bad_attempt'}, 400)
        if self.path == '/api/scores':
            trades = body.get('trades') or []
            if attempt != DAILY_FIXTURE.get('attempt') or len(trades) != 1 or trades[0].get('initialStop') != 2998:
                return self._json({'ok': False, 'error': 'bad_trades'}, 400)
            if not DAILY_FIXTURE.get('failed_submission'):
                DAILY_FIXTURE['failed_submission'] = True
                return self._json({'ok': False, 'message': '暂时无法上传'}, 503)
            DAILY_FIXTURE['completed'] = True
            return self._json({'ok': True, 'score': {'net': 595.4, 'riskSum': 200, 'count': 1, 'r': 2.98, 'rankable': True}})
        if DAILY_FIXTURE.setdefault('attempt', attempt) != attempt:
            return self._json({'ok': False, 'error': 'daily_already_played'}, 409)
        return self._json({'ok': True, 'issueDay': question['issueDay'], 'questionVersion': question['questionVersion']})


async def run(ws_url, app_test=False, screenshot=None, passing=False, gc=False, precommit=False, gap=False, drill=False, split=False, gap_fail=False, dashboard=False, audit_split=False, audit_heal=False, audit_symbol=False, audit_period=False, drawing_geometry=False, home_navigation=False, new_backtest=False, honors=False, performance=False):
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
        if not app_test and not passing and not honors:
            print(await evaluate(1, "import('/tools/test_prop_firm_store_browser.mjs').then(m => m.run())"))
            return
        module = ('/tools/benchmark_chart_browser.mjs' if performance
                  else '/tools/test_prop_firm_pass_browser.mjs' if passing or honors
                  else '/tools/test_offline_drill.mjs' if drill else '/tools/test_prop_firm_app_browser.mjs')
        setup_name = 'setupSymbols' if audit_symbol else 'setupSplit' if split or audit_split else 'setupGc' if gc else 'setup'
        run_name = 'runPeriodAudit' if audit_period else 'runSymbolAudit' if audit_symbol else 'runHealAudit' if audit_heal else 'runSplitAudit' if audit_split else 'runDashboard' if dashboard else 'runSplit' if split else 'runGapFailure' if gap_fail else 'runGap' if gap else 'runGc' if gc else 'run'
        if honors:
            url = await evaluate(2, f"import('{module}').then(m => m.setupHonors())")
        else:
            await evaluate(2, f"import('{module}').then(m => m.{setup_name}())")
            url = await evaluate(4, "location.origin + '/app/dashboard.html'" if dashboard or new_backtest else "location.origin + '/app/index.html'")
        await ws.send(json.dumps({'id': 3, 'method': 'Page.navigate', 'params': {'url': url}}))
        while True:
            if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 3: break
        for request_id in range(200, 400):
            try:
                ready = "location.pathname === '/app/dashboard.html' && document.body.dataset.ui === 'vela'" if dashboard or new_backtest else "location.pathname === '/app/index.html' && window.__UI_READY__ === true"
                if await evaluate(request_id, ready):
                    break
            except (KeyError, RuntimeError): pass
            await asyncio.sleep(0.1)
        else:
            diagnostic = await evaluate(601, "({stage:window.__BOOT_STAGE__,error:window.__BOOT_ERR__,url:location.href,ready:document.readyState})")
            raise RuntimeError(f'Application boot timed out: {diagnostic}')
        if performance:
            result = await evaluate(691, f"import('{module}').then(m => m.run())")
            point = await evaluate(692, f"import('{module}').then(m => m.preparePointerProbe())")
            x, y = point['x'], point['y']

            async def pointer(request_id, kind, px, py, **options):
                await ws.send(json.dumps({'id': request_id, 'method': 'Input.dispatchMouseEvent',
                    'params': {'type': kind, 'x': px, 'y': py, **options}}))
                while True:
                    reply = json.loads(await asyncio.wait_for(ws.recv(), 10))
                    if reply.get('id') == request_id:
                        if reply.get('error'): raise RuntimeError(reply['error'])
                        break

            await pointer(700, 'mouseMoved', x, y)
            await pointer(701, 'mousePressed', x, y, button='left', buttons=1, clickCount=1)
            for i in range(1, 21):
                await pointer(701 + i, 'mouseMoved', x + i * 6, y, button='left', buttons=1)
                await asyncio.sleep(0.016)
            await pointer(730, 'mouseReleased', x + 120, y, button='left', buttons=0, clickCount=1)
            for i in range(12):
                await pointer(731 + i, 'mouseWheel', x, y, deltaX=0, deltaY=-40)
                await asyncio.sleep(0.020)
            await asyncio.sleep(0.3)
            result['pointer'] = await evaluate(750, f"import('{module}').then(m => m.finishPointerProbe())")
            print(json.dumps(result, indent=2))
            return
        if new_backtest:
            result = await evaluate(690, """(() => {
              document.getElementById('dbNewRun').click();
              const dialog=document.querySelector('.db-new-dialog');
              if (!dialog?.open) throw Error('new backtest dialog did not open');
              return {open:dialog.open};
            })()""")
            if not result.get('open'): raise RuntimeError('dialog did not open')
            if screenshot:
                await ws.send(json.dumps({'id': 691, 'method': 'Page.captureScreenshot', 'params': {'format': 'png'}}))
                while True:
                    shot = json.loads(await asyncio.wait_for(ws.recv(), 10))
                    if shot.get('id') == 691: break
                screenshot.write_bytes(base64.b64decode(shot['result']['data']))
            await evaluate(6910, """(async () => {
              const start=document.getElementById('newRunStart'), previous=start.value;
              start.value='1900-01-01T00:00'; document.getElementById('newRunForm').requestSubmit();
              for (let i=0; i<40 && document.getElementById('newRunError').hidden; i++) await new Promise(r=>setTimeout(r,25));
              if (document.getElementById('newRunError').hidden || !document.querySelector('.db-new-dialog').open) throw Error('invalid start was accepted');
              start.value=previous;
            })()""")
            await evaluate(692, """(() => {
              document.getElementById('newRunName').value='浏览器回测';
              document.getElementById('newRunTag').value='测试策略';
              document.getElementById('newRunCapital').value='50000';
              document.getElementById('newRunMicro').click();
              document.getElementById('newRunFee').value='0.50';
              document.getElementById('newRunForm').requestSubmit();
              return true;
            })()""")
            for request_id in range(900, 1100):
                try:
                    if await evaluate(request_id, "location.pathname.endsWith('/index.html') && window.__UI_READY__ === true"): break
                except (KeyError, RuntimeError): pass
                await asyncio.sleep(0.1)
            else:
                diagnostic = await evaluate(1101, "({url:location.href,error:document.getElementById('newRunError')?.textContent,stage:window.__BOOT_STAGE__,status:document.getElementById('stMsg')?.textContent})")
                raise RuntimeError('new backtest navigation timed out: ' + json.dumps(diagnostic))
            state = await evaluate(1102, """(() => { const s=window.__APP__, t=s.trade;
              return {name:s.session?.name,tag:s.session?.tags?.[0],isolated:s.session?.isolatedDrawings,
                capital:t?.equity,kind:t?.accountSnapshot()?.kind,micro:t?.micro,fee:t?.fee,point:t?.contract?.pointValue,
                start:s.session?.startTs,cursor:s.replay?.cursor,period:s.app?.periodKey,replay:s.replayMode,
                drawingKey:s.workspace?.active?.draw?.key(),status:document.getElementById('stMsg')?.textContent,
                windowLoads:s.app.stats.loads, marketLoads:s.app.feed.calls.filter(c => !c.fn).map(c=>c.tf),
                futureVisible:s.app.bars.allBars().some(bar=>bar.timestamp>s.replay.cursor)}; })()""")
            if not (state.get('name') == '浏览器回测' and state.get('tag') == '测试策略' and state.get('isolated') and
                    state.get('capital') == 50000 and state.get('kind') == 'futures' and state.get('micro') and
                    state.get('fee') == 0.5 and state.get('point') == 10 and state.get('cursor') == state.get('start') and
                    state.get('period') == '1m' and state.get('replay') and state.get('drawingKey', '').startswith('draw-session:') and
                    state.get('windowLoads') == 1 and state.get('marketLoads') == ['1m'] and not state.get('futureVisible')):
                raise AssertionError('new backtest settings were not applied: ' + json.dumps(state, ensure_ascii=False))
            isolation = await evaluate(11020, """(async () => { const s=window.__APP__, old=s.session, cell=s.workspace.active;
              const p=s.app.lastBar();
              cell.app.chart.drawings.add('hline', {anchors:[{time:p.timestamp,price:p.close}]});
              await cell.draw.persist();
              const {SessionStore}=await import('/app/src/session.js'), {activateAccount}=await import('/app/src/sessionUi.js');
              const store=new SessionStore(), other=await store.create({symbol:old.symbol,name:'另一会话',startTs:old.startTs,period:'1m'});
              other.isolatedDrawings=true; other.account=structuredClone(old.account); await store.save(other);
              s.session=other; await activateAccount(other);
              const otherCount=cell.app.chart.drawings.toJSON().drawings.length;
              s.session=old; await activateAccount(old); await store.setActive(old.id);
              return {otherCount,restoredCount:cell.app.chart.drawings.toJSON().drawings.length}; })()""")
            if isolation.get('otherCount') != 0 or isolation.get('restoredCount') != 1:
                raise AssertionError('drawings are not isolated across sessions: ' + json.dumps(isolation))
            before_reload = await evaluate(1103, """(async () => { const s=window.__APP__, t=s.trade, b=s.app.lastBar();
              t.setQty(2); if (!t.openMarket('long', b.close, b, { sl: b.close - 100 }).ok) throw Error('cannot open futures position');
              if (await s.replay.step(2) !== 2) throw Error('backtest did not advance');
              await s._tradeSave;
              return {cursor:s.replay.cursor, realized:t.realized, qty:t.pos?.qty}; })()""")
            await evaluate(11030, 'window.__newBacktestReloadMarker = true')
            await ws.send(json.dumps({'id': 1104, 'method': 'Page.reload'}))
            while True:
                if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == 1104: break
            for request_id in range(1105, 1305):
                try:
                    if await evaluate(request_id, "!window.__newBacktestReloadMarker && window.__UI_READY__ === true"): break
                except (KeyError, RuntimeError): pass
                await asyncio.sleep(0.1)
            else: raise RuntimeError('new backtest reload timed out')
            restored = await evaluate(1306, """(() => { const s=window.__APP__, t=s.trade;
              return {cursor:s.replay.cursor, visible:s.app.lastBar()?.timestamp, realized:t.realized,
                qty:t.pos?.qty, capital:t.equity, point:t.contract?.pointValue, chartVisible:document.getElementById('chart').style.visibility}; })()""")
            if not (restored.get('cursor') == before_reload.get('cursor') == restored.get('visible') and
                    restored.get('qty') == before_reload.get('qty') == 2 and restored.get('realized') == before_reload.get('realized') == -1 and
                    restored.get('capital') == 50000 and restored.get('point') == 10 and restored.get('chartVisible') != 'hidden'):
                raise AssertionError('new backtest did not restore account and cursor: ' + json.dumps(restored))
            print('PASS: new backtest creates and restores its isolated micro account and replay cursor')
            return
        if home_navigation:
            await evaluate(700, "import('/tools/test_prop_firm_app_browser.mjs').then(m => m.prepareHomeNavigation())")
            await evaluate(701, "document.getElementById('wsHome').click(); true")
            for request_id in range(720, 820):
                try:
                    if await evaluate(request_id, "location.pathname.endsWith('/dashboard.html') && document.readyState === 'complete'"): break
                except (KeyError, RuntimeError): pass
                await asyncio.sleep(0.1)
            else: raise RuntimeError('home navigation timed out')
            saved = await evaluate(821, """import('/app/src/propFirmStore.js').then(async m => {
              const exam = await m.getActiveExam();
              return {id: exam?.id, expected: sessionStorage.getItem('home-exam-id'), position: exam?.account?.position || exam?.account?.pos};
            })""")
            if not saved or saved.get('id') != saved.get('expected') or not saved.get('position'):
                raise AssertionError('exam position was not saved before navigating home: ' + json.dumps(saved))
            print('PASS: home navigation saves the active exam and opens the dashboard')
            return
        if drawing_geometry:
            # Use real CDP pointer input: dispatchEvent does not activate CSS :active.
            rect = await evaluate(701, """(() => {
              const button = document.querySelector('.vela-dtb-cell .vela-dtb-arrow');
              if (!button) throw Error('drawing toolbar arrow not found');
              const cell = button.closest('.vela-dtb-cell').getBoundingClientRect();
              const box = button.getBoundingClientRect();
              return {cellX:cell.x+cell.width/2, cellY:cell.y+cell.height/2, x:box.x+box.width/2, y:box.y+box.height/2};
            })()""")
            async def mouse(request_id, kind, x, y, button='none', buttons=0):
                await ws.send(json.dumps({'id': request_id, 'method': 'Input.dispatchMouseEvent', 'params': {
                    'type': kind, 'x': x, 'y': y, 'button': button, 'buttons': buttons, 'clickCount': 1 if button == 'left' else 0}}))
                while True:
                    if json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') == request_id: break
            await mouse(702, 'mouseMoved', rect['cellX'], rect['cellY'])
            await mouse(703, 'mouseMoved', rect['x'], rect['y'])
            measure = """(() => { const e = document.querySelector('.vela-dtb-cell .vela-dtb-arrow');
              const b = e.getBoundingClientRect(), c = e.closest('.vela-dtb-cell').getBoundingClientRect();
              return {top:b.top, height:b.height, cellCenter:c.top+c.height/2, transform:getComputedStyle(e).transform}; })()"""
            before = await evaluate(704, measure)
            await mouse(705, 'mousePressed', rect['x'], rect['y'], 'left', 1)
            pressed = await evaluate(706, measure)
            await mouse(707, 'mouseReleased', rect['x'], rect['y'], 'left', 0)
            opened = await evaluate(708, "document.querySelector('.vela-dtb-cell .vela-dtb-arrow').closest('.vela-dtb-cell').classList.contains('vela-open')")
            print('drawing arrow geometry:', json.dumps({'before': before, 'pressed': pressed}))
            if abs(before['top'] - pressed['top']) > 0.5 or abs(pressed['top'] + pressed['height']/2 - pressed['cellCenter']) > 1:
                raise AssertionError('drawing toolbar arrow moved away from its center while pressed')
            if not opened: raise AssertionError('drawing toolbar menu did not open')
            details = await evaluate(709, """(() => { const e = document.querySelector('.vela-dtb-flyout .vela-dtb-item');
              const badge = e?.querySelector('.vela-dtb-badge'), s = e && getComputedStyle(e);
              const r = e?.getBoundingClientRect(), b = badge?.getBoundingClientRect();
              return {label:e?.getAttribute('aria-label'), height:r?.height, badgeHeight:b?.height,
                paddingTop:s?.paddingTop, paddingBottom:s?.paddingBottom, border:s?.borderTopWidth,
                background:s?.backgroundColor, itemTop:r?.top, itemBottom:r?.bottom, badgeTop:b?.top, badgeBottom:b?.bottom}; })()""")
            print('drawing menu item geometry:', json.dumps(details))
            groups = await evaluate(711, """(() => [...document.querySelectorAll('.vela-dtb-cell .vela-dtb-arrow')].map(e => {
              const cell=e.closest('.vela-dtb-cell'), a=e.getBoundingClientRect(), c=cell.getBoundingClientRect();
              return {group:cell.dataset.group || 'magnet', offset:Math.round((a.top+a.height/2-c.top-c.height/2)*100)/100};
            }))()""")
            print('drawing toolbar arrow offsets:', json.dumps(groups))
            if any(abs(g['offset']) > 1 for g in groups): raise AssertionError('a drawing toolbar arrow is not centered')
            floating = await evaluate(710, """(async () => {
              const app = window.__APP__.app, bars = app.bars.allBars(), d = app.chart.drawings;
              const a = bars.at(-60), b = bars.at(-20);
              const rec = d.add('trendline', {anchors:[{time:a.timestamp,price:a.close},{time:b.timestamp,price:b.close}]});
              d.openSettings(rec.id);
              await new Promise(r => setTimeout(r, 400));
              return [...document.querySelectorAll('.vela-dpop button')].slice(0, 5).map(e => {
                const s = getComputedStyle(e); return {class:e.className, tip:e.dataset.tip, inline:e.getAttribute('style'),
                  height:s.height, padding:s.padding, background:s.backgroundColor, border:s.borderTopWidth}; });
            })()""")
            print('drawing floating controls:', json.dumps(floating))
            float_rect = await evaluate(712, """(() => { const e=document.querySelector('.vela-dpop button.vela-dpop-btn[data-tip="Styles"]');
              if (!e) return null; const r=e.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()""")
            if float_rect:
                await mouse(713, 'mouseMoved', float_rect['x'], float_rect['y'])
                await mouse(714, 'mousePressed', float_rect['x'], float_rect['y'], 'left', 1)
                transform = await evaluate(715, "getComputedStyle(document.querySelector('.vela-dpop button.vela-dpop-btn[data-tip=Styles]')).transform")
                await mouse(716, 'mouseReleased', float_rect['x'], float_rect['y'], 'left', 0)
                print('drawing floating pressed transform:', transform)
            print('PASS: drawing toolbar arrow stays centered and opens its menu')
            return
        if honors:
            await evaluate(5, f"import('{module}').then(m => m.passStandalone())")
            await evaluate(6, "document.getElementById('pfLeave').click()")
            for request_id in range(2000, 2240):
                try:
                    if await evaluate(request_id, "location.pathname.endsWith('/propfirm.html') && Boolean(document.body.dataset.ui)"):
                        break
                except (KeyError, RuntimeError): pass
                await asyncio.sleep(0.1)
            else: raise RuntimeError('PF page did not load')
            print(await evaluate(7, f"import('{module}').then(m => m.assertHonors())"))
            await ws.send(json.dumps({'id': 8, 'method': 'Page.printToPDF', 'params': {'preferCSSPageSize': True}}))
            while True:
                reply = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if reply.get('id') == 8: break
            pdf = base64.b64decode(reply['result']['data'])
            if not pdf.startswith(b'%PDF-') or b'/Count 1\n' not in pdf:
                raise RuntimeError('Certificate must print on one PDF page')
            if not await evaluate(9, "window.dispatchEvent(new Event('afterprint')); !document.getElementById('pfCertificatePrint')"):
                raise RuntimeError('Print view was not cleaned up')
            print('PASS: a single-page certificate PDF printed from the PF page')
            return
        print(await evaluate(5, f"import('{module}').then(m => m.{run_name}())"))
        if dashboard:
            async def wait_dashboard_flow(expression):
                for request_id in range(2000, 2240):
                    try:
                        if await evaluate(request_id, expression): return
                    except (KeyError, RuntimeError): pass
                    await asyncio.sleep(.1)
                context = await evaluate(2240, "({url:location.href,stage:window.__BOOT_STAGE__,status:document.getElementById('dbPfStatus')?.textContent || document.getElementById('dbSessionError')?.textContent || document.getElementById('dbChallengeStatus')?.textContent})")
                raise RuntimeError(f'Dashboard workflow did not finish: {context}')

            async def click_and_wait(selector, expression):
                target = json.dumps(selector)
                await evaluate(198, f"""(() => {{
                    const button = document.querySelector({target});
                    if (!button?.getClientRects().length || button.matches(':disabled')) throw new Error('Control is not available: ' + {target});
                    setTimeout(() => button.click(), 100);
                }})()""")
                await wait_dashboard_flow(expression)

            home = "location.pathname.endsWith('/dashboard.html') && Boolean(document.body.dataset.ui)"
            await evaluate(197, "setTimeout(() => location.reload(), 100)")
            await wait_dashboard_flow(f"{home} && Boolean(document.getElementById('dbResume'))")
            print(await evaluate(196, f"import('{module}').then(m => m.assertSessionOverview())"))
            await click_and_wait('#dbQuickReview', "document.getElementById('dbReportTitle')?.textContent === '开盘结构'")
            print('PASS: quick review opens the latest visible activity, skipping the newer blank session')
            await evaluate(1961, f"import('{module}').then(m => m.removeBlankSession())")
            await click_and_wait('.db-report-back', f"{home} && Boolean(document.getElementById('dbResume')?.getClientRects().length)")
            await click_and_wait('#dbResume', "Boolean(window.__APP__?.session && window.__UI_READY__ && document.getElementById('chart')?.style.visibility !== 'hidden')")
            print(await evaluate(195, f"import('{module}').then(m => m.assertDashboardResume())"))
            await click_and_wait('#wsHome', home)
            await evaluate(193, f"import('{module}').then(m => m.seedPfSelectionProfiles())")
            pf = "location.pathname.endsWith('/propfirm.html') && Boolean(document.getElementById('dbPfSubmit'))"
            await click_and_wait('.db-nav a[href*="propfirm.html"]', pf)
            await click_and_wait('#dbPfCancel', home)
            await click_and_wait('.db-nav a[href*="propfirm.html"]', f"{pf} && !document.getElementById('dbPfSubmit').disabled")
            await ws.send(json.dumps({'id': 199, 'method': 'Emulation.setDeviceMetricsOverride', 'params': {
                'width': 360, 'height': 800, 'deviceScaleFactor': 1, 'mobile': True}}))
            while json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') != 199: pass
            if not await evaluate(200, """(() => {
              const form = document.getElementById('dbPfForm');
              const rect = form.getBoundingClientRect();
              return !form.closest('dialog') && rect.left >= 0 && rect.right <= 360 && form.scrollWidth <= form.clientWidth;
            })()"""):
                raise RuntimeError('PF setup overflows a 360px screen')
            print(await evaluate(194, f"import('{module}').then(m => m.preparePfPage())"))
            await click_and_wait('#dbPfRulesConfirm', "document.getElementById('dbPfSuccessDialog')?.open === true")
            print(await evaluate(201, f"import('{module}').then(m => m.assertPfAccountIssued())"))
            await click_and_wait('#dbPfChoose', f"{pf} && !document.getElementById('dbPfSuccessDialog').open")
            exam_ready = "Boolean(window.__APP__?.pfController?.sim && document.getElementById('chart')?.style.visibility !== 'hidden')"
            await click_and_wait('#dbPfContracts [data-symbol="ES"]', exam_ready)
            first = await evaluate(202, f"import('{module}').then(m => m.assertDashboardExam('ES'))")
            await evaluate(2021, f"import('{module}').then(m => m.bookDashboardExamTrade())")
            await click_and_wait('#wsReportKit', "document.getElementById('reportPfAccount')?.getBoundingClientRect().width > 0")
            await click_and_wait('#reportPfAccount', "document.getElementById('pfLeave')?.getBoundingClientRect().width > 0")
            await evaluate(204, "setTimeout(() => document.getElementById('pfLeave').click(), 100)")
            await wait_dashboard_flow(f"{pf} && document.querySelector('#dbPfContracts [data-symbol=ES]')?.disabled === false")
            await click_and_wait('#dbPfContracts [data-symbol="ES"]', exam_ready)
            resumed = await evaluate(206, f"import('{module}').then(m => m.assertDashboardExam('ES'))")
            if first != resumed: raise RuntimeError('Continuing the PF exam created a different exam')
            print('PASS: confirm PF settings, open chart, leave, and resume the same exam')
            await click_and_wait('#wsHome', home)
            DAILY_FIXTURE['question'] = await evaluate(207, f"import('{module}').then(m => m.seedDashboardChallenge())")
            challenge = "location.pathname.endsWith('/challenge.html') && document.getElementById('dbChallengeRandomStart')?.disabled === false"
            await click_and_wait('.db-nav a[href*="challenge.html"]', challenge)
            print(await evaluate(2081, f"import('{module}').then(m => m.assertChallengeLayout(true))"))
            await ws.send(json.dumps({'id': 2082, 'method': 'Emulation.setDeviceMetricsOverride', 'params': {
                'width': 1160, 'height': 800, 'deviceScaleFactor': 1, 'mobile': False}}))
            while json.loads(await asyncio.wait_for(ws.recv(), 10)).get('id') != 2082: pass
            await wait_dashboard_flow("innerWidth === 1160")
            print(await evaluate(2083, f"import('{module}').then(m => m.assertChallengeLayout(false))"))
            challenge_ready = "Boolean(window.__APP__?.challenge?.active && document.getElementById('chart')?.style.visibility !== 'hidden')"
            await click_and_wait('#dbChallengeDailyStart', challenge_ready)
            print(await evaluate(2084, f"import('{module}').then(m => m.assertDashboardDailyChallenge())"))
            await click_and_wait('#wsHome', home)
            await click_and_wait('#dbGoChallenge', challenge)
            await wait_dashboard_flow("document.getElementById('dbChallengeDailyStart')?.textContent === '继续今天这局'")
            await click_and_wait('#dbChallengeDailyStart', challenge_ready)
            print(await evaluate(2085, f"import('{module}').then(m => m.assertResumedDailyChallenge())"))
            for step in range(20):
                if await evaluate(6000 + step, f"import('{module}').then(m => m.advanceDailyToCutoff())"): break
            else: raise RuntimeError('Daily challenge did not automatically settle at cutoff')
            print('PASS: daily challenge automatically closes and settles at the final minute without revealing the cutoff candle')
            await click_and_wait('#wsHome', home)
            await click_and_wait('#dbGoChallenge', challenge)
            await wait_dashboard_flow("document.getElementById('dbChallengeDailyStart')?.textContent === '重试提交成绩'")
            previous_daily_fixture = dict(DAILY_FIXTURE)
            clock = await evaluate(2087, "import('/app/src/challenge.js').then(m => { const c = m.dailyChallengeClock(); return { ...c, nextDay: m.dayKeyNow(c.nextResetAt + 1000) }; })")
            DAILY_FIXTURE['question'] = {**previous_daily_fixture['question'], 'issueDay': clock['nextDay']}
            DAILY_FIXTURE.pop('attempt', None)
            DAILY_FIXTURE.pop('completed', None)
            await evaluate(2088, f"window.__savedDailyNow = Date.now; Date.now = () => {clock['nextResetAt'] + 1000}; window.dispatchEvent(new Event('focus'))")
            await wait_dashboard_flow("document.getElementById('dbChallengeDailyStart')?.textContent === '开始今天这局' && !document.getElementById('dbChallengeDailyStart').disabled")
            if not await evaluate(2089, f"import('/app/src/dailyChallenge.js').then(async m => Boolean((await m.getDailyRun('browser-test', {json.dumps(clock['issueDay'])}))?.result))"):
                raise RuntimeError('Previous daily result disappeared at rollover')
            print('PASS: Beijing midnight enables the next daily challenge while preserving the previous pending score')
            DAILY_FIXTURE.clear()
            DAILY_FIXTURE.update(previous_daily_fixture)
            await evaluate(2090, "Date.now = window.__savedDailyNow; delete window.__savedDailyNow; window.dispatchEvent(new Event('focus'))")
            await wait_dashboard_flow("document.getElementById('dbChallengeDailyStart')?.textContent === '重试提交成绩'")
            await click_and_wait('#dbChallengeDailyStart', "document.getElementById('dbChallengeHistoryList')?.textContent.includes('已上榜')")
            print('PASS: a settled daily challenge can retry a failed score submission without replaying')
            await click_and_wait('#dbChallengeCancel', home)
            await wait_dashboard_flow("document.getElementById('dbDailyBody')?.textContent.includes('今天这局')")
            await evaluate(2091, f"window.__savedDailyNow = Date.now; Date.now = () => {clock['nextResetAt'] + 1000}; window.dispatchEvent(new Event('focus'))")
            await wait_dashboard_flow("document.getElementById('dbDailyBody')?.textContent.includes('北京时间 00:00 换题')")
            print('PASS: the dashboard switches to the new Beijing date without reloading')
            await evaluate(2092, "Date.now = window.__savedDailyNow; delete window.__savedDailyNow; window.dispatchEvent(new Event('focus'))")
            await wait_dashboard_flow("document.getElementById('dbDailyBody')?.textContent.includes('今天这局')")
            await click_and_wait('#dbGoChallenge', challenge)
            await evaluate(208, f"import('{module}').then(m => m.prepareRandomChallenge())")
            await click_and_wait('#dbChallengeRandomStart', challenge_ready)
            print(await evaluate(210, f"import('{module}').then(m => m.assertDashboardChallenge())"))
            await click_and_wait('#wsHome', home)
            await click_and_wait('#dbGoChallenge', f"{challenge} && document.getElementById('dbChallengeHistoryList')?.textContent.includes('2026-02-03 · GC')")
            print('PASS: the challenge result is visible on the standalone page')
            await click_and_wait('#dbChallengeCancel', home)
            print(await evaluate(211, f"import('{module}').then(m => m.assertDashboardClear())"))
            for kind in ('session', 'random'):
                await evaluate(212, f"import('{module}').then(m => m.prepareDayBacktest({json.dumps(kind)}))")
                await click_and_wait('#newRunSubmit', 'Boolean(window.__UI_READY__ && window.__APP__?.session?.replayWindow && !document.getElementById("replayDayBar").hidden)')
                if screenshot and kind == 'random':
                    await evaluate(7000, "document.getElementById('btnTrade').click(); new Promise(r => setTimeout(r, 300))")
                    await ws.send(json.dumps({'id': 7001, 'method': 'Page.captureScreenshot', 'params': {'format': 'png'}}))
                    while True:
                        message = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        if message.get('id') == 7001: break
                    screenshot.write_bytes(base64.b64decode(message['result']['data']))
                    await evaluate(7002, "document.getElementById('closeTrade').click()")
                print(await evaluate(213, f"import('{module}').then(m => m.assertDayBacktest({json.dumps(kind)}))"))
                await click_and_wait('#wsHome', home)
            await evaluate(214, f"import('{module}').then(m => m.prepareContinuousBacktest())")
            await click_and_wait('#newRunSubmit', "Boolean(window.__UI_READY__ && document.getElementById('wsEndSession')?.getClientRects().length)")
            print(await evaluate(2141, f"import('{module}').then(m => m.assertLegacyChallengeCutoffRestoresSession())"))
            await evaluate(215, f"import('{module}').then(m => m.prepareContinuousArchive())")
            await click_and_wait('#wsEndSession', "document.getElementById('wsEndSession')?.textContent === '已归档'")
            print(await evaluate(216, f"import('{module}').then(m => m.assertContinuousArchived())"))
            await click_and_wait('#wsHome', home)
            await wait_dashboard_flow("!document.getElementById('dbQuickReview')?.disabled")
            await click_and_wait('#dbQuickReview', "document.getElementById('dbReportTitle')?.textContent === '连续回放归档测试'")
            print(await evaluate(217, f"import('{module}').then(m => m.assertReportManagement())"))
            await click_and_wait('#dbSessionDelete', "[...document.querySelectorAll('.cf-foot button')].some(e => e.textContent === '确认删除' && e.getClientRects().length)")
            await click_and_wait('.cf-foot button:last-child', f"{home} && location.hash === '#home'")
            print(await evaluate(218, f"import('{module}').then(m => m.assertSingleSessionDeleted())"))
            return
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
    parser.add_argument('--honors', action='store_true')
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
    parser.add_argument('--drawing-geometry', action='store_true')
    parser.add_argument('--home-navigation', action='store_true')
    parser.add_argument('--new-backtest', action='store_true')
    parser.add_argument('--drill', action='store_true', help='offline end-to-end drill (replay → bracket → report → journal → migration)')
    parser.add_argument('--performance', action='store_true', help='profile an early real ES replay with multiple native and Pine indicators')
    parser.add_argument('--baseline-root', type=pathlib.Path, help='serve an archived app checkout in performance mode')
    args = parser.parse_args()
    if args.baseline_root:
        args.baseline_root = args.baseline_root.resolve()
        if not args.performance or not (args.baseline_root / 'app/index.html').is_file():
            parser.error('--baseline-root needs --performance and an archived app directory')
    handler = functools.partial(BrowserTestHandler, directory=str(ROOT), baseline_root=args.baseline_root)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    cache = (ROOT / '.cache').resolve()
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='pf-browser-', dir=cache, ignore_cleanup_errors=True) as profile:
        if not pathlib.Path(profile).resolve().is_relative_to(cache):
            raise RuntimeError('Browser profile must remain inside the test cache')
        renderer_flags = ['--enable-precise-memory-info', '--js-flags=--expose-gc', '--window-size=1440,900'] if args.performance else ['--disable-gpu']
        chrome = subprocess.Popen([str(CHROME), '--headless=new', *renderer_flags, '--no-sandbox', '--no-first-run',
            '--remote-debugging-port=0', f'--user-data-dir={profile}',
            f'http://127.0.0.1:{server.server_port}/app/fixtures/'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            port_file = pathlib.Path(profile) / 'DevToolsActivePort'
            for _ in range(100):
                try:
                    lines = port_file.read_text().splitlines()
                    if lines:
                        port = lines[0]
                        break
                except (FileNotFoundError, PermissionError):
                    pass
                if chrome.poll() is not None: raise RuntimeError('Chrome exited before starting')
                time.sleep(0.1)
            else: raise RuntimeError('Chrome did not publish its debugging port')
            page = None
            for _ in range(100):
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/json', timeout=5) as response:
                    pages = json.load(response)
                page = next((x for x in pages if x['type'] == 'page' and x['url'].startswith('http://127.0.0.1:')), None)
                if page: break
                time.sleep(0.1)
            if page is None: raise RuntimeError('Chrome did not load the test origin')
            screenshot = cache / 'pf-browser-preview.png' if args.screenshot else None
            asyncio.run(run(page['webSocketDebuggerUrl'], args.app or args.gc or args.gap or args.drill or args.split or args.gap_fail or args.dashboard or args.audit_split or args.audit_heal or args.audit_symbol or args.audit_period or args.drawing_geometry or args.home_navigation or args.new_backtest or args.performance, screenshot,
                             args.passing, args.gc, args.precommit, args.gap, args.drill, args.split, args.gap_fail, args.dashboard, args.audit_split, args.audit_heal, args.audit_symbol, args.audit_period, args.drawing_geometry, args.home_navigation, args.new_backtest, honors=args.honors, performance=args.performance))
        finally:
            chrome.terminate()
            try: chrome.wait(timeout=5)
            except subprocess.TimeoutExpired: chrome.kill(); chrome.wait()
            server.shutdown()


if __name__ == '__main__':
    main()
