# MOWJ audio engine phase 1 — isolated candidate

Base: 70f47d0f0fe108fd1f37c10cbf21e691cec5aa1c. This branch does not deploy Pages, build/install the VST, change the instrument designs, or enable the experimental WASM engine. Keep the existing web four-track limit and Golden untouched.

Changes: cache equal-power pan coefficients per track; compute the frozen sample anchor once per render span. Preserve operation ordering and mixer smoothing. Paired fixture now exercises crossing the pan centre and hashes every output sample.

Gates: identical native PCM hashes baseline/candidate, callback CPU and wall deadlines separately (strict candidate gate), zero scoped C++ new/delete in scale fixture, native Studio playback regression, existing web test/build, current web scheduling diagnostic, pinned Emscripten build and actual WASM/Chromium offline smoke including 100 short prepared tracks. CI diagnostics are not physical audio tests. A pass in one job cannot override failure elsewhere.

Next only after inspecting evidence: address measured bottlenecks; qualify long-project paged freeze and live voice budgets, sample-domain transport and editable capture; design audio settings around browser latency hints versus actual native device buffer; preserve gain staging, project save/load and UI. Test 8/16/32/64/100 tracks, multiple rates, 30-minute real-device playback, MIDI and automation. Do not equate 100 cached tracks with 100 simultaneous live synths. No promotion without acceptance.
