# MOWJ STUDIO

MOWJ STUDIO is a browser-based music production environment and instrument suite. The native SY-1 product uses the same instrument workflows with its existing VST3 identity and project state.

## Development

```sh
npm ci
npm run dev
npm run lint
npm test
npm run test:acceptance
npm run build:studio
```

Use Node 22, Bun 1.3.3 and a C++17 compiler. The acceptance command runs the unit, web control, WASM PCM and standalone native suites. Browser playback, visual checks, real plugin-host validation and physical-device tests have separate prerequisites and evidence.

## Release artifacts

One push builds and verifies the release candidate on Linux (studio build,
every factory preset bank and the product VST3 on Intel and ARM), the macOS
Intel and ARM VST3 kits for Ableton, and the isolated iPad preview. Download
them from the run's Artifacts:

| Artifact | What it is |
| --- | --- |
| `mowj-studio-candidate` | the studio build (`dist`) |
| `mowj-studio-candidate-tarball` | the same build as a tarball |
| `sy1-vst3-linux-ubuntu-24.04` | product VST3 for Linux x86_64 |
| `sy1-vst3-linux-ubuntu-24.04-arm` | product VST3 for Linux aarch64 |
| `MOWJ-Mac-Ableton-x86_64` | macOS Intel VST3 kit with its qualification |
| `MOWJ-Mac-Ableton-arm64` | macOS ARM VST3 kit with its qualification |

The experimental iPad preview is built and verified in this repository
(`mowj-ipad-web`, with its `source-commit.txt`) and published by the `preview`
job to a separate GitHub Pages site, which attaches its exact URL and checksums
as `mowj-preview-published`. The production site, its service worker and the
stable `ipad/` release are never touched, and no file on Main changes.

The independent preview site is the public repository
`armshokri-debug/Synthesizer-Preview`; its URL is
https://armshokri-debug.github.io/Synthesizer-Preview/?studio=1. The `preview`
job publishes the verified iPad build (`mowj-ipad-web`) of the commit to that
repository's `main` branch and attaches the URL and checksums as
`mowj-preview-published`. It never publishes the generic desktop build.

Two settings remain, and only those: add a fine-grained `PREVIEW_TOKEN` secret
with Contents: write on that repository (the `PREVIEW_REPOSITORY` variable is
optional and defaults to its name), and set its Pages source to "Deploy from a
branch", branch `main`, folder `/`. Until then the `preview` job records that
it did not publish.

AI Studio is a source backup destination only: the app publishes from its own
accepted candidate, and the checked-in assets under `public/shared-studio` stay
a coherent set. For the build recipe and release checks, see the
[documentation index](docs/README.md).

The physical iPad session is prepared by the `package` job in
[software acceptance](freemilk://file?path=.github/workflows/software-acceptance.yml),
which collects the accepted candidate, both Mac kits, both Linux VST3 bundles,
the iPad build and the 32-frame target in one exact-commit package.
