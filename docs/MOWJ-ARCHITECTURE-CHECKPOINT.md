# Architecture checkpoint

- Gemini/main source `6a96e6fe5c8e12c05209d256b7e308495a92f7da`, retained in `backup/mowj-architecture-main-2026-12-04`.
- Public iPad artifact `a4c064e2e1e8a9b2308641dee88cb8cc3079db68`, retained in `backup/mowj-architecture-online-2026-12-04`. The [candidate run](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47318407818) and [editor run](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47318407964) are available for comparison.
- Local source baseline recorded 183 passing Bun tests. The older online baseline measured roughly 810 ms in Chromium and 974 ms in laboratory WebKit for the cold single-track case. These networked measurements are historical and depend on the fixture and host.
- Native control bundle is evaluated as a classic script. The Vite-only Studio mode flag crossed the recording adapter's dependency on Studio types into the Bun-generated IIFE. The native bundle now binds the environment at build time and performs a classic-script syntax check.

## Ownership inventory

- Vendored QuickJS ships with its [license](../native/third_party/quickjs/LICENSE).
- The Web Audio compatibility code has a [provenance notice](../native/wa/NOTICE.md).
- JUCE 8.0.15 is an external pinned native build dependency. Review the license files from that exact upstream version and the distribution terms applicable to binaries.
- JavaScript dependencies and resolved versions are recorded in [package-lock.json](../package-lock.json). Their individual license terms apply.
- City artwork, UI artwork, and factory content need a per-asset provenance and distribution-rights review. The inventory does not establish ownership or grant distribution rights.
