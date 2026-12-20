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

rem Cria uma vez o atalho "Codificador AV1.lnk" com o icone do app, para abrir ou
rem fixar na barra de tarefas pelo Explorer (o .cmd em si nao aceita icone).
if not exist "%~dp0Codificador AV1.lnk" if exist "%~dp0packaging\windows\av1-encoder.ico" (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$d = '%~dp0'; $s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d 'Codificador AV1.lnk')); $s.TargetPath = Join-Path $d 'iniciar-av1-encoder.cmd'; $s.WorkingDirectory = $d; $s.IconLocation = Join-Path $d 'packaging\windows\av1-encoder.ico'; $s.Description = 'Codificador AV1'; $s.Save()" >nul 2>&1
)

echo [INFO] Iniciando o servico local do Codificador AV1...
node runner\server.mjs %*
endlocal
