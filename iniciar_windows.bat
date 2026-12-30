@echo off
title OMAR - Buscador SKUs y EAN v4.6.3
cd /d "%~dp0"
taskkill /F /IM node.exe >nul 2>&1
if not exist node_modules call npm install
start "" http://localhost:3000
node server.js
pause
