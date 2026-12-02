# Native VST3 queue adapter — development checkpoint

`native/rebuild/vst3_host_source.hpp` borrows real Steinberg `IParameterChanges` and `IParamValueQueue` interfaces, maps the parameter IDs through a caller-provided lookup, and supplies the existing native MIDI/parameter event merge. Queue storage is fixed-size; the adapter does not copy host automation points to heap storage. Unknown IDs and invalid queue counts remain detectable. Pointers and resolved names must stay valid through the current process call.

Validation: compile `native/rebuild/tests/vst3_host_source_test.cpp` with the pinned JUCE 8.0.15 `VST3_SDK` directory as include path. At 44.1 and 48 kHz the fake host implementation of the actual SDK interfaces yields identical PCM to manually split processing; tests cover ID mapping, coincident MIDI, missing changes, unknown IDs and invalid queue counts.

This is **not** a complete native host integration. The development JUCE wrapper still collapses ordinary parameter queues and locks around processBlock; continuous VST3 ramps, flush handling, host parameter state/IDs, the real wrapper integration and full plugin acceptance remain open. No JUCE source was modified in this checkpoint. The approved V12 and original plugin remain unchanged.
