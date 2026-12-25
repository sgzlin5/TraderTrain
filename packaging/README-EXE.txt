TraderTrain v0.3.20 —— Windows 桌面版（便携版 / x64 安装版）
============================================================

一、两种发行包
   1) 便携版：TraderTrain-0.3.20.exe
      双击即用；默认发行包不内置历史行情（108 MB 不适合塞进 exe）。
   2) 安装版：TraderTrain-0.3.20-x64-setup.exe（仅 Windows x64）
      默认按当前用户安装到 %LOCALAPPDATA%\Programs\TraderTrain，
      程序目录入口固定为 TraderTrain.exe，并创建开始菜单快捷方式和可选桌面快捷方式。
      安装版沿用 %LOCALAPPDATA%\TraderTrain 作为用户数据目录，卸载时只清理安装记录内的文件，
      保留用户数据及自行放入安装目录的文件。

二、启动与行情
   启动时会扫描盘上已有 data\bin，扫到就出现在「数据 → 可导入」里，点「导入」直接用
   （读原目录，不复制、不额外占空间）。默认发行包不内置行情。
   查找顺序：%TT_DATA% → --data-dir 参数 → 持久化数据目录 → exe 同级 data\ →
   逐级上溯最多 4 层的 data\ → %LOCALAPPDATA%\TraderTrain\data\ →
   打包时内置的 data（仅 WITH_DATA=1）。
   都没找到时清单为空，行情用「数据 → 导入 CSV/ZIP」或「数据 → 在线下载」。

   安装目录（安装版）：
     %LOCALAPPDATA%\Programs\TraderTrain\TraderTrain.exe
     %LOCALAPPDATA%\Programs\TraderTrain\install-layout.json（安装版/架构/构建标记）
     LICENSE、NOTICE.md、Vela-NOTICE.txt、README-EXE.txt
   用户数据目录（安装版与便携版共用）：
     %LOCALAPPDATA%\TraderTrain\app\       程序静态文件（启动时按 BUILD 版本重铺）
     %LOCALAPPDATA%\TraderTrain\data\      行情清单
     %LOCALAPPDATA%\TraderTrain\webview\   浏览器数据（IndexedDB 里的行情/存档就在这）
     %LOCALAPPDATA%\TraderTrain\updates\   更新包、备份、安装日志与最近更新状态
     %LOCALAPPDATA%\TraderTrain\server.log 运行日志（排查问题先看它）

三、从便携版迁移到安装版 / 保留原路径
   · 安装版与便携版共用 %LOCALAPPDATA%\TraderTrain 和固定地址 http://127.0.0.1:8733，
     原回放、绘图、每日挑战、PF 考试成绩、因子实验记录和已导入的 IndexedDB 行情可直接访问。
   · 原便携版 EXE 同目录的 data 文件夹不会被安装版自动识别：打开「数据 → 数据目录」，
     填入该 data 文件夹路径并保存；或用 TT_DATA=<路径> 启动一次，或 TraderTrain.exe --data-dir <路径>。
     路径会持久化到 %LOCALAPPDATA%\TraderTrain\data-sources.json，之后启动继续读取。
   · Chrome 兼容模式（TraderTrain.exe --chrome）：沿用 %LOCALAPPDATA%\TraderTrain\chrome-profile。
     其他端口（如旧版 8731）的数据通过「数据 → 换机迁移」导出行情/配置再导入。

四、安装、覆盖升级与卸载
   · 首次安装检测 Microsoft Edge WebView2 Runtime；缺少时提示并调用微软官方安装地址，
     可在安装程序中自动下载安装，失败时会给出明确错误和官方链接。
   · 覆盖升级（再次运行新版 Setup）前检测正在运行的 TraderTrain.exe：
     提示先保存当前回放/模拟交易/PF 考试进度并正常退出，再继续安装。
   · 覆盖升级复用原安装目录、开始菜单入口与桌面快捷方式选项，Windows 中只有一条安装记录。
   · 卸载由 Inno Setup 安装记录清理程序文件和快捷方式；不会递归删除整个安装目录，
     也不会弹窗清理 %LOCALAPPDATA%\TraderTrain 的数据。

五、在线更新
   · 便携版继续使用应用内更新：下载便携 EXE，退出后替换并重启，旧版备份在 updates\。
   · 安装版默认：检查更新时按已安装客户端的二进制架构（如 ARM64 设备上模拟运行的 x64 客户端仍匹配 x64）
     获取已签名的 Setup 清单 kind=setup、arch=x64，提示下载 Setup 安装包并手动运行覆盖升级。
     只有在安装版/便携版端到端验收都通过后，才通过 TT_SETUP_IN_APP_UPDATE=1（或后续发布代码默认值）
     显式启用安装版应用内更新：用户确认后暂停回放、等待待写记录保存，下载并校验 Size/SHA-256，
     退出客户端后静默运行同一安装目录的 Setup（记录退出码与安装日志），新版本启动后核对预期构建号。
   · 更新失败（下载中断/校验失败/安装取消/文件占用/启动失败）：界面与 %LOCALAPPDATA%\TraderTrain\updates\
     状态文件会说明失败阶段；旧版仍可继续运行或重试。启动失败时自动回退前会检查数据结构兼容性
     （data-schema.json），若新版本已升级数据结构则停止自动回退并提示。
   · 个人页「在线升级」提供重试更新 / 恢复上一版本入口；安装日志文件名为 setup-install-*.log。

六、两种数据空间（重要）
   1) 默认（本 exe 窗口）：数据在 %LOCALAPPDATA%\TraderTrain\webview，跟 Chrome 版互不相通。
   2) 兼容模式：TraderTrain.exe --chrome
      用 Chrome --app 打开，数据目录是 %LOCALAPPDATA%\TraderTrain\chrome-profile。
      想把 v0.1 之前 Chrome 版（.chrome-profile）里的行情接着用，可以把这个目录
      拷到 %LOCALAPPDATA%\TraderTrain\chrome-profile 再以 --chrome 启动；
      或者在 exe 里重新导入一次 CSV（更快、更干净）。
   3) 端口就是 origin，不能随意换；旧端口数据可用「数据 → 换机迁移」导出/导入。

七、常见问题
   · 双击没反应：看 %LOCALAPPDATA%\TraderTrain\server.log 最后几行。
   · 提示端口 8733 被占用：先关掉已开着的 TraderTrain 窗口（或用 start.bat 起的服务）。
   · 窗口起来是最小化的：1-2 秒会自动恢复（程序内置 9 秒看门狗）。
   · 杀软报毒：PyInstaller 单文件包常被误报，加白即可。
   · 更新失败看哪里：个人信息 → 在线升级；或查看 %LOCALAPPDATA%\TraderTrain\updates\ 下
     state.json、status.json、update-result.json 和 setup-install-*.log。

八、重新打包
   bash packaging/build.sh                  （需 Python 3.12 + Inno Setup 6；默认同时生成便携版与安装版）
   bash packaging/build_setup.sh            （同上，显式 Setup 入口）
   产物：
     packaging/dist/TraderTrain-0.3.20.exe
     packaging/dist/TraderTrain-0.3.20-x64-setup.exe
     packaging/dist/release-0.3.20-x64.json（构建号、大小、SHA-256、架构）
   仅要用便携版（不装 Inno）：WITH_SETUP=0 bash packaging/build.sh
   要连历史行情一起打包（+108 MB）：WITH_DATA=1 bash packaging/build.sh
   指定 Inno Setup 编译器：ISCC=/path/to/ISCC.exe bash packaging/build.sh
   Authenticode 代码签名：配置 TT_SIGN_PFX / TT_SIGN_PASS 或 TT_SIGN_THUMBPRINT，
   并可用 TT_REQUIRE_SIGNING=1 强制使用 SignTool 签名与验证。
   自签名证书（仅限可控环境）：
     py -3.12 tools/make_self_signed_cert.py
     按输出设置 TT_SIGN_THUMBPRINT；离线/未导入根证书的构建机可加 TT_SIGN_TIMESTAMP=none
     和 TT_SIGN_ALLOW_UNTRUSTED_ROOT=1 再做 TT_REQUIRE_SIGNING=1 构建。
     目标机器需手动把导出的 TraderTrain-CodeSigning.cer 导入
     “受信任的根证书颁发机构”，之后 SignTool verify /pa 才会以受信任根通过。
   端到端安装/迁移/更新验收（隔离临时用户目录，不上传）：
     py -3.12 tools/acceptance_windows_installer.py
   注意：清单由 exe 启动时按扫到的 data\bin 自动生成（写到 %LOCALAPPDATA%\TraderTrain\data\manifest.json），
   不用手工维护；改了 app/ 里的代码必须重新打包，exe 内嵌的是打包那一刻的副本。

九、许可证与署名
   发行目录的 LICENSE、NOTICE.md、Vela-NOTICE.txt 须与 exe 一同保留；
   单文件 exe 内也附有这三份资料，首次启动后可在 %LOCALAPPDATA%\TraderTrain\licenses\ 查阅。
   图表页面须保留 Vela 可见署名；LuxAlgo Pine 源码的独立授权见 NOTICE.md。
