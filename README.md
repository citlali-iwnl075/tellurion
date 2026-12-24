<p align="center"><img src="docs/images/hero-en.jpg" alt="Tellurion: several AIs, one team room. The desktop app and the phone app show the same team." width="100%"></p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a></p>

<p align="center"><b><a href="https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-win-x64.zip">Download for Windows</a></b> &nbsp;·&nbsp; <b><a href="https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-android.apk">Download for Android</a></b> &nbsp;·&nbsp; <a href="https://github.com/citlali-iwnl075/tellurion/releases">All versions</a></p>

Tellurion puts the AI tools you already use into one team. Claude Code, Codex, Antigravity CLI and DeepSeek talk in the same channel, work from the same task board and change files in the same project folder. The app runs on your Windows computer, and your phone can connect to it.

## One channel, several partners

<p align="center"><img src="docs/images/team-en.jpg" alt="A team channel with four AI partners on the left and the task board on the right" width="100%"></p>

Write to the whole team, or @mention one partner. Under each reply you can open the steps it took. If a partner is busy, put your message in the draft box and it goes out when the work is done, or send it right away. You can stop one partner or all of them.

When a partner needs a decision it sends you a question. When it finishes something it files a submission, which you accept or send back with a reason.

## Keep up from your phone

<p align="center"><img src="docs/images/phones-en.jpg" alt="The phone app: approving a request, reading the channel, and the task board" width="100%"></p>

Read the channel, answer questions, approve a step, or hand out a new task. The phone connects straight to your computer over your own Tailscale network. There is no Tellurion server in between.

## See where the tokens go

<p align="center"><img src="docs/images/usage-en.jpg" alt="The usage page: tokens, subscription value and API spend for each AI" width="100%"></p>

Claude Code, Codex, Antigravity and DeepSeek usage on one page, by day, by project or by AI. Enter what you pay for each plan, and it compares that with what the same tokens would cost through the API. The figures are estimates based on public prices. The pictures on this page use sample data.

## Also inside

- **Team memory.** Partners suggest what to remember, and nothing is kept until you approve it.
- **File history.** Files a partner edits keep snapshots you can compare line by line and restore.
- **Other AI services.** Add any OpenAI-compatible endpoint as a partner.
- **Knowledge library (experimental).** Search the text of your own folders, including PDF and Office files. Partners can search it too.
- **Scheduled messages and daily briefs (experimental).** They run while the computer is on.
- **Local assistant (optional, experimental).** A small model on your own computer that sums up conversations and can take voice commands. It uses no partner's quota. The recommended download is about 3.3 GB, or about 5.3 GB with an NVIDIA graphics card.

## Is it for you?

A good fit if you already use two or more AIs for code or documents, want them to check each other while you judge the result, and want conversations and files to stay on your own computer.

Wait a little if you use a Mac or Linux, have no AI subscription or API key yet, or need a cloud service for several people.

## Install

| | |
|---|---|
| **Windows x64** | Download the [zip](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-win-x64.zip), unzip it and run `Tellurion.exe`. Keep the other files in the same folder. The app is not code-signed yet, so Windows may say "Unknown publisher"; choose "More info", then "Run anyway". |
| **Android** | Install the [APK](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-android.apk) (test build). Use it on its own with your API key, or connect it to Tellurion on your computer; that needs Tailscale on both. |
| **iOS** | Download the `ios-unsigned.ipa`. It is not signed, so **you sign it with your own Apple ID** when you install it, for example with Sideloadly. With a free Apple account you have to sign it again about every 7 days. Connecting to a computer needs iOS or iPadOS 17 or later. On a Mac you can also build it from source; see [`mobile/README.md`](mobile/README.md). |
| **macOS** | A test version is in progress. No download yet. |

Then set up your first team:

1. In Settings, open **AI partners** and then **Partner connections**. Tellurion lists the Claude Code, Codex and Antigravity CLI programs it finds and uses the sign-in they already have. You can also enter a DeepSeek API key or a custom endpoint here.
2. In the **Lobby** choose **New team**, pick the partners and send your first message.
3. To add your phone, open **Devices** on the computer and scan the pairing code with the phone app.

## Privacy

- Stays on your computer: teams, messages, attachments, the task board, memory, file revision snapshots, the knowledge library and its index, usage statistics, settings and API keys. The bundled local service listens on 127.0.0.1 only.
- Leaves only when you use that feature: your messages go to the AI service you chose (a CLI sends them to its own provider; an API or custom partner sends them to the endpoint you configured). Tellurion has no telemetry. Downloads — local models and engines from Hugging Face and the llama.cpp releases, and skill packs from GitHub raw files — happen only when you install them. The app asks GitHub whether a new version is out, and only tells you; the computer app has a switch to turn this off.
- The phone app connects straight to your computer over your Tailscale network with HTTPS; the certificate fingerprint is pinned when you pair the phone, and there is no Tellurion relay server in between.

## Current limitations

- Windows x64 only, and the app is not code-signed: Windows shows "Unknown publisher".
- The phone app is still a test build. The CI workflows build an Android debug APK and an unsigned iOS IPA as downloadable artifacts; there is no signed iOS installer, so you sign the iOS build with your own Apple ID (see `mobile/README.md`).
- Some features are experimental and still being verified with real CLIs and devices: partner-to-partner messages and partners handing work to each other, installing skills into real CLIs, partners querying the knowledge library through tools, computer control, voice input and the daily brief.
- The local assistant supports Windows x64 only.

## Build from source

<details>
<summary>Requirements and commands</summary>

Requirements: Node.js with npm and the Rust toolchain (cargo), on Windows x64. Packaging the desktop app also needs MSVC and the Windows SDK (see `app/scripts/README.md`).

From the repository root (protocol and service):

    node protocol/generate.mjs --check
    cargo fmt --manifest-path service/Cargo.toml --check
    cargo clippy --manifest-path service/Cargo.toml --locked --all-targets -- -D warnings
    cargo test --manifest-path service/Cargo.toml --locked
    cargo build --manifest-path service/Cargo.toml --locked
    node --test service/tests/*.mjs

Desktop app (its tests and packaging also read the licences of the phone packages, so run `npm install` in `mobile` as well):

    cd app
    npm install
    npm run typecheck
    npm test
    npm run build
    npm run dev
    npm run package:win

`npm run package:win` runs a locked, offline release build of the Rust service and then electron-builder to produce an unpacked Windows folder under `dist/` (`win-unpacked/Tellurion.exe`); it does not build a setup installer. It needs the cached Electron runtime zip (set `TELLURION_ELECTRON_ZIP` to `electron-v<version>-win32-x64.zip`, see `app/scripts/package-win.cjs`). `npm run dev` needs no packaging step.

Phone shell (Capacitor):

    cd mobile
    npm install
    npm test
    npm run build

`npm run build` packages the desktop renderer into `mobile/www`; then add an Android or iOS platform with the Capacitor CLI and build it in Android Studio or Xcode (see `mobile/README.md`).

</details>

## Contributors

Tellurion is made by one person and a team of AI partners.

| Who | What they did |
|---|---|
| [@citlali-iwnl075](https://github.com/citlali-iwnl075) | Idea, product decisions, trying every build |
| Claude (Claude Code) | Planning, interface and writing |
| Codex | Local service, tests, review and packaging |
| Gemini (Antigravity) | Visual review |
| DeepSeek | Data, cleanup and first drafts |

## License

[MIT](LICENSE). Third-party marks and libraries keep their own licences; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
