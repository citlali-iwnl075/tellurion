# Third-party notices

Tellurion's own code is under the MIT License (see `LICENSE`).
The pieces below come from other projects and keep their own licences.

## lobe-icons

Brand marks drawn in the thinking-level slider (`app/src/renderer/src/components/effort/EffortIcons.tsx`)
and on partner badges (`app/src/renderer/src/components/BrandLogo.tsx`) are based on SVGs from
[lobehub/lobe-icons](https://github.com/lobehub/lobe-icons). The marks themselves belong to their
companies (Anthropic, OpenAI, Google, DeepSeek) and only identify which service a partner uses.

```
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The marks themselves are trademarks of their owners (Anthropic, OpenAI, Google, DeepSeek) and are
used only to label which service a partner runs on.

## Agent marks

The marks in `app/src/renderer/src/assets/agents/` label the CLIs under "More agents". Titles and
comments were removed; nothing was redrawn except `omp`, which is reduced to one colour. They remain
trademarks of their owners and do not imply any endorsement.

- From lobe-icons (MIT, above): amp, cline, codebuddy, copilot, cursor, devin, gemini-cli, goose,
  grok-build, hermes, junie, kimi, kiro, mimo-code, minimax-code, openclaw, opencode, pi, qoder,
  qwen, vibe.
- From the [ACP registry](https://github.com/agentclientprotocol/registry)
  ([Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)): auggie, autohand, cortex-code,
  corust-agent, crow-cli, deepagents, dimcode, dirac, droid, fast-agent, gitlab-duo, glm-agent, harn,
  kilo, kimchi, minion-code, nova, poolside, sigit, stakpak, vtcode.
- From [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT, below): omp.

```
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Optional partner artwork (not bundled)

Character avatars are downloaded only when the user chooses them, from
[shuaizenge/ai-girls](https://github.com/shuaizenge/ai-girls). They are for non-commercial use, are
never shipped with Tellurion, and the app shows each artist's name and licence next to the image.

## pdfjs-dist

PDF text extraction in the knowledge library uses the legacy build of
[pdfjs-dist](https://github.com/mozilla/pdf.js) (Mozilla Foundation), used under the
[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). The shipped files are
`legacy/build/pdf.mjs`, `legacy/build/pdf.worker.mjs`, the Chinese character maps under `cmaps/`
and the upstream `LICENSE` text, all bundled under `resources/pdfjs/`. No optional
`@napi-rs/canvas`, WASM decoders or standard font files are shipped.

## Opensky

Parts of computer control (`app/src/main/control/windowsHelper.ts`,
`app/src/shared/control/desktopControlRules.ts`) follow [Opensky](https://github.com/saadkamal/opensky).

```
MIT License

Copyright (c) 2026 Saad Kamal and Opensky contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Libraries

The Rust crates and npm packages in the released builds are listed with their full licence texts in
`THIRD_PARTY_LICENSES.txt`.
