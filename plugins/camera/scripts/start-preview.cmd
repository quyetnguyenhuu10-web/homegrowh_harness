@echo off
setlocal
set "SCRIPT=%~dp0"
set "PYTHON=C:\Users\HP\AppData\Local\Programs\Python\Python311\python.exe"
if not exist "%PYTHON%" set "PYTHON=python"
if not exist "%SCRIPT%.preview-deps\serial\__init__.py" (
  echo Dang cai pyserial cho Camera Live View...
  "%PYTHON%" -m pip install --disable-pip-version-check --target "%SCRIPT%.preview-deps" -r "%SCRIPT%requirements-preview.txt" || exit /b 1
)
echo Mo man hinh gia lap USB Live View. Dong Serial Monitor truoc khi chay.
"%PYTHON%" "%SCRIPT%preview-usb.py" --port COM6
if errorlevel 1 pause
