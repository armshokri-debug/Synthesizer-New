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

Gemini AI Studio uses `main` and reads the checked-in assets under `public/shared-studio`. Preserve these resources as a coherent set. For the build recipe and promotion checks, see the [documentation index](docs/README.md).

[Open the verified iPad preview](https://armshokri-debug.github.io/Synthesizer-New/ipad/?studio=1).
