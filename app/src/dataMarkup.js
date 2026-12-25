// 控制台与图表共用本地数据管理表单。
export const dataSections = `
  <section>
    <h3 data-i18n="data.imported">已导入</h3>
    <ul id="profileList" class="list"><li class="muted" data-i18n="data.empty">（空）先导入数据</li></ul>
  </section>

  <section>
    <h3><span data-i18n="data.available">可导入</span> <small data-i18n="data.builtin">随程序提供</small></h3>
    <ul id="availList" class="list"><li class="muted" data-i18n="data.loading">读取中…</li></ul>
    <div id="progWrap" hidden>
      <progress id="prog" value="0" max="100"></progress>
      <div class="prog-line"><span id="progText"></span><button id="cancel" class="btn ghost db-btn db-btn-ghost db-btn-sm" data-i18n="common.cancel">取消</button></div>
    </div>
    <p id="importMsg" class="msg" role="status"></p>
  </section>

  <section>
    <h3><span data-i18n="data.dataDirTitle">数据目录</span> <small data-i18n="data.dataDirSub">保留原便携版 / 自定义行情路径</small></h3>
    <div class="csv-row">
      <label><span data-i18n="data.dataDirLabel">目录</span> <input id="dataDirInput" placeholder="例如 D:\\TraderTrain\\data" data-i18n-placeholder="data.dataDirPlaceholder" size="36" autocomplete="off"></label>
      <button id="dataDirAdd" class="btn db-btn db-btn-primary" type="button" data-i18n="data.dataDirSave">保存目录</button>
    </div>
    <ul id="dataDirList" class="list"></ul>
    <p id="dataDirMsg" class="msg" role="status"></p>
    <p class="hint" data-i18n="data.dataDirHint">填写原便携版 EXE 同目录的 data 文件夹，或自定义的 data/bin 上级目录；保存后会持久化到本机配置并刷新可导入清单（等价于 TT_DATA / --data-dir）。</p>
  </section>

  <section>
    <h3><span data-i18n="data.csvTitle">从 ZIP / CSV 导入</span> <small data-i18n="data.csvLocal">本地文件</small></h3>
    <div id="csvDrop" class="drop-zone">
      <span class="dz-main" data-i18n="data.csvDrop">把 .zip（内含多个 csv）或 .csv 拖到这里</span>
      <button id="csvPick" class="btn ghost db-btn db-btn-outline" data-i18n="data.csvPick">选择文件</button>
      <input id="csvFile" type="file" accept=".zip,.csv,.txt,.tsv" multiple hidden>
    </div>
    <div class="csv-row">
      <label><span data-i18n="data.csvSymbol">品种</span> <input id="csvSymbol" placeholder="自动识别" data-i18n-placeholder="data.csvSymbolPlaceholder" size="10" autocomplete="off"></label>
      <button id="csvGo" class="btn db-btn db-btn-primary" data-i18n="data.import">导入</button>
    </div>
    <div id="csvProgWrap" hidden>
      <progress id="csvProg" value="0" max="100"></progress>
      <div class="prog-line"><span id="csvText"></span><button id="csvCancel" class="btn ghost db-btn db-btn-ghost db-btn-sm" data-i18n="common.cancel">取消</button></div>
    </div>
    <p id="csvMsg" class="msg" role="status"></p>
    <p class="hint" data-i18n="data.csvHint">只认 1 分钟基础数据；表头需含 open/high/low/close（时间列名 datetime/time/date 均可）；
      同时间戳去重、按年切片、直接写 IndexedDB。</p>
  </section>

  <section>
    <h3><span data-i18n="data.tickTitle">Tick 行情</span> <small data-i18n="data.tickSub">策略精细撮合</small></h3>
    <div class="csv-row">
      <label><span data-i18n="data.csvSymbol">品种</span> <select id="tickSymbol"><option>ES</option><option>NQ</option><option>GC</option></select></label>
      <input id="tickFile" type="file" accept=".csv,.tsv,.txt" hidden>
      <button id="tickPick" class="btn ghost db-btn db-btn-outline" type="button" data-i18n="data.tickPick">选择文件</button>
      <span id="tickFileName" class="tick-file-name muted" data-i18n="data.tickNoFile">未选择文件</span>
      <button id="tickImport" class="btn db-btn db-btn-primary" data-i18n="data.tickImport">导入 Tick</button>
    </div>
    <ul id="tickList" class="list"></ul>
    <p id="tickMsg" class="msg" role="status"></p>
    <p class="hint" data-i18n="data.tickHint">CSV 表头 timestamp,price，时间采用 UTC 或 Unix 毫秒，按时间升序。每个文件最多 256 MB。真实逐笔行情必须与对应 1m 数据一致才能用于撮合。换机时重新导入原始 Tick CSV。</p>
  </section>

  <section>
    <h3><span data-i18n="data.xferTitle">换机迁移</span> <small data-i18n="data.xferSub">配置 / 行情</small></h3>
    <div class="dl-row">
      <button id="xferCfgExport" class="btn ghost db-btn db-btn-outline" title="主题/版面/TAB/指标偏好/绘图/场次/档案 打包成一个 json" data-i18n="data.exportConfig" data-i18n-title="data.xferConfigTitle">导出配置</button>
      <button id="xferCfgImport" class="btn ghost db-btn db-btn-outline" title="从另一台机器导出的 json 还原配置" data-i18n="data.importConfig" data-i18n-title="data.xferImportConfigTitle">导入配置</button>
      <input id="xferCfgFile" type="file" accept=".json,application/json" hidden>
    </div>
    <div class="dl-row">
      <button id="xferDataExport" class="btn ghost db-btn db-btn-outline" title="把已导入的 K 线打包成 .ttdata（28 B/根，不压缩）" data-i18n="data.exportData" data-i18n-title="data.xferDataTitle">导出行情</button>
      <button id="xferDataImport" class="btn ghost db-btn db-btn-outline" title="读取 .ttdata，把行情与清单一起装回本机" data-i18n="data.importData" data-i18n-title="data.xferImportDataTitle">导行情包</button>
      <input id="xferDataFile" type="file" accept=".ttdata,.bin,application/octet-stream" hidden>
    </div>
    <div id="xferProgWrap" hidden>
      <progress id="xferProg" value="0" max="100"></progress>
      <div class="prog-line"><span id="xferText"></span></div>
    </div>
    <p id="xferMsg" class="msg" role="status"></p>
    <p class="hint" data-i18n="data.xferHint">配置不含行情；行情包自带清单，导入后即可回放。换机顺序：先导配置 → 再导行情包 → 页面自动重载。</p>
  </section>

  <section>
    <h3 data-i18n="data.usageTitle">存储占用</h3>
    <p id="usage" class="meta-line">-</p>
    <p class="hint" data-i18n="data.usageHint">单次导入上限 1 GB；总容量取浏览器配额，超过 80% 会提示清理。</p>
  </section>
`;
