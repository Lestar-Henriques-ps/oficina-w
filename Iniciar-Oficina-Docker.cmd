@echo off
setlocal
cd /d "%~dp0"
where docker >nul 2>nul
if errorlevel 1 (
  echo Instale e abra o Docker Desktop, usando containers Linux.
  goto :failure
)
docker info >nul 2>nul
if errorlevel 1 (
  echo Abra o Docker Desktop e aguarde o mecanismo iniciar.
  goto :failure
)
docker compose version >nul 2>nul
if errorlevel 1 (
  echo O Docker Compose nao esta disponivel. Atualize o Docker Desktop.
  goto :failure
)
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $port=4319; if($env:DOCKER_PORT){if(-not [int]::TryParse($env:DOCKER_PORT,[ref]$port) -or $port -lt 1024 -or $port -gt 65535){throw 'DOCKER_PORT deve estar entre 1024 e 65535.'}}; $root=(Get-Location).Path.Replace('\','/').TrimEnd('/'); $ids=@(& docker ps -a --filter 'label=com.docker.compose.project=willian' --format '{{.ID}}'); if($LASTEXITCODE -ne 0){exit 1}; foreach($id in $ids){$item=(& docker inspect $id | ConvertFrom-Json)[0]; $folder=$item.Config.Labels.'com.docker.compose.project.working_dir'; if(-not $folder -or $folder.Replace('\','/').TrimEnd('/') -ine $root){throw 'O projeto Docker willian pertence a outra pasta. Nenhum container foi alterado.'}}"
if errorlevel 1 goto :failure
echo Preparando a central da oficina no Docker...
docker compose --project-name willian --file compose.yaml up --detach --build --wait --wait-timeout 120
if errorlevel 1 (
  echo Nao foi possivel iniciar a central. Confira o erro acima.
  echo Se a porta estiver ocupada pela versao Node deste projeto, encerre essa instancia antes de usar Docker.
  echo Nenhum processo externo sera encerrado pelo inicializador.
  echo Diagnostico: docker compose --project-name willian --file compose.yaml logs --tail 80 app
  goto :failure
)
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $port=4319; if($env:DOCKER_PORT){$port=[int]$env:DOCKER_PORT}; $url='http://127.0.0.1:'+$port; $health=Invoke-RestMethod -Uri ($url+'/api/health') -TimeoutSec 5; if($health.ok -ne $true -or $health.app -ne 'oficina'){throw 'A resposta da porta nao identifica a central da oficina.'}; Write-Host ('Central da oficina pronta: '+$url); Start-Process $url"
if errorlevel 1 goto :failure
exit /b 0

:failure
pause
exit /b 1
