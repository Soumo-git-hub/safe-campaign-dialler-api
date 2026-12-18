$ErrorActionPreference = 'Stop'

$envPath = Join-Path (Get-Location) '.env'
if (-not (Test-Path -LiteralPath $envPath)) {
  throw 'Missing .env. Copy .env.example to .env first.'
}

$databaseLine = Get-Content -LiteralPath $envPath | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1
if (-not $databaseLine) {
  throw 'DATABASE_URL is missing from .env.'
}

$databaseUrl = $databaseLine.Substring('DATABASE_URL='.Length)
$uri = [Uri]$databaseUrl
Write-Output "Configured app target: host=$($uri.Host); port=$($uri.Port); database=$($uri.AbsolutePath.TrimStart('/'))"
Write-Output "Host TCP check: $(Test-NetConnection -ComputerName $uri.Host -Port $uri.Port -InformationLevel Quiet)"

Write-Output 'Docker Compose status:'
docker compose ps
Write-Output 'Docker published PostgreSQL port:'
docker compose port postgres 5432
Write-Output 'Docker PostgreSQL identity:'
docker compose exec postgres psql -U postgres -d dialler -Atc "SELECT current_database() || '|' || current_user || '|' || COALESCE(inet_server_addr()::text,'local') || '|' || inet_server_port();"

$env:RANA_DATABASE_DIAGNOSTIC_URL = $databaseUrl
$nodeScript = @'
import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.RANA_DATABASE_DIAGNOSTIC_URL, connectionTimeoutMillis: 3000 });
try {
  await client.connect();
  const result = await client.query("SELECT current_database(), current_user, COALESCE(inet_server_addr()::text,'local') AS server_addr, inet_server_port()");
  console.log(`Node PostgreSQL identity: ${JSON.stringify(result.rows[0])}`);
} finally {
  await client.end().catch(() => undefined);
}
'@
node --input-type=module -e $nodeScript
Remove-Item Env:RANA_DATABASE_DIAGNOSTIC_URL -ErrorAction SilentlyContinue
