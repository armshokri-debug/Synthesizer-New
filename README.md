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

Gemini AI Studio uses `main` and `npm run dev` (candidate mode). The checked-in `public/shared-studio` resources are the exact qualified RC5 bytes, pinned by `native/web/gemini-resources.sha256`. `.env.candidate` enables the qualified Studio, shared/device automation and sequence capture defaults without injecting secrets. Use `npm run build:studio` for the matching production web build; `npm run build` retains the historical non-candidate build contract for existing integrations. Preserve the resource set as a whole. For the build recipe and promotion checks, see the [documentation index](docs/README.md).

[Open the verified iPad preview](https://armshokri-debug.github.io/Synthesizer-New/ipad/?studio=1).
