$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Join-Path $env:RUNNER_TEMP 'updater-fixture'
New-Item -ItemType Directory -Path $root | Out-Null
$target = 'x86_64-pc-windows-msvc'
$key = Join-Path $root 'fixture.key'
$cli = Join-Path $PWD 'node_modules/.bin/tauri.cmd'
$env:VITE_DEMO_MODE = 'true'
$env:CARGO_PROFILE_DEV_DEBUG = '0'
$env:CARGO_INCREMENTAL = '0'

# Keep signer diagnostics local to the runner because the CLI may print key material.
function Invoke-LocalSigner([string[]]$Arguments) {
    $trace = Join-Path $root 'signer-private.log'
    try {
        & $cli signer @Arguments *> $trace
    } catch {
        throw 'Ephemeral fixture signing command failed'
    } finally {
        Remove-Item -LiteralPath $trace -ErrorAction SilentlyContinue
    }
}

try {
    Invoke-LocalSigner @('generate', '--ci', '--write-keys', $key)
    if (!(Test-Path "$key.pub")) { throw 'Ephemeral signing public key was not created' }
    $identifier = 'org.stockfund.fixture.' + [Guid]::NewGuid().ToString('N')
    $configPath = Join-Path $root 'tauri.fixture.json'
    $config = @{
        identifier = $identifier
        productName = 'Stock Fund Updater Fixture'
        app = @{ appDirectoriesOverride = (Join-Path $root 'app-data') }
        plugins = @{
            updater = @{
                endpoints = @('http://127.0.0.1:23841/latest.json')
                pubkey = (Get-Content -LiteralPath "$key.pub" -Raw).Trim()
                requireSignedVersion = $true
                dangerousInsecureTransportProtocol = $true
            }
        }
    }
    # This affects only the runner checkout used for these Debug fixtures.
    $sourcePath = 'src-tauri/src/updater.rs'
    $source = Get-Content $sourcePath -Raw
    $interval = 'const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);'
    if (!$source.Contains($interval)) { throw 'Expected candidate poll interval was not found' }
    $source.Replace($interval, 'const CHECK_INTERVAL: Duration = Duration::from_secs(4);') |
        Set-Content $sourcePath -Encoding utf8NoBOM

    foreach ($version in @('0.1.3', '0.1.4')) {
        $config.version = $version
        $config | ConvertTo-Json -Depth 10 | Set-Content $configPath -Encoding utf8NoBOM
        $bundleDir = "src-tauri/target/$target/debug/bundle/nsis"
        if (Test-Path $bundleDir) { Remove-Item $bundleDir -Recurse -Force }
        & $cli build --config $configPath --debug --bundles nsis --ci --no-sign --target $target
        $installers = @(Get-ChildItem "$bundleDir/*setup.exe")
        if ($installers.Count -ne 1 -or $installers[0].Name -notlike "*${version}*") {
            throw "Missing or ambiguous NSIS build for $version"
        }
        Copy-Item $installers[0].FullName (Join-Path $root "$version.exe")
    }
    $package = Join-Path $root '0.1.4.exe'
    Invoke-LocalSigner @('sign', '--private-key-path', $key, '--app-version', '0.1.4', $package)
    if (!(Test-Path "$package.sig")) { throw 'Version-bound update signature was not created' }
} finally {
    Remove-Item -LiteralPath $key, "$key.pub", (Join-Path $root 'tauri.fixture.json') -ErrorAction SilentlyContinue
}
