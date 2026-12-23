import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPhone } from '../scripts/install-phone.mjs';

const assets = fileURLToPath(new URL('../node_modules/@capacitor/cli/assets/',import.meta.url));
const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar';
function template(name, file) {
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
  const res = join(base,'android/app/src/main/res');
  execFileSync(tar,['-xf',join(assets,'android-template.tar.gz'),'-C',join(base,'android'),'app/src/main/res']);
  const splash = readFileSync(join(res,'drawable/splash.png'));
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
  // iOS refuses the paired computer's own certificate without this entry; nothing else may be loosened.
  assert.match(readFileSync(info,'utf8'),/<key>NSExceptionDomains<\/key>\s*<dict>\s*<key>100\.64\.0\.0\/10<\/key>\s*<dict>\s*<key>NSExceptionAllowsInsecureHTTPLoads<\/key>\s*<true\/>\s*<\/dict>\s*<\/dict>/);
  assert.doesNotMatch(readFileSync(info,'utf8'),/NSAllowsArbitraryLoads/);
  // No Capacitor logo may be left: every picture is one of ours.
  const art = fileURLToPath(new URL('../native/android-res/',import.meta.url));
  const pictures = readdirSync(res,{recursive:true}).filter(f=>f.endsWith('.png'));
  assert.equal(pictures.length,37);
  for (const file of pictures) assert.ok(readFileSync(join(res,file)).equals(readFileSync(join(art,file))),file);
  assert.ok(!splash.equals(readFileSync(join(res,'drawable/splash.png'))));
  assert.match(readFileSync(join(res,'values/ic_launcher_background.xml'),'utf8'),/#FAF9F6/);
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
