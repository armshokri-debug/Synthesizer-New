# MOWJ STUDIO documentation

| Area | Reference |
| --- | --- |
| Pipeline and timing audit | [DAW architecture audit](DAW-ARCHITECTURE-AUDIT.md), [audio stability](AUDIO-STABILITY-FOUNDATION.md) |
| Transport and engine ownership | [Transport state machine integration](MOWJ-TRANSPORT-INTEGRATION.md) |
| Regression and release gates | [Audio engine acceptance](MOWJ-AUDIO-ENGINE-ACCEPTANCE.md), [software acceptance and candidate](MOWJ-SOFTWARE-ACCEPTANCE.md), [Studio test plan](SY1_STUDIO_TEST_PLAN.md) |
| Physical iPad and Mac session | [Physical acceptance protocol](MOWJ-PHYSICAL-ACCEPTANCE.md) |
| C++ core and host contracts | [Native overview](../native/README.md), [real-time contract](../native/REALTIME-CONTRACT.md), [VST3 bridge](native-vst3-queue-bridge.md) |
| Native builds and host verification | [Offline build](offline-native-build.md), [wrapper integration](native-vst3-wrapper-integration.md) |
| Rollback and licensing inventory | [Architecture checkpoint](MOWJ-ARCHITECTURE-CHECKPOINT.md) |

## Reproduce the Gemini audio assets

The baseline is `a4c064e2e1e8a9b2308641dee88cb8cc3079db68`. Use the Emscripten 3.1.74 SDK pinned by the iPad workflow. From the repository root, build into a staging directory and compare against the vendored set.

```sh
candidate=$(mktemp -d)
bash native/web/build.sh "$candidate"
diff -r public/shared-studio "$candidate"
sha256sum -c native/web/gemini-resources.sha256
```

When promoting a new DSP revision, regenerate all three WASM modules and their matching JavaScript processors together. Record the source commit, toolchain and hashes, then run PCM, Chromium, WebKit and Gemini dev/production checks before replacing the vendored set.
