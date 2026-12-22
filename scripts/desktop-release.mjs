import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const requiredFiles = [
  'stock-fund-windows-x64.exe', 'stock-fund-windows-x64.exe.sig',
  'stock-fund-macos-arm64.app.tar.gz', 'stock-fund-macos-arm64.app.tar.gz.sig',
  'stock-fund-macos-arm64.dmg',
]
const installerByPlatform = {
  'windows-x86_64': 'stock-fund-windows-x64.exe',
  'windows-x86_64-nsis': 'stock-fund-windows-x64.exe',
  'darwin-aarch64': 'stock-fund-macos-arm64.app.tar.gz',
  'darwin-aarch64-app': 'stock-fund-macos-arm64.app.tar.gz',
}

export function compareVersions(left, right) {
  const leftParts = stable.exec(left)
  const rightParts = stable.exec(right)
  if (!leftParts || !rightParts) throw new Error('Expected a stable MAJOR.MINOR.PATCH version')
  for (let index = 1; index <= 3; index++) {
    const a = BigInt(leftParts[index])
    const b = BigInt(rightParts[index])
    if (a !== b) return a > b ? 1 : -1
  }
  return 0
}

export function releasePlan(version, releases, sha) {
  compareVersions(version, version)
  const tag = 'v' + version
  if (releases.some(release => !release.draft && !release.prerelease &&
      release.tag_name.startsWith('v') && stable.test(release.tag_name.slice(1)) &&
      compareVersions(version, release.tag_name.slice(1)) <= 0)) return { tag, skip: true }
  const matches = releases.filter(release => release.tag_name === tag)
  if (matches.length > 1 || matches.some(release => !release.draft || release.prerelease || release.target_commitish !== sha)) {
    throw new Error('Release already exists for a different build: ' + tag)
  }
  return { tag, skip: false, draft: matches[0] }
}

export function draftAssetBaseUrl(draft, releasesUrl) {
  const prefix = releasesUrl + '/tag/'
  const ref = draft.html_url?.startsWith(prefix) ? draft.html_url.slice(prefix.length) : ''
  if (!draft.draft || (ref !== draft.tag_name && !/^untagged-[0-9a-f]{20}$/.test(ref))) {
    throw new Error('Unexpected draft release URL: ' + draft.html_url)
  }
  return releasesUrl + '/download/' + ref
}

export function checkAssets(assets, baseUrl) {
  return Object.fromEntries(requiredFiles.map(name => {
    const matches = assets.filter(asset => asset.name === name)
    const asset = matches[0]
    if (matches.length !== 1 || asset.state !== 'uploaded' || asset.size <= 0 ||
        asset.browser_download_url !== baseUrl + '/' + name) {
      throw new Error('Missing or unexpected release asset: ' + name)
    }
    return [name, asset]
  }))
}

export function buildRequired(assets) {
  // A draft with a feed has reached finalization. Preserve its signed artifacts on retries.
  return !assets.some(asset => asset.name === 'latest.json')
}

export function isEmptyManifestUpload(asset) {
  return asset?.name === 'latest.json' && asset.state === 'starter' && asset.size === 0
}

export function checkUnchangedAssets(before, after) {
  for (const asset of Object.values(before)) {
    const current = after[asset.name]
    if (current?.id !== asset.id || current.size !== asset.size || current.digest !== asset.digest) {
      throw new Error('Release asset changed during verification: ' + asset.name)
    }
  }
}

export function checkSignedVersion(signatureText, version) {
  const fields = signatureText.split(/\r?\n/)[2]?.split('\t') ?? []
  const versions = fields.filter(field => field.startsWith('version:'))
  if (!fields[0]?.startsWith('trusted comment: ') || versions.length !== 1 || versions[0] !== 'version:' + version) {
    throw new Error('Update signature version does not match ' + version)
  }
}

export function checkExistingFeed(previous, manifest, assets) {
  if (previous.version !== manifest.version || Object.entries(manifest.platforms).some(([platform, expected]) => {
    const entry = previous.platforms?.[platform]
    const asset = assets[installerByPlatform[platform]]
    return !entry || entry.signature !== expected.signature ||
      (entry.url !== expected.url && entry.url !== asset.url)
  })) throw new Error('Existing draft update feed differs from the verified assets')
}

function api(args, body) {
  return JSON.parse(execFileSync('gh', ['api', ...args], {
    encoding: 'utf8',
    input: body === undefined ? undefined : JSON.stringify(body),
    maxBuffer: 16 * 1024 * 1024,
  }))
}

function list(endpoint) {
  return api([endpoint, '--paginate', '--slurp']).flat()
}

function writeApi(method, endpoint, data) {
  return api(['--method', method, endpoint, '--input', '-'], data)
}

function verifyDraft(draft, tag, sha) {
  if (!draft.draft || draft.prerelease || draft.tag_name !== tag || draft.target_commitish !== sha) {
    throw new Error('Expected a stable draft for ' + tag + ' at ' + sha)
  }
}

function verifyTag(repo, tag, sha, required = false) {
  const existing = list(repo + '/tags?per_page=100').find(ref => ref.name === tag)
  if (existing ? existing.commit.sha !== sha : required) {
    throw new Error('Release tag does not identify the candidate commit: ' + tag)
  }
}

function download(repo, asset, path) {
  const output = openSync(path, 'wx')
  try {
    execFileSync('gh', ['api', repo + '/releases/assets/' + asset.id, '-H', 'Accept: application/octet-stream'], {
      stdio: ['ignore', output, 'inherit'],
    })
  } finally {
    closeSync(output)
  }
  if (statSync(path).size !== asset.size) throw new Error('Incorrect download size for ' + asset.name)
}

function prepare(repo, sha) {
  const { version } = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
  const plan = releasePlan(version, list(repo + '/releases?per_page=100'), sha)
  if (plan.skip) {
    console.log('No newer stable version to release: ' + plan.tag)
    return
  }
  verifyTag(repo, plan.tag, sha)
  const draft = plan.draft ?? writeApi('POST', repo + '/releases', {
    tag_name: plan.tag, target_commitish: sha, name: '盯盘管家 ' + plan.tag,
    draft: true, prerelease: false, generate_release_notes: true,
  })
  verifyDraft(draft, plan.tag, sha)
  const assets = plan.draft ? list(repo + '/releases/' + draft.id + '/assets?per_page=100') : []
  appendFileSync(process.env.GITHUB_OUTPUT,
    'release_id=' + draft.id + '\nversion=' + version + '\nbuild_required=' + buildRequired(assets) + '\n')
  console.log('Prepared release draft ' + plan.tag + ' at ' + sha)
}

function verifyUpdate(repo, assets, work, installer, version) {
  const asset = assets[installer]
  const archive = join(work, installer)
  const signatureFile = join(work, installer + '.sig')
  download(repo, asset, archive)
  download(repo, assets[installer + '.sig'], signatureFile)
  const signature = readFileSync(signatureFile, 'utf8').trim()
  const decoded = Buffer.from(signature, 'base64').toString('utf8')
  const minisig = signatureFile + '.minisig'
  writeFileSync(minisig, decoded)
  execFileSync('minisign', ['-Vm', archive, '-x', minisig, '-p', join(work, 'updater.pub'), '-q'], { stdio: 'inherit' })
  checkSignedVersion(decoded, version)
  return signature
}

function finalize(repo, sha) {
  const version = process.env.APP_VERSION
  const tag = 'v' + version
  compareVersions(version, version)
  const autoPublish = process.env.PUBLISH_RELEASE === 'true'
  if (autoPublish && (process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF !== 'refs/heads/main')) {
    throw new Error('Automatic publishing requires a main branch push')
  }
  const endpoint = repo + '/releases/' + process.env.RELEASE_ID
  const draft = api([endpoint])
  verifyDraft(draft, tag, sha)
  const allAssets = list(endpoint + '/assets?per_page=100')
  const releasesUrl = process.env.GITHUB_SERVER_URL + '/' + process.env.GITHUB_REPOSITORY + '/releases'
  const draftBaseUrl = draftAssetBaseUrl(draft, releasesUrl)
  const publicBaseUrl = releasesUrl + '/download/' + tag
  const assets = checkAssets(allAssets, draftBaseUrl)
  const work = mkdtempSync(join(tmpdir(), 'stock-fund-release-'))
  try {
    const publicKey = Buffer.from(process.env.UPDATER_PUBLIC_KEY ?? '', 'base64')
    if (!publicKey.length) throw new Error('Missing updater public key')
    writeFileSync(join(work, 'updater.pub'), publicKey)
    const signatures = Object.fromEntries(
      [...new Set(Object.values(installerByPlatform))].map(name => [name, verifyUpdate(repo, assets, work, name, version)]),
    )
    const manifest = {
      version, notes: draft.body ?? '', pub_date: draft.created_at,
      platforms: Object.fromEntries(Object.entries(installerByPlatform).map(([platform, name]) => [platform, {
        url: publicBaseUrl + '/' + name, signature: signatures[name],
      }])),
    }
    const manifestPath = join(work, 'latest.json')
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    verifyDraft(api([endpoint]), tag, sha)
    const existing = allAssets.find(asset => asset.name === 'latest.json')
    let verifiedManifestPath = manifestPath
    if (existing && !isEmptyManifestUpload(existing)) {
      const uploaded = join(work, 'uploaded.json')
      download(repo, existing, uploaded)
      const previous = JSON.parse(readFileSync(uploaded, 'utf8'))
      checkExistingFeed(previous, manifest, assets)
      verifiedManifestPath = uploaded
    } else {
      if (existing) {
        // GitHub can leave an empty starter after an upstream upload failure.
        const assetEndpoint = repo + '/releases/assets/' + existing.id
        const current = api([assetEndpoint])
        if (current.id !== existing.id || !isEmptyManifestUpload(current)) {
          throw new Error('Update feed changed before retrying upload')
        }
        verifyDraft(api([endpoint]), tag, sha)
        execFileSync('gh', ['api', '--method', 'DELETE', assetEndpoint], { stdio: 'inherit' })
      }
      execFileSync('gh', ['release', 'upload', tag, manifestPath, '--repo', process.env.GITHUB_REPOSITORY], { stdio: 'inherit' })
    }
    const finalAssets = list(endpoint + '/assets?per_page=100')
    checkUnchangedAssets(assets, checkAssets(finalAssets, draftBaseUrl))
    const manifestAsset = finalAssets.find(asset => asset.name === 'latest.json')
    const manifestDigest = 'sha256:' + createHash('sha256').update(readFileSync(verifiedManifestPath)).digest('hex')
    if (manifestAsset?.state !== 'uploaded' || manifestAsset.digest !== manifestDigest) {
      throw new Error('Uploaded update feed differs from the verified feed')
    }
    if (!autoPublish) {
      console.log('Verified both platform signatures. Release retained as a draft: ' + tag)
      return
    }
    if (releasePlan(version, list(repo + '/releases?per_page=100'), sha).skip) {
      throw new Error('A stable release already covers this version')
    }
    verifyDraft(api([endpoint]), tag, sha)
    verifyTag(repo, tag, sha)
    const published = writeApi('PATCH', endpoint, { draft: false, make_latest: 'true' })
    if (published.draft || published.tag_name !== tag || published.id !== draft.id) throw new Error('Release was not published')
    console.log('Published ' + published.html_url)
    verifyTag(repo, tag, sha, true)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = 'repos/' + process.env.GITHUB_REPOSITORY
  const sha = process.env.GITHUB_SHA
  if (process.argv[2] === 'prepare') prepare(repo, sha)
  else if (process.argv[2] === 'finalize') finalize(repo, sha)
  else throw new Error('Expected prepare or finalize')
}
