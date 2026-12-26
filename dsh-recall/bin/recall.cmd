@echo off
setlocal
if not defined DSH_NODE_EXECUTABLE goto use_node
set "ELECTRON_RUN_AS_NODE=1"
"%DSH_NODE_EXECUTABLE%" "%~dp0recall.mjs" %*
exit /b %ERRORLEVEL%
:use_node
node "%~dp0recall.mjs" %*
exit /b %ERRORLEVEL%
