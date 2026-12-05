# simple-agent CLI wrapper for Windows PowerShell 5.1 (no pwsh needed).
# Aligns the console to UTF-8 (Chinese text round-trips), then runs the TypeScript CLI through the tsx loader.
# The arguments reach node losslessly: Windows PowerShell 5.1 drops embedded double quotes when it re-quotes
# arguments for a native command, so they travel as base64(UTF-8 JSON) in SA_CLI_ARGS_B64 instead.
$ErrorActionPreference = 'Stop'

$utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $utf8 } catch { }
try { [Console]::InputEncoding = $utf8 } catch { }
$OutputEncoding = $utf8

$root = Split-Path -Parent $PSScriptRoot
$loader = Join-Path $root 'node_modules\tsx\dist\loader.mjs'
$entry = Join-Path $root 'src\cli\index.ts'
if (-not (Test-Path -LiteralPath $loader)) {
    [Console]::Error.WriteLine("simple-agent: dependencies are missing; run 'npm install' in $root")
    exit 1
}
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    [Console]::Error.WriteLine('simple-agent: node (>= 24.10) was not found on PATH')
    exit 1
}

$list = New-Object System.Collections.Generic.List[string]
foreach ($a in $args) { $list.Add([string]$a) }
$json = ConvertTo-Json -InputObject @($list.ToArray()) -Compress
if ($list.Count -eq 0) { $json = '[]' }
$env:SA_CLI_ARGS_B64 = [Convert]::ToBase64String($utf8.GetBytes($json))

$loaderUrl = ([System.Uri]$loader).AbsoluteUri
try {
    & $node.Source --import $loaderUrl $entry
    $code = $LASTEXITCODE
} finally {
    Remove-Item Env:\SA_CLI_ARGS_B64 -ErrorAction SilentlyContinue
}
exit $code
