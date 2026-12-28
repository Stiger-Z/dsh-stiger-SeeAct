; KbService.iss -- ticket 12: offline per-machine installer for the Windows service host.
;
; What it does:
;   * installs KbServiceHost.exe + runtime\node.exe + app\ (kb-mcp.mjs + src\)
;   * creates %ProgramData%\SeeAct\KnowledgeService\service.json (ensure-config)
;   * registers the Windows service as Manual start (register), WITHOUT starting it
;   * does NOT initialize the data directory, create admins/passwords/sessions, or touch an existing data dir
;   * the [Run] section is intentionally absent: the service is never started by setup.
;
; Uninstall stops and deletes the service, but keeps %ProgramData%\SeeAct\KnowledgeService
; (service.json, data\, logs\) untouched.
;
; Build:
;   build-host.mjs passes /DSourceDir /DOutputDir /DAppVersion on the ISCC command line.
;   The script is deliberately ASCII-only so its encoding does not depend on the code page.

#ifndef SourceDir
  #define SourceDir "..\..\dist\kb-service-installer\stage"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist\kb-service-installer"
#endif
#ifndef AppVersion
  #define AppVersion "1.0.1"
#endif

[Setup]
AppId={{6921FDF4-877A-4905-8F52-AA5CECC86DDD}
AppName=SeeAct Knowledge Service
AppVersion={#AppVersion}
AppVerName=SeeAct Knowledge Service {#AppVersion}
AppPublisher=SeeAct
AppCopyright=SeeAct
DefaultDirName={autopf}\SeeAct\KnowledgeService
DefaultGroupName=SeeAct Knowledge Service
DisableProgramGroupPage=yes
DisableReadyPage=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
OutputDir={#OutputDir}
OutputBaseFilename=SeeAct-KnowledgeService-Setup-{#AppVersion}
SourceDir={#SourceDir}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=SeeAct Knowledge Service
UninstallDisplayIcon={app}\KbServiceHost.exe
CloseApplications=no
RestartApplications=no
AllowNoIcons=yes
MinVersion=10.0

[Files]
Source: "KbServiceHost.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "runtime\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "app\bin\kb-mcp.mjs"; DestDir: "{app}\app\bin"; Flags: ignoreversion
Source: "app\src\*"; DestDir: "{app}\app\src"; Flags: ignoreversion recursesubdirs createallsubdirs

[Code]
function RunHost(const Params: String): Integer;
var
  ExePath: String;
  ResultCode: Integer;
begin
  ExePath := ExpandConstant('{app}\KbServiceHost.exe');
  if not Exec(ExePath, Params, ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    Result := -1;
  end
  else
  begin
    Result := ResultCode;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    { Write the machine configuration only if it does not exist. This does NOT create the data directory. }
    Code := RunHost('ensure-config --json');
    if Code <> 0 then
    begin
      MsgBox('The service configuration could not be written.' + #13#10 +
             'Run "KbServiceHost.exe ensure-config --json" from an elevated command prompt for details.' + #13#10 +
             'Exit code: ' + IntToStr(Code), mbError, MB_OK);
      RaiseException('KbService ensure-config failed');
    end;

    { Register (Start=Manual). Never starts the service and never initializes the data directory. }
    Code := RunHost('register --json');
    if Code <> 0 then
    begin
      MsgBox('The SeeAct Knowledge Service could not be registered.' + #13#10 +
             'Run "KbServiceHost.exe register --json" from an elevated command prompt for details.' + #13#10 +
             'Exit code: ' + IntToStr(Code), mbError, MB_OK);
      RaiseException('KbService register failed');
    end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    { Stop and delete the service, but keep %ProgramData%\SeeAct\KnowledgeService (config, data, logs). }
    Code := RunHost('unregister --json');
    if Code <> 0 then
    begin
      MsgBox('The SeeAct Knowledge Service could not be unregistered.' + #13#10 +
             'Run "KbServiceHost.exe unregister --json" from an elevated command prompt, then run setup again.' + #13#10 +
             'Exit code: ' + IntToStr(Code), mbError, MB_OK);
      Abort;
    end;
  end;
end;
