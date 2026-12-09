@echo off
chcp 65001 >nul
title Push ChatTool len GitHub
cd /d "%~dp0"

set "GIT_EXE=git"
where git >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\Git\cmd\git.exe" (
    set "GIT_EXE=C:\Program Files\Git\cmd\git.exe"
  ) else (
    echo [LOI] Khong tim thay Git tren may. Hay cai Git for Windows truoc!
    pause
    exit /b 1
  )
)

set "REPO_URL=https://github.com/doducdungvn/chattool.git"

echo =========================================================
echo   DAY CODE LEN GITHUB: %REPO_URL%
echo =========================================================
echo.

if not exist ".git" (
  "%GIT_EXE%" init
  "%GIT_EXE%" config user.name "doducdungvn"
  "%GIT_EXE%" config user.email "doducdungvn@users.noreply.github.com"
)

"%GIT_EXE%" remote get-url origin >nul 2>nul
if errorlevel 1 (
  "%GIT_EXE%" remote add origin "%REPO_URL%"
) else (
  "%GIT_EXE%" remote set-url origin "%REPO_URL%"
)

"%GIT_EXE%" branch -M main

set "COMMIT_MSG="
set /p COMMIT_MSG="Nhap ghi chu cap nhat (hoac nhan Enter de tu dong): "
if "%COMMIT_MSG%"=="" (
  set "COMMIT_MSG=Update chattool %date% %time:~0,5%"
)

echo.
echo [1/3] Dang kiem tra thay doi...
"%GIT_EXE%" add .

"%GIT_EXE%" diff --cached --quiet
if errorlevel 1 (
  echo [2/3] Dang commit: %COMMIT_MSG%
  "%GIT_EXE%" commit -m "%COMMIT_MSG%"
) else (
  echo [2/3] Khong co file thay doi moi, tiep tuc push cac commit dang cho...
)

echo [3/3] Dang day code len GitHub (nhanh main)...
"%GIT_EXE%" push -u origin main

if errorlevel 1 (
  echo.
  echo [LOI] Push that bai! Neu lan dau, hay dang nhap GitHub tren cua so trinh duyet vua mo.
  echo Neu repo tren GitHub da co san file README/license, chay lenh:
  echo   "%GIT_EXE%" pull origin main --rebase
  echo roi chay lai file nay.
) else (
  echo.
  echo =========================================================
  echo   THANH CONG! Da day code len %REPO_URL%
  echo   Neu da ket noi Render, web se tu dong cap nhat sau ~1 phut.
  echo =========================================================
)

echo.
pause
