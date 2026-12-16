import assert from 'node:assert/strict'
import test from 'node:test'
import { checkAssets, checkSignedVersion, compareVersions, releasePlan } from '../../scripts/desktop-release.mjs'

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

test('the authenticated comment must bind an exact and unambiguous version', () => {
  const envelope = comment => ['untrusted comment: minisign', 'signature', comment, 'global signature'].join('\n')
  const valid = 'trusted comment: timestamp:1\tfile:app.exe\tversion:0.1.4'
  checkSignedVersion(envelope(valid), '0.1.4')
  assert.throws(() => checkSignedVersion(envelope(valid), '0.1.40'), /version/)
  assert.throws(() => checkSignedVersion(envelope(valid + '\tversion:0.1.4'), '0.1.4'), /version/)
  assert.throws(() => checkSignedVersion(envelope('trusted comment: timestamp:1'), '0.1.4'), /version/)
})
