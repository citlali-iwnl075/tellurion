// Called immediately after "cap add", when native projects have been generated.
// Fail if the upstream template changes instead of packaging a shell without TLS.
import { readFileSync, readdirSync, writeFileSync, copyFileSync, constants, cpSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export function installCamera(platform, generated = root) {
  if (platform === 'android') {
    const manifest = join(generated,'android/app/src/main/AndroidManifest.xml');
    const xml = readFileSync(manifest,'utf8');
    if (xml.includes('android.permission.CAMERA') || !xml.includes('</manifest>')) throw Error('Unexpected Android manifest');
    writeFileSync(manifest,xml.replace('</manifest>',
      '    <uses-permission android:name="android.permission.CAMERA" />\n' +
      // S406 hold to talk. Capacitor's own WebView asks the user the first time.
      '    <uses-permission android:name="android.permission.RECORD_AUDIO" />\n' +
      '    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />\n' +
      '    <uses-feature android:name="android.hardware.microphone" android:required="false" />\n' +
      '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n' +
      '    <uses-feature android:name="android.hardware.camera.autofocus" android:required="false" />\n</manifest>'));
  } else if (platform === 'ios') {
    const info = join(generated,'ios/App/App/Info.plist');
    const xml = readFileSync(info,'utf8');
    if (xml.includes('NSCameraUsageDescription') || !xml.includes('<dict>')) throw Error('Unexpected Info.plist');
    writeFileSync(info,xml.replace('<dict>', '<dict>\n\t<key>NSCameraUsageDescription</key>\n' +
      '\t<string>仅用于在本机扫描电脑上的配对二维码。Scan the computer pairing code on this device.</string>\n' +
      '\t<key>NSMicrophoneUsageDescription</key>\n' +
      '\t<string>按住说话时录音，传到已配对的电脑转成文字。Records while you hold to talk and sends it to your paired computer to turn into text.</string>\n' +
      // The computer has its own certificate, checked by fingerprint in TellurionPhone.swift. iOS still refuses it
      // unless the address is listed here: only Tailscale's range, needs iOS 17. Everything else keeps Apple's rules.
      '\t<key>NSAppTransportSecurity</key>\n\t<dict>\n\t\t<key>NSExceptionDomains</key>\n\t\t<dict>\n' +
      '\t\t\t<key>100.64.0.0/10</key>\n\t\t\t<dict>\n\t\t\t\t<key>NSExceptionAllowsInsecureHTTPLoads</key>\n\t\t\t\t<true/>\n' +
      '\t\t\t</dict>\n\t\t</dict>\n\t</dict>'));
  } else { throw Error('Expected android or ios'); }
}

// The reviewed launcher icons and splash replace every picture of the template. Generating them during each
// build gave other sizes than the reviewed ones and needed a download.
function installArtwork(generated) {
  const res = join(generated,'android/app/src/main/res');
  const art = join(root,'native/android-res');
  const color = join(res,'values/ic_launcher_background.xml');
  const text = readFileSync(color,'utf8');
  const pictures = readdirSync(res,{ recursive:true }).filter(f => f.endsWith('.png'));
  if (!pictures.length || pictures.some(f => !existsSync(join(art,f))) || text.split('#FFFFFF').length !== 2) throw Error('Unexpected Android artwork');
  cpSync(art,res,{ recursive:true });
  writeFileSync(color,text.replace('#FFFFFF','#FAF9F6'));
}

export function installPhone(platform, generated = root) {
  if (platform === 'android') {
    const dir = join(generated,'android/app/src/main/java/app/tellurion/mobile');
    const file = join(dir,'MainActivity.java');
    const text = readFileSync(file,'utf8');
    if (!text.includes('extends BridgeActivity {}')) throw Error('Unexpected MainActivity');
    installArtwork(generated);
    installCamera(platform,generated);
    copyFileSync(join(root,'native/TellurionPhone.java'),join(dir,'TellurionPhone.java'),constants.COPYFILE_EXCL);
    writeFileSync(file,text.replace('extends BridgeActivity {}',
      'extends BridgeActivity {\n    @Override protected void onCreate(android.os.Bundle state) {\n' +
      '        registerPlugin(TellurionPhone.class);\n        super.onCreate(state);\n    }\n}'));
  } else if (platform === 'ios') {
    const dir = join(generated,'ios/App/App');
    const storyboard = join(dir,'Base.lproj/Main.storyboard');
    const delegate = join(dir,'AppDelegate.swift');
    const scene = join(dir,'SceneDelegate.swift');
    const text = readFileSync(storyboard,'utf8');
    const controller = 'customClass="CAPBridgeViewController" customModule="Capacitor"';
    const main = readFileSync(delegate,'utf8');
    // The scene delegate builds the first screen itself and ignores the storyboard.
    const screen = 'rootViewController = CAPBridgeViewController()';
    const start = readFileSync(scene,'utf8');
    if (!text.includes(controller) || start.split(screen).length !== 2 || main.includes('class PhoneViewController')) throw Error('Unexpected iOS project');
    installCamera(platform,generated);
    // Keep the plugin in an existing Swift compilation unit for both SPM and CocoaPods.
    writeFileSync(delegate,main + '\n' + readFileSync(join(root,'native/TellurionPhone.swift'),'utf8'));
    writeFileSync(storyboard,text.replace(controller,'customClass="PhoneViewController" customModule="App" customModuleProvider="target"'));
    writeFileSync(scene,start.replace(screen,'rootViewController = PhoneViewController()'));
  } else { throw Error('Expected android or ios'); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) installPhone(process.argv[2]);
