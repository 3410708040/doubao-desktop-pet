@echo off
chcp 65001 >nul
setlocal

rem ============================================================
rem  One-time environment setup (rebuild / migrate to another PC)
rem  1) create python 3.10 venv with uv
rem  2) install python deps
rem  3) install electron
rem ============================================================

set "ROOT=%~dp0.."
set "REPO=%ROOT%\Open-LLM-VTuber"
set "SHELL_DIR=%ROOT%\pet-shell"

set "UV_CACHE_DIR=%ROOT%\.cache\uv"
set "UV_PYTHON_INSTALL_DIR=%ROOT%\.pythons"
set "UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple"
set "HF_HOME=%ROOT%\.cache\hf"
set "MODELSCOPE_CACHE=%ROOT%\.cache\ms"

echo [1/3] installing python 3.10 ...
uv python install 3.10 || goto :err

echo [2/3] syncing python deps ...
uv --directory "%REPO%" sync --python 3.10 || goto :err

echo [3/3] installing electron ...
pushd "%SHELL_DIR%"
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "npm_config_registry=https://registry.npmmirror.com"
call npm install --no-audit --no-fund || goto :err
popd

echo.
echo Done. Now run: 启动豆包桌宠.bat
pause
exit /b 0

:err
echo.
echo [ERROR] setup failed, see messages above.
pause
exit /b 1
