@echo off
setlocal
cd /d "%~dp0\..\.."
node --experimental-strip-types tests\stress\stress.ts %*
