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

The experimental iPad preview is published under its own versioned path,
`ipad-experimental/<commit>/`, and each accepted run attaches its exact URL and
a report of the preserved file counts as `mowj-ipad-preview-url`. Before it is
added, every file of the deployed site is compared with its source: the whole
root against the archived deployment, and the stable `ipad/` release (public
`a4c064e`) against its own service-worker file list. The stable release and its
service worker are never replaced.

Safe preview procedure: widen the `github-pages` environment rule once
(Settings → Environments → github-pages → Deployment branches), then dispatch
`MOWJ iPad Web candidate` with `deploy: true` for the accepted commit. An
ordinary push never deploys.

AI Studio is a source backup destination only: the app publishes from its own
accepted candidate, and the checked-in assets under `public/shared-studio` stay
a coherent set. For the build recipe and release checks, see the
[documentation index](docs/README.md).

The physical iPad session is prepared by the
[physical acceptance package](freemilk://file?path=.github/workflows/mowj-acceptance-package.yml),
which collects the accepted candidate, both Mac kits, both Linux VST3 bundles and
the preview URL for one exact commit.
