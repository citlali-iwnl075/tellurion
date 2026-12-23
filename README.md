# Tellurion

[简体中文](README.zh-CN.md)

Tellurion is a Windows desktop app that lets several AI partners work together in one team channel; the phone app can connect to the desktop to follow along and hand out work.

## Download

- Windows x64: [Tellurion-0.1.0-win-x64.zip](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.0/Tellurion-0.1.0-win-x64.zip)
- Android (test build): [Tellurion-0.1.0-android.apk](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.0/Tellurion-0.1.0-android.apk)

[All versions](https://github.com/citlali-iwnl075/tellurion/releases)

## Screenshots

![Team channel and task board](docs/images/team-en.png)

![Token usage](docs/images/usage-en.png)

<img src="docs/images/phone-en.png" alt="Phone app" width="320">

## What it can do

- **Several AI partners in one team channel.** Put Claude Code, Codex or Antigravity CLI in a team as partners — each runs on your computer through the CLI you already installed and signed in — or add a partner backed by the DeepSeek API or another OpenAI-compatible endpoint, then send to the whole team or @mention the partner you want.
- **See what a partner is doing while it works.** Under each reply a steps line shows how long it spent thinking and its tool steps, and unfolds to the details. A message you send while a partner is still working is passed into the running Claude Code turn as a note, anything not delivered that way waits in a queue, and you can stop one partner or stop the whole team. If it can wait, put the message in the draft box and it goes out together with the others once the partners are done.
- **A shared task board.** Create task cards, assign them to a partner, set dependencies and move their status, so everyone works from the same list.
- **Asks and submissions in one place.** When a partner needs a decision it raises a question card, and when it finishes a deliverable it files a submission you can accept or send back with a reason; both live in the team drawer under "For you" and "Submissions".
- **Token usage and cost in one place.** Claude Code, Codex, Antigravity and DeepSeek usage is merged on one page with overview, calendar, by-project and daily views, including input, output and cached tokens and an estimated cost; a log that disappears from disk keeps its daily totals.
- **Team memory and file history.** Each team has a memory book with proposals you approve before they stick, and files a partner edits keep snapshots that you can compare line by line and restore.
- **A local knowledge library.** Add folders from your computer to the knowledge library; Tellurion extracts their text on your machine (including PDF and Office files) and searches names and contents with the source shown, and a built-in tool lets partners query it too (experimental).
- **Scheduled tasks, and daily briefs (experimental).** Set a cron schedule so a message goes out to a team or partner at the set time (the computer must be on), and let the desktop service post a daily brief that covers the discussion since the last summary. The brief is written by the team's Responder model.

## Getting started

1. Download the Windows x64 zip above and unzip it. Keep `resources/` next to `Tellurion.exe`, and run it. Windows may show "Unknown publisher" because the app is not code-signed yet; choose "More info" and then "Run anyway".
2. Open Tellurion. Its local service starts automatically; your teams, messages, settings and history stay on this computer.
3. Connect what you already use: in Settings, open **AI partners** and then **Partner connections**. Tellurion lists the Claude Code, Codex and Antigravity CLI programs found on your PC (your existing CLI sign-in is used); there you can also paste a DeepSeek API key or add a custom OpenAI-compatible partner with its own key and endpoint.
4. On the Home screen choose **New team**, add the partners you want, and send your first message.

## Local assistant (optional)

The local assistant is Tellurion's built-in helper: once you install a model it joins every team, stays quiet until needed, sums up conversations, explains how far your partners have got and tells you when one of them is not connected, without using any partner's quota. With voice control turned on, hold a shortcut and speak to hand out work or operate the computer; it asks before it acts. It is not installed by default. On the **Local model** settings page, pick a model and Tellurion downloads what it needs. The recommended model takes about 3.3 GB together with its engine and speech files; computers with an NVIDIA graphics card get a faster engine and more accurate speech files, about 5.3 GB in all. The largest model is about 7 GB by itself. It runs entirely on this computer through llama.cpp on a local address — no cloud model is called — and supports Windows x64 only. (Experimental.)

## Privacy

- Stays on your computer: teams, messages, attachments, the task board, memory, file revision snapshots, the knowledge library and its index, usage statistics, settings and API keys. The bundled local service listens on 127.0.0.1 only.
- Leaves only when you use that feature: your messages go to the AI service you chose (a CLI sends them to its own provider; an API or custom partner sends them to the endpoint you configured). Tellurion has no telemetry. Downloads — local models and engines from Hugging Face and the llama.cpp releases, and skill packs from GitHub raw files — happen only when you install them. The app asks GitHub whether a new version is out, and only tells you; the computer app has a switch to turn this off.
- The phone app connects straight to your computer over your Tailscale network with HTTPS; the certificate fingerprint is pinned when you pair the phone, and there is no Tellurion relay server in between.

## Current limitations

- Windows x64 only, and the app is not code-signed: Windows shows "Unknown publisher".
- The phone app is still a test build. The CI workflows build an Android debug APK and an unsigned iOS IPA as downloadable artifacts; there is no ready-signed installer for iPhone or iPad yet, so you sign the iOS build with your own Apple ID (see `mobile/README.md`).
- Some features are experimental and still being verified with real CLIs and devices: partner-to-partner messages and partners handing work to each other, installing skills into real CLIs, partners querying the knowledge library through tools, computer control, voice input and the daily brief.
- The local assistant supports Windows x64 only.

## Build from source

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
