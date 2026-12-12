@echo off
setlocal EnableExtensions
cd /d "%~dp0"

if not "%~1"=="" goto :dispatch_arg

:menu
cls
echo ========================================================================
echo   ROYAL AUCTION - MENU CHAY NHANH - IT4062 LTM
echo ========================================================================
echo   [1] Cai dat lan dau - Chi chay 1 lan khi moi lay du an
echo   [2] Mo Web Dau Gia - Bat Backend, C Gateway va Frontend :5173
echo   [3] Mo Console LTM cho Co xem - C CLI :5003 va UDP Monitor :5002
echo   [4] Chay Test tu dong toan bo he thong
echo   [5] Reset du lieu mau - Dua DB ve trang thai ban dau
echo   [0] Thoat
echo ========================================================================
echo   Xem huong dan chi tiet trong file: HUONG_DAN_SU_DUNG.md
echo ========================================================================
set "CHOICE="
set /p CHOICE="Nhap so [0-5] roi nhan Enter: "

if "%CHOICE%"=="1" goto :do_setup
if "%CHOICE%"=="2" goto :do_demo
if "%CHOICE%"=="3" goto :do_ltm_console
if "%CHOICE%"=="4" goto :do_test
if "%CHOICE%"=="5" goto :do_seed
if "%CHOICE%"=="0" exit /b 0
goto :menu

:dispatch_arg
set "CMD=%~1"
if /I "%CMD%"=="setup" goto :do_setup
if /I "%CMD%"=="demo" goto :do_demo
if /I "%CMD%"=="dev" goto :do_demo
if /I "%CMD%"=="ltm" goto :do_ltm_console
if /I "%CMD%"=="c-cli" goto :do_c_cli
if /I "%CMD%"=="cli" goto :do_node_cli
if /I "%CMD%"=="udp" goto :do_udp_mon
if /I "%CMD%"=="test" goto :do_test
if /I "%CMD%"=="seed" goto :do_seed
if /I "%CMD%"=="build" goto :do_build_all
if /I "%CMD%"=="build-c" goto :do_build_c
echo Cach dung: run.bat [setup / demo / ltm / test / seed / build]
exit /b 1

:do_setup
echo [1/5] Cai dat thu vien Backend...
call npm --prefix backend install
if errorlevel 1 goto :err
echo [2/5] Cai dat thu vien Frontend...
call npm --prefix frontend install
if errorlevel 1 goto :err
if not exist "backend\.env" if exist "backend\.env.example" copy /Y "backend\.env.example" "backend\.env" >nul
echo [3/5] Khoi tao Database SQLite...
call npm --prefix backend run prisma:generate
if errorlevel 1 goto :err
call npm --prefix backend run prisma:push
if errorlevel 1 goto :err
echo [4/5] Nap du lieu mau...
call npm --prefix backend run seed
if errorlevel 1 goto :err
echo [5/5] Bien dich ma nguon C...
call npm run net:build
if errorlevel 1 goto :err
echo.
echo [OK] Cai dat hoan tat!
if "%~1"=="" pause
if "%~1"=="" goto :menu
exit /b 0

:do_build_c
call npm run net:build
if errorlevel 1 goto :err
exit /b 0

:do_build_all
call npm run net:build
if errorlevel 1 goto :err
call npm run build
if errorlevel 1 goto :err
echo [OK] Build thanh cong!
exit /b 0

:do_seed
call npm --prefix backend run seed
if errorlevel 1 goto :err
echo [OK] Da reset du lieu mau!
if "%~1"=="" pause
if "%~1"=="" goto :menu
exit /b 0

:ensure_services
if exist "network-core\bin\auction_tcp_gateway.exe" goto :check_backend
echo Chua co file C bien dich, dang bien dich tu dong...
call npm run net:build
if errorlevel 1 exit /b 1

:check_backend
powershell -NoProfile -Command "try { $null = Invoke-WebRequest -Uri 'http://localhost:5000/api/health' -TimeoutSec 1 -ErrorAction Stop; exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :backend_ready
echo Dang bat Backend Server port 5000, 5001, 5002...
pushd "%~dp0backend"
start "RoyalAuction Backend 5000-5001-5002" cmd /k npm run dev
popd
powershell -NoProfile -Command "for($i=0;$i -lt 30;$i++){ Start-Sleep -Milliseconds 400; try{ $r=Invoke-WebRequest -Uri 'http://localhost:5000/api/health' -TimeoutSec 1 -ErrorAction Stop; if($r.StatusCode -eq 200){ exit 0 } }catch{} }; exit 1"
if errorlevel 1 echo [CANH BAO] Backend khoi dong cham, hay doi them vai giay trong cua so Backend.
goto :check_gateway

:backend_ready
echo Backend 5000/5001/5002 da chay san.

:check_gateway
powershell -NoProfile -Command "$c = New-Object System.Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', 5003); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :gateway_ready
echo Dang bat C Poll/Thread Gateway port 5003...
pushd "%~dp0network-core\bin"
start "RoyalAuction C Gateway 5003" cmd /k auction_tcp_gateway.exe 5003 127.0.0.1 5001
popd
timeout /t 1 /nobreak >nul
exit /b 0

:gateway_ready
echo C Gateway 5003 da chay san.
exit /b 0

:do_demo
call :ensure_services
if errorlevel 1 goto :err
powershell -NoProfile -Command "$c = New-Object System.Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', 5173); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :frontend_ready
echo Dang bat Frontend Web port 5173...
pushd "%~dp0frontend"
start "RoyalAuction Web Frontend 5173" cmd /k npm run dev
popd
timeout /t 2 /nobreak >nul
goto :open_browser

:frontend_ready
echo Frontend 5173 da chay san.

:open_browser
start "" "http://localhost:5173"
echo.
echo [OK] Da mo trinh duyet tai http://localhost:5173
if "%~1"=="" pause
if "%~1"=="" goto :menu
exit /b 0

:do_ltm_console
call :ensure_services
if errorlevel 1 goto :err
pushd "%~dp0network-core\bin"
start "RoyalAuction C UDP ARQ Monitor 5002" cmd /k udp_arq_monitor.exe 127.0.0.1 5002
timeout /t 1 /nobreak >nul
start "RoyalAuction C Console Client 5003" cmd /k auction_cli_client.exe 127.0.0.1 5003
popd
echo.
echo [OK] Da mo C Console Client port 5003 va UDP Monitor port 5002!
echo      Trong cua so C Console, hay thu go:
echo        PING
echo        RESOLVE google.com
echo        LOGIN bidder3@royalauction.vn Member@123456
echo        ROOMS
echo        JOIN SERKO-LUX-01
echo        BID 186000000
if "%~1"=="" pause
if "%~1"=="" goto :menu
exit /b 0

:do_c_cli
call :ensure_services
if errorlevel 1 goto :err
pushd "%~dp0network-core\bin"
start "RoyalAuction C Console Client 5003" cmd /k auction_cli_client.exe 127.0.0.1 5003
popd
exit /b 0

:do_node_cli
call :ensure_services
if errorlevel 1 goto :err
start "RoyalAuction Node Admin CLI 5001" cmd /k npm run cli:admin
exit /b 0

:do_udp_mon
call :ensure_services
if errorlevel 1 goto :err
pushd "%~dp0network-core\bin"
start "RoyalAuction C UDP ARQ Monitor 5002" cmd /k udp_arq_monitor.exe 127.0.0.1 5002
popd
exit /b 0

:do_test
if not exist "network-core\bin\auction_tcp_gateway.exe" call npm run net:build
if errorlevel 1 goto :err
echo Dang chay kiem thu toan bo LTM...
powershell -NoProfile -Command "$started=$false; try { $null=Invoke-WebRequest -Uri 'http://localhost:5000/api/health' -TimeoutSec 2 -ErrorAction Stop } catch { $p=Start-Process -FilePath 'node' -ArgumentList 'src/server.js' -WorkingDirectory '%~dp0backend' -PassThru -WindowStyle Hidden; $started=$true; for($i=0;$i -lt 25;$i++){ Start-Sleep -Milliseconds 400; try{ $r=Invoke-WebRequest -Uri 'http://localhost:5000/api/health' -TimeoutSec 2 -ErrorAction Stop; if($r.StatusCode -eq 200){ break } }catch{} } }; try { npm run test:ltm; exit $LASTEXITCODE } finally { if($started -and $p){ Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }"
if errorlevel 1 goto :err
if "%~1"=="" pause
if "%~1"=="" goto :menu
exit /b 0

:err
echo.
echo [LOI] Tac vu that bai voi ma loi %ERRORLEVEL%.
if "%~1"=="" pause
if "%~1"=="" goto :menu
exit /b 1