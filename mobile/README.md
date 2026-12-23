# Tellurion mobile

Phone and tablet shell for Tellurion. The shared React page from `../app/src/renderer` is bundled into
`www/` at build time and loaded from inside the app; there is no remote start page.

## Commands

```sh
npm ci                 # install @capacitor/cli core android ios
npm run build          # bundle ../app/src/renderer -> www/ with the vite already in ../app/node_modules
npm test               # build, then check capacitor.config.json and the relative asset paths in www/index.html
```

After a build the native projects are generated fresh (not committed):

```sh
npx cap add android
node scripts/install-phone.mjs android
# Always regenerate after cap add, before Gradle. Add --offline to npx for a cached local build.
npx --yes @capacitor/assets@4.0.0 generate --android --iconBackgroundColor '#FAF9F6' --iconBackgroundColorDark '#FAF9F6' --splashBackgroundColor '#FAF9F6' --splashBackgroundColorDark '#141416'
# After assembling the APK with the existing signing configuration, run from mobile/
python scripts/check-apk-brand.py android/app/build/outputs/apk/debug/app-debug.apk
# or on macOS
npx cap add ios
node scripts/install-phone.mjs ios
```

## App icon and splash

`assets/` is generated from the Tellurion logo in `../app/resources/brand/tellurion-mark-color.svg`:

```sh
SHARP_PATH=/path/to/node_modules/sharp node scripts/make-icons.mjs
```

sharp is not installed in this project on purpose; point `SHARP_PATH` at any copy. The CI build turns the five
PNGs in `assets/` into every Android / iOS size with `@capacitor/assets`.

The APK check must pass before delivery. It compares all 15 launcher PNGs and the default splash
against the reviewed versionCode 9 build (8a0bd4f). If the artwork or PNG encoding changes,
review the packaged images before updating scripts/android-brand.json. Never regenerate the
reference from an unverified build. `check-apk-brand.py --write <apk>` prints a new reference; it
compares the pictures, not the file bytes, because Windows and Linux compress PNGs differently.

## Configuration notes

`capacitor.config.json` has to stay strict JSON, so the reasons live here:

- Keep cleartext and mixed content off. Only the native plugin contacts the paired computer over pinned HTTPS on the private Tailscale address. Re-run the install script once per freshly generated project.
- `server.url` is deliberately absent so the app always loads its own bundled `www/index.html`.
- `webDir` is `www` (the old Housemates project used `dist`), so the build script writes there.

## 逐台分享团队文件

电脑端在「设备 → 手机和平板 → 分享团队文件」为指定设备、团队选择工作文件夹内最多 20 个文件。手机只接收当次分享的版本。频道文字、发任务和文件分享分别授权，停止连接后需要重新选文件。新手机连接没有文件功能的旧版电脑时，原有进度和消息功能保持不变。

- 新版手机和电脑使用分段传输，单件上限为 200 MiB。旧版单次传输上限为 4 MiB。超过上限时请在电脑查看。TXT、Markdown、CSV、JSON 文件在 128 KiB 以内可预览 UTF-8 原文。图片、PDF 和 Office 文档可保存副本。
- 手机点击保存时使用系统文件选择器。Android 通过创建文档保存，iOS 通过系统导出副本。无需给 App 整个存储空间的权限。保存前留意目的地是否会同步到云端。
- 调整原文件、团队工作文件夹或文件权限后请重新选择。撤销无法收回已保存的副本。文件分享不接受手机指定的电脑路径，也不允许覆盖、删除或重命名原件。

## 发附件和处理提问

- 手机先选团队，再读取这一队的资料。成员、频道历史和「给你的」分别授权。翻看较早消息还需要分享最近的频道文字。只读查看不会把总结标记为已读。
- 上传需要设备写入权限和该队的附件授权。每条发言可附一个非空文件，最大 200 MiB，分段大小为 384000 字节。中断后在原页面点「继续上传」。就绪后 20 分钟内发送。切换团队、退出或授权失效后要重新选择。
- 「给你的」需另外授权，回复提问、无需回复、确认通知和单份总结已读四个动作可以分开启用。只有回复提问会唤醒提问者，需要电脑开启伙伴调用。任务变更提议留在电脑决定。
