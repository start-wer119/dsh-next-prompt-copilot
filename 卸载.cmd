@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NPC_DIR=%~dp0"
echo 下一步副驾 v0.5.1   卸载
if not defined NPC_NONINTERACTIVE (
  choice /M "确认卸载下一步副驾并保留个人模板"
  if errorlevel 2 exit /b 0
  if not errorlevel 1 exit /b 1
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "$ErrorActionPreference='Stop';$exe=$env:DSH_DESKTOP_EXE;if(!$exe){$loc=Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'DeepSeek Harness' | Select-Object -First 1 -ExpandProperty InstallLocation;if($loc){$exe=Join-Path $loc 'DeepSeek Harness.exe'}};if(!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)){$exe=(Read-Host '请把 DeepSeek Harness.exe 拖到此处并按回车').Trim([char]34)};if([IO.Path]::GetFileName($exe) -ne 'DeepSeek Harness.exe' -or !(Test-Path -LiteralPath $exe -PathType Leaf)){throw '找不到桌面版程序'};if((Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) -and !($env:DSH_HOME -and (Test-Path -LiteralPath (Join-Path $env:DSH_HOME '.npc-isolated-test')))){throw '请先保存工作，从托盘完全退出 DSH 后重试。'};$env:ELECTRON_RUN_AS_NODE='1';& $exe (Join-Path $env:NPC_DIR 'setup.cjs') remove | Out-Host;exit $LASTEXITCODE"
set "RC=%errorlevel%"
if not defined NPC_NONINTERACTIVE pause
exit /b %RC%
