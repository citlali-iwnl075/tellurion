import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPhone } from '../scripts/install-phone.mjs';

const assets = fileURLToPath(new URL('../node_modules/@capacitor/cli/assets/',import.meta.url));
function template(name, file) {
  const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar';
  return execFileSync(tar,['-xOf', join(assets,name+'-template.tar.gz'),file],{encoding:'utf8'});
}

test('native bridge installs exactly once in the locally pinned Capacitor templates', t => {
  const base = mkdtempSync(join(tmpdir(),'phone-templates-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const activity = join(base,'android/app/src/main/java/app/tellurion/mobile/MainActivity.java');
  const storyboard = join(base,'ios/App/App/Base.lproj/Main.storyboard');
  const delegate = join(base,'ios/App/App/AppDelegate.swift');
  const scene = join(base,'ios/App/App/SceneDelegate.swift');
  mkdirSync(dirname(activity),{recursive:true});
  mkdirSync(dirname(storyboard),{recursive:true});
  writeFileSync(activity,template('android','app/src/main/java/com/getcapacitor/myapp/MainActivity.java').replace('com.getcapacitor.myapp','app.tellurion.mobile'));
  writeFileSync(storyboard,template('ios-spm','App/App/Base.lproj/Main.storyboard'));
  writeFileSync(delegate,template('ios-spm','App/App/AppDelegate.swift'));
  writeFileSync(scene,template('ios-spm','App/App/SceneDelegate.swift'));
  const manifest = join(base,'android/app/src/main/AndroidManifest.xml');
  const info = join(base,'ios/App/App/Info.plist');
  writeFileSync(manifest,template('android','app/src/main/AndroidManifest.xml'));
  writeFileSync(info,template('ios-spm','App/App/Info.plist'));
  installPhone('android',base);
  installPhone('ios',base);
  const permissions = readFileSync(manifest,'utf8');
  assert.match(permissions,/android\.permission\.CAMERA/);
  assert.match(permissions,/camera" android:required="false"/);
  assert.match(permissions,/android\.permission\.RECORD_AUDIO/);
  assert.match(permissions,/microphone" android:required="false"/);
  assert.match(readFileSync(info,'utf8'),/NSMicrophoneUsageDescription/);
  assert.doesNotMatch(permissions,/READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE/);
  assert.match(readFileSync(info,'utf8'),/NSCameraUsageDescription/);
  const android = readFileSync(join(dirname(activity),'TellurionPhone.java'),'utf8');
  const ios = readFileSync(delegate,'utf8');
  assert.match(readFileSync(activity,'utf8'),/registerPlugin\(TellurionPhone.class\);\s+super.onCreate/);
  assert.match(readFileSync(storyboard,'utf8'),/customClass="PhoneViewController" customModule="App"/);
  // Nothing may start the plain Capacitor screen: it has no pairing, scanning or key storage.
  assert.match(readFileSync(scene,'utf8'),/rootViewController = PhoneViewController\(\)/);
  for (const file of [scene,storyboard]) assert.doesNotMatch(readFileSync(file,'utf8'),/CAPBridgeViewController/);
  assert.match(ios,/registerPluginInstance\(TellurionPhone/);
  assert.match(android,/package app.tellurion.mobile;/);
  assert.match(android,/Intent\.ACTION_CREATE_DOCUMENT/);
  assert.match(android,/Intent\.EXTRA_LOCAL_ONLY, true/);
  assert.match(android,/!"content"\.equals\(uri\.getScheme\(\)\)/);
  assert.match(ios,/UIDocumentPickerViewController\(forExporting: \[url\], asCopy: true\)/);
  for (const source of [ios,android]) {
    assert.ok(source.includes('saveFile'));
    assert.ok(source.includes('savePart'));
    assert.ok(source.includes('200 * 1024 * 1024'));
    assert.ok(source.includes('384000'));
    assert.ok(source.includes('4096') && source.includes('"part"'));
    assert.ok(source.includes('6 * 1024 * 1024 : 524288'));
    assert.ok(source.includes(':43821/phone/v1'));
    assert.ok(source.includes('Tellurion/prove/v1'));
    assert.ok(source.includes('Tellurion/phone-write/v1'));
    assert.ok(source.includes('Tellurion/pair/v1'));
    assert.ok(!source.includes('http://'));
    // S413: direct API calls take a fixed path under one https address and never return the key.
    for (const part of ['apiKey','apiRequest','apiStop','apiChunk','/models','/chat/completions','4 * 1024 * 1024','180'])
      assert.ok(source.includes(part), part);
  }
  assert.match(android,/AndroidKeyStore/);
  assert.match(android,/updateAAD\(base\.getBytes/);
  assert.match(ios,/kSecAttrAccessibleWhenUnlockedThisDeviceOnly/);
  assert.match(ios,/CAPPluginMethod\(name: "apiKey"[\s\S]*name: "apiStop"[\s\S]*name: "apiRequest"/);
  assert.match(ios,/willPerformHTTPRedirection/);
  assert.doesNotMatch(android,/reply\.put\("key"/);
  assert.throws(()=>installPhone('android',base));
  assert.throws(()=>installPhone('ios',base));
});
