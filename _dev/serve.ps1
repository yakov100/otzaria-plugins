<#
  Minimal static file server for previewing a plugin in a browser.

  Otzaria's own dev loop (otzaria --dev-plugins) is the real test environment,
  but it is a GUI. This exists so logic can be exercised in a plain browser -
  the workflow the SDK README calls "development in a regular browser" - which
  makes assertions runnable without clicking through the app.

  Uses .NET HttpListener directly so it needs nothing beyond PowerShell -
  no Node, no Python, whatever the machine happens to have.

  Usage:  powershell -File _dev/serve.ps1 -Root .\seder-tracker -Port 8099
#>
param(
    [string]$Root = ".",
    [int]$Port = 8099
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path $Root).Path

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try {
    $listener.Start()
} catch {
    Write-Host "Could not bind port $Port : $($_.Exception.Message)"
    exit 1
}
Write-Host "serving $Root at http://localhost:$Port/"

$mime = @{
    '.html' = 'text/html; charset=utf-8'
    '.htm'  = 'text/html; charset=utf-8'
    '.js'   = 'application/javascript; charset=utf-8'
    '.css'  = 'text/css; charset=utf-8'
    '.json' = 'application/json; charset=utf-8'
    '.png'  = 'image/png'
    '.svg'  = 'image/svg+xml'
}

while ($listener.IsListening) {
    try {
        $ctx = $listener.GetContext()
    } catch { break }

    $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/')

    # PUT /__save/<name> writes the body to _out/<name>. This is how artifacts
    # built in the page (an .xlsx, a backup file) get back out to disk so an
    # independent tool can verify them.
    if ($ctx.Request.HttpMethod -eq 'PUT' -and $rel -like '__save/*') {
        $name = [IO.Path]::GetFileName($rel.Substring(7))
        $outDir = Join-Path $Root '_out'
        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
        $ms = New-Object IO.MemoryStream
        $ctx.Request.InputStream.CopyTo($ms)
        [IO.File]::WriteAllBytes((Join-Path $outDir $name), $ms.ToArray())
        $ctx.Response.StatusCode = 200
        $okMsg = [Text.Encoding]::UTF8.GetBytes("saved $name $($ms.Length)")
        $ctx.Response.OutputStream.Write($okMsg, 0, $okMsg.Length)
        $ctx.Response.OutputStream.Close()
        continue
    }

    # The bare URL serves the preview harness, not the plugin's own entrypoint.
    # index.html alone has no window.Otzaria, so app.js dies on its first line of
    # host code and the page renders as empty chrome with one console error -
    # which looks exactly like a broken plugin rather than a missing stub.
    if ([string]::IsNullOrWhiteSpace($rel)) {
        $rel = if (Test-Path (Join-Path $Root '_preview.html')) { '_preview.html' } else { 'index.html' }
    }
    $full = Join-Path $Root ($rel -replace '/', '\')

    # Refuse anything that escapes the served root.
    $resolved = $null
    try { $resolved = (Resolve-Path $full -ErrorAction Stop).Path } catch { }

    if ($resolved -and $resolved.StartsWith($Root, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path $resolved -PathType Leaf)) {
        $bytes = [IO.File]::ReadAllBytes($resolved)
        $ext = [IO.Path]::GetExtension($resolved).ToLower()
        $ct = $mime[$ext]
        if (-not $ct) { $ct = 'application/octet-stream' }
        $ctx.Response.ContentType = $ct
        $ctx.Response.Headers.Add('Cache-Control', 'no-store')
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
        $ctx.Response.StatusCode = 404
        $msg = [Text.Encoding]::UTF8.GetBytes("404 $rel")
        $ctx.Response.OutputStream.Write($msg, 0, $msg.Length)
    }
    $ctx.Response.OutputStream.Close()
}
$listener.Stop()
