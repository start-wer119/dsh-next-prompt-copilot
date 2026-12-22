@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NPC_DIR=%~dp0"
echo 下一步副驾 v0.5.1   安装或更新
echo 首次安装默认启用自动草稿，可能消耗模型额度。草稿不会自动发送。
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "$ErrorActionPreference='Stop';$exe=$env:DSH_DESKTOP_EXE;if(!$exe){$loc=Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'DeepSeek Harness' | Select-Object -First 1 -ExpandProperty InstallLocation;if($loc){$exe=Join-Path $loc 'DeepSeek Harness.exe'}};if(!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)){$exe=(Read-Host '请把 DeepSeek Harness.exe 拖到此处并按回车').Trim([char]34)};if([IO.Path]::GetFileName($exe) -ne 'DeepSeek Harness.exe' -or !(Test-Path -LiteralPath $exe -PathType Leaf)){throw '找不到桌面版程序'};if((Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) -and !($env:DSH_HOME -and (Test-Path -LiteralPath (Join-Path $env:DSH_HOME '.npc-isolated-test')))){throw '请先保存工作，从托盘完全退出 DSH 后重试。'};$env:ELECTRON_RUN_AS_NODE='1';& $exe (Join-Path $env:NPC_DIR 'setup.cjs') install | Out-Host;exit $LASTEXITCODE"
set "RC=%errorlevel%"
if not defined NPC_NONINTERACTIVE pause
exit /b %RC%
