@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo [ERRO] Node.js nao encontrado no PATH.
    echo Instale em https://nodejs.org/ e tente de novo.
    pause
    exit /b 1
)

if "%AB_AV1_PATH%"=="" (
    where ab-av1.exe >nul 2>&1
    if errorlevel 1 (
        echo [AVISO] ab-av1.exe nao encontrado no PATH.
        echo         A interface abre, mas nao conseguira codificar.
        echo         Instale com: cargo install ab-av1
        echo         ou defina AB_AV1_PATH apontando para o executavel.
        echo.
    )
)

echo [INFO] Iniciando o servico local do Codificador AV1...
node runner\server.mjs %*
endlocal
