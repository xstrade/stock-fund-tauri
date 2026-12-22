import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildRequired, checkAssets, checkExistingFeed, checkSignedVersion, checkUnchangedAssets,
  compareVersions, draftAssetBaseUrl, isEmptyManifestUpload, releasePlan,
} from '../../scripts/desktop-release.mjs'

const latest = { tag_name: 'v0.1.3', draft: false, prerelease: false }
const sha = 'candidate'

test('only a higher stable version builds release artifacts', () => {
  assert.equal(compareVersions('0.1.10', '0.1.3'), 1)
  assert.equal(releasePlan('0.1.3', [latest], sha).skip, true)
  assert.equal(releasePlan('0.1.2', [latest], sha).skip, true)
  assert.equal(releasePlan('0.1.4', [latest], sha).skip, false)
  assert.throws(() => releasePlan('0.1.4-rc.1', [latest], sha), /stable/)
})

test('a retry may reuse its own draft, never another build or a prerelease', () => {
  const draft = { tag_name: 'v0.1.4', draft: true, prerelease: false, target_commitish: sha }
  assert.equal(releasePlan('0.1.4', [latest, draft], sha).draft, draft)
  assert.throws(() => releasePlan('0.1.4', [latest, draft], 'other'), /different build/)
  assert.throws(() => releasePlan('0.1.4', [latest, { ...draft, prerelease: true }], sha), /different build/)
  assert.throws(() => releasePlan('0.1.4', [latest, draft, draft], sha), /different build/)
})

test('release needs both signed update packages and the macOS install image', () => {
  const origin = 'https://example.org/repo/releases/download/v0.1.4'
  const assets = [
    'stock-fund-windows-x64.exe', 'stock-fund-windows-x64.exe.sig',
    'stock-fund-macos-arm64.app.tar.gz', 'stock-fund-macos-arm64.app.tar.gz.sig',
    'stock-fund-macos-arm64.dmg',
  ].map(name => ({ name, state: 'uploaded', size: 1, browser_download_url: origin + '/' + name }))
  assert.equal(Object.keys(checkAssets(assets, origin)).length, 5)
  assert.throws(() => checkAssets(assets.slice(0, -1), origin), /macos-arm64.dmg/)
  assert.throws(() => checkAssets([{ ...assets[0], size: 0 }, ...assets.slice(1)], origin), /windows-x64.exe/)
  assert.throws(() => checkAssets(assets, origin.replace('v0.1.4', 'latest')), /unexpected/)
})

test('draft asset URLs must match the exact release page GitHub reports', () => {
  const repo = 'https://github.com/owner/repo/releases'
  const draft = { draft: true, tag_name: 'v0.1.5', html_url: repo + '/tag/untagged-d6d584a77a78e06dad54' }
  assert.equal(draftAssetBaseUrl(draft, repo), repo + '/download/untagged-d6d584a77a78e06dad54')
  assert.equal(draftAssetBaseUrl({ ...draft, html_url: repo + '/tag/v0.1.5' }, repo), repo + '/download/v0.1.5')
  for (const html_url of [repo + '/tag/v0.1.4', repo + '/tag/untagged-aa/../v0.1.5',
    draft.html_url + '?file=1', draft.html_url.replace('/owner/repo/', '/other/repo/')]) {
    assert.throws(() => draftAssetBaseUrl({ ...draft, html_url }, repo), /Unexpected draft release URL/)
  }
  assert.throws(() => draftAssetBaseUrl({ ...draft, draft: false }, repo), /Unexpected draft release URL/)
})

test('the authenticated comment must bind an exact and unambiguous version', () => {
  const envelope = comment => ['untrusted comment: minisign', 'signature', comment, 'global signature'].join('\n')
  const valid = 'trusted comment: timestamp:1\tfile:app.exe\tversion:0.1.4'
  checkSignedVersion(envelope(valid), '0.1.4')
  assert.throws(() => checkSignedVersion(envelope(valid), '0.1.40'), /version/)
  assert.throws(() => checkSignedVersion(envelope(valid + '\tversion:0.1.4'), '0.1.4'), /version/)
  assert.throws(() => checkSignedVersion(envelope('trusted comment: timestamp:1'), '0.1.4'), /version/)
})

test('a draft with a feed preserves the build outputs on a retry or promotion', () => {
  assert.equal(buildRequired([{ name: 'stock-fund-windows-x64.exe' }]), true)
  assert.equal(buildRequired([{ name: 'latest.json', state: 'uploaded' }]), false)
})

test('an empty upload placeholder can be retried without rebuilding installers', () => {
  const starter = { name: 'latest.json', state: 'starter', size: 0 }
  assert.equal(buildRequired([starter]), false)
  assert.equal(isEmptyManifestUpload(starter), true)
  assert.equal(isEmptyManifestUpload({ ...starter, state: 'uploaded' }), false)
  assert.equal(isEmptyManifestUpload({ ...starter, size: 100 }), false)
  assert.equal(isEmptyManifestUpload({ ...starter, name: 'stock-fund-windows-x64.exe' }), false)
})

test('an installer swapped after verification prevents publishing', () => {
  const name = 'stock-fund-windows-x64.exe'
  const verified = { [name]: { id: 1, name, size: 10, digest: 'original' } }
  checkUnchangedAssets(verified, verified)
  assert.throws(() => checkUnchangedAssets(verified, {
    [name]: { ...verified[name], id: 2 },
  }), /changed during verification/)
  assert.throws(() => checkUnchangedAssets(verified, {
    [name]: { ...verified[name], digest: 'different' },
  }), /changed during verification/)
})

test('a previous feed may use the API URL of the exact verified asset', () => {
  const name = 'stock-fund-windows-x64.exe'
  const asset = { url: 'https://api.example.test/releases/assets/1' }
  const verified = { url: 'https://example.test/download/file.exe', signature: 'verified' }
  const manifest = { version: '0.1.4', platforms: { 'windows-x86_64': verified } }
  const feed = entry => ({ ...manifest, platforms: { 'windows-x86_64': entry } })
  checkExistingFeed(feed({ ...verified, url: asset.url }), manifest, { [name]: asset })
  assert.throws(() => checkExistingFeed(feed({ ...verified, url: asset.url + '0' }), manifest, { [name]: asset }), /differs/)
  assert.throws(() => checkExistingFeed(feed({ ...verified, signature: 'other' }), manifest, { [name]: asset }), /differs/)
})
