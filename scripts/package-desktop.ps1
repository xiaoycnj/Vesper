[CmdletBinding(DefaultParameterSetName='Portable')]
param(
    [Parameter(Mandatory=$true, ParameterSetName='Installer')][switch]$Installer,
    [Parameter(Mandatory=$true, ParameterSetName='Installer')][string]$Compiler,
    [Parameter(Mandatory=$true, ParameterSetName='Installer')][string]$WebView2Bootstrapper,
    [Parameter(ParameterSetName='Installer')][string]$PluginRuntime,
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot
if ($Installer) {
    $Compiler = (Resolve-Path -LiteralPath $Compiler).Path
    $WebView2Bootstrapper = (Resolve-Path -LiteralPath $WebView2Bootstrapper).Path
    $bootstrapSignature = Get-AuthenticodeSignature -LiteralPath $WebView2Bootstrapper
    if ($bootstrapSignature.Status -ne 'Valid' -or
        $bootstrapSignature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'Microsoft Corporation') {
        throw 'Supply the signed Microsoft WebView2 Evergreen Bootstrapper'
    }
}
Push-Location -LiteralPath $project
try {
    if (!$SkipBuild) {
        cargo build --release --locked -p zf-desktop
        if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed' }
    }
    $metadata = cargo metadata --locked --format-version 1 --no-deps
    if ($LASTEXITCODE -ne 0) { throw 'Could not read desktop package metadata' }
    $meta = $metadata | ConvertFrom-Json
    $release = Join-Path $meta.target_directory 'release'
    $binary = Join-Path $release 'zf-desktop.exe'
    $loader = $null
    $toolchain = rustc -vV
    if ($LASTEXITCODE -ne 0) { throw 'Could not read Rust toolchain' }
    if ($Installer -or $toolchain -match 'host: .*windows-gnu') {
        $loader = Get-ChildItem (Join-Path $release 'build') -Filter WebView2Loader.dll -File -Recurse |
            Where-Object { $_.Directory.Name -eq 'x64' -and $_.FullName -match 'webview2-com-sys' } |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (!$loader) { throw 'Cannot find the x64 WebView2 loader' }
    }
    if (!$Installer) {
        if ($loader) { Copy-Item -LiteralPath $loader.FullName -Destination (Join-Path $project 'WebView2Loader.dll') }
        foreach ($name in @('Vesper.exe', '朱峰智能体.exe')) {
            Copy-Item -LiteralPath $binary -Destination (Join-Path $project $name)
        }
        return
    }

    if (!($toolchain -match '^host: x86_64-pc-windows-')) { throw 'The installer requires an x64 Windows build' }
    $version = ($meta.packages | Where-Object name -eq 'zf-desktop').version
    $payload = Join-Path $meta.target_directory 'windows-installer/x64'
    $licenses = Join-Path $payload 'licenses'
    $output = Join-Path $project 'dist'
    New-Item -ItemType Directory -Force -Path $licenses, $output | Out-Null
    Copy-Item -LiteralPath $binary -Destination (Join-Path $payload 'Vesper.exe')
    Copy-Item -LiteralPath $loader.FullName -Destination (Join-Path $payload 'WebView2Loader.dll')
    Copy-Item -LiteralPath $WebView2Bootstrapper -Destination (Join-Path $payload 'MicrosoftEdgeWebview2Setup.exe')
    Copy-Item -LiteralPath 'ui/brand/vesper.ico', 'LICENSE.md' -Destination $payload
    if ([version]$version -ge [version]'0.1.6') {
        if (!$PluginRuntime) { throw 'Supply the verified Python sandbox bundle with -PluginRuntime' }
        $runtimeSource = (Resolve-Path -LiteralPath $PluginRuntime).Path
        $runtimeTarget = Join-Path $payload 'plugin-runtime'
        $runtimeLib = Join-Path $runtimeTarget 'lib'
        New-Item -ItemType Directory -Force -Path $runtimeLib | Out-Null
        foreach ($file in @('vesper-python-guest.exe', 'wasmtime.dll', 'python.wasm', 'Python-LICENSE', 'Wasmtime-LICENSE')) {
            Copy-Item -LiteralPath (Join-Path $runtimeSource $file) -Destination $runtimeTarget
        }
        Copy-Item -LiteralPath (Join-Path $runtimeSource 'lib/python315.zip') -Destination $runtimeLib
    }
    Set-Content -LiteralPath (Join-Path $payload 'vesper.installed') -Encoding ascii -Value 'per-user'

    $notices = @{
        'Astra-LICENSE.txt' = 'components/astra/LICENSE'
        'AutoRouter-LICENSE.txt' = 'components/astra/auto-router/LICENSE'
        'AutoRouter-NOTICE.txt' = 'components/astra/auto-router/NOTICE'
        'IUI-LICENSE.txt' = 'components/astra/iui/LICENSE'
        'DshVisualOutput-LICENSE.txt' = 'components/dsh-visual-output/LICENSE'
        'DeepSeekHarness-LICENSE.txt' = 'components/deepseek-harness/LICENSE'
        'DshVisualAndFile-NOTICE.md' = 'docs/VISUAL_AND_FILE_NOTICES.md'
        'ModelConfigurator-LICENSE.txt' = 'components/astra/model-configurator/direct/LICENSE'
        'ModelIcons-LICENSE.txt' = 'components/astra/model-configurator/direct/icons/LICENSE'
        'ProviderIcons-NOTICE.txt' = 'licenses/ProviderIcons-NOTICE.txt'
        'React-LICENSE.txt' = 'components/zf-in-dsh/vendor/LICENSE.react'
        'Zip-rs-LICENSE.txt' = 'components/zip-rs/LICENSE'
    }
    foreach ($notice in $notices.GetEnumerator()) {
        Copy-Item -LiteralPath $notice.Value -Destination (Join-Path $licenses $notice.Key)
    }

    & $Compiler "/DVesperVersion=$version" "/DVesperPayload=$payload" "/DVesperOutput=$output" (Join-Path $PSScriptRoot 'windows/Vesper.iss')
    if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed' }
    Get-FileHash -LiteralPath (Join-Path $output "Vesper-Setup-$version-x64.exe")
} finally {
    Pop-Location
}
