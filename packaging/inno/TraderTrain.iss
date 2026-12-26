; TraderTrain 安装包（Inno Setup 6）
; 用法：bash packaging/build_setup.sh（统一构建便携版与安装版）
;      或 ISCC.exe packaging\inno\TraderTrain.iss
; 约束：AppId 固定（覆盖升级才能识别）、默认按当前用户安装、
;       入口固定 TraderTrain.exe、只由安装记录清理文件（不递归删 {app}）

#define MyAppName "TraderTrain"
#define MyAppVersion "0.3.22"
#ifndef MyArch
  #define MyArch "x64"
#endif
#ifndef MyBuildStamp
  #define MyBuildStamp ""
#endif
#define MyAppExeName "TraderTrain.exe"
#define MyPortableExeName "TraderTrain-" + MyAppVersion + ".exe"
#define MyAppPublisher "sgzlin5"
#define MyWebView2Url "https://go.microsoft.com/fwlink/p/?LinkId=2124703"

[Setup]
AppId={{7C2B1E4A-9D3F-4E2A-9A1B-5D6F0C3B8E11}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=TraderTrain-{#MyAppVersion}-{#MyArch}-setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
UsePreviousAppDir=yes
UsePreviousGroup=yes
UsePreviousTasks=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile=..\..\app\assets\icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
CloseApplications=no
RestartApplications=no
VersionInfoVersion={#MyAppVersion}.0
VersionInfoProductName={#MyAppName}
VersionInfoDescription={#MyAppName} Setup
AppComments=Build {#MyBuildStamp}

[Languages]
Name: "zh"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务:"

[Files]
Source: "..\dist\{#MyPortableExeName}"; DestDir: "{app}"; DestName: "{#MyAppExeName}"; Flags: ignoreversion
Source: "..\dist\install-layout.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README-EXE.txt"; DestDir: "{app}"; Flags: ignoreversion isreadme
Source: "..\..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\NOTICE.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\Vela-NOTICE.txt"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "启动 {#MyAppName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebView2ClientKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function WebView2VersionAt(RootKey: Integer; const SubKey: String): String;
var
  Version: String;
begin
  Result := '';
  if RegQueryStringValue(RootKey, SubKey, 'pv', Version) then
    if (Version <> '') and (Version <> '0.0.0.0') then
      Result := Version;
end;

function IsWebView2RuntimeInstalled(): Boolean;
begin
  Result :=
    (WebView2VersionAt(HKLM, 'SOFTWARE\WOW6432Node\' + WebView2ClientKey) <> '') or
    (WebView2VersionAt(HKLM, 'SOFTWARE\' + WebView2ClientKey) <> '') or
    (WebView2VersionAt(HKCU, 'Software\' + WebView2ClientKey) <> '');
end;

function EnsureWebView2Runtime(): Boolean;
var
  ResultCode: Integer;
  Script: String;
begin
  if IsWebView2RuntimeInstalled() then
  begin
    Result := True;
    Exit;
  end;
  if MsgBox('未检测到 Microsoft Edge WebView2 Runtime。' + #13#10 +
            'TraderTrain 需要它来显示应用窗口。点击“确定”将从微软官方下载并安装 WebView2 Runtime；' +
            '也可以点击“取消”退出安装后手动安装。', mbConfirmation, MB_OKCANCEL) <> IDOK then
  begin
    MsgBox('缺少 WebView2 Runtime，安装已取消。' + #13#10 +
           '请安装后再重新运行：' + #13#10 + '{#MyWebView2Url}', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  Script := '$ErrorActionPreference = ''Stop''; ' +
            '$ProgressPreference = ''SilentlyContinue''; ' +
            '$dst = Join-Path $env:TEMP ''MicrosoftEdgeWebview2Setup.exe''; ' +
            'Invoke-WebRequest -UseBasicParsing -Uri ''' + '{#MyWebView2Url}' + ''' -OutFile $dst; ' +
            '$p = Start-Process -FilePath $dst -ArgumentList ''/silent'',''/install'' -Wait -PassThru; ' +
            'exit $p.ExitCode';
  if (not Exec('powershell.exe',
               '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + Script + '"',
               '', SW_HIDE, ewWaitUntilTerminated, ResultCode)) or (ResultCode <> 0) or
     (not IsWebView2RuntimeInstalled()) then
  begin
    MsgBox('WebView2 Runtime 自动安装失败（退出码 ' + IntToStr(ResultCode) + '）。' + #13#10 +
           '请手动下载并安装后再运行 TraderTrain：' + #13#10 + '{#MyWebView2Url}', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  Result := True;
end;

function IsClientRunning(): Boolean;
var
  OutputFile: String;
  Contents: AnsiString;
  ResultCode: Integer;
begin
  Result := False;
  OutputFile := ExpandConstant('{tmp}\tt-process-check.txt');
  DeleteFile(OutputFile);
  if not Exec('cmd.exe',
              '/C tasklist /FI "IMAGENAME eq TraderTrain.exe" /NH /FO CSV > "' + OutputFile + '"',
              '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Exit;
  if LoadStringFromFile(OutputFile, Contents) then
    Result := Pos('"TraderTrain.exe"', String(Contents)) > 0;
  DeleteFile(OutputFile);
end;

function CheckAndStopRunningClient(): String;
var
  Choice: Integer;
begin
  Result := '';
  while IsClientRunning() do
  begin
    Choice := MsgBox('检测到 TraderTrain 正在运行。' + #13#10 +
                     '升级前请先保存当前回放、模拟交易或 PF 考试进度，并正常退出客户端。' + #13#10 +
                     '退出后点击“确定”继续安装；点击“取消”退出安装程序。',
                     mbConfirmation, MB_OKCANCEL);
    if Choice <> IDOK then
    begin
      Result := '安装已取消：检测到 TraderTrain 仍在运行，请先正常退出客户端后重试。';
      Exit;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := CheckAndStopRunningClient();
  if Result <> '' then
    Exit;
  if not EnsureWebView2Runtime() then
    Result := '缺少 Microsoft Edge WebView2 Runtime，无法完成安装。';
end;
