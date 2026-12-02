// SY-1 native — the plugin's sound engine: the web app's engine (js/dist/engine.js)
// running in QuickJS on native/wa, driven in 128-frame blocks.
//
// All JavaScript runs on the audio thread. Other threads hand calls in through
// post() serializes producers. The audio consumer reads preallocated queue slots.
#pragma once
#include <cmath>
#include <cstdio>
#include <atomic>
#include <chrono>
#include <charconv>
#include <thread>
#include <cstring>
#include <initializer_list>
#include <memory>
#include <limits>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "wajs.hpp"
#include "ui_events.hpp"
#include "ui_scope.hpp"
#include "state_snapshots.hpp"

namespace sy1 {

class Sy1Engine {
 public:
  struct Prepared {
    std::unique_ptr<WaJs> runtime;
    std::string state;
  };

  // Prepare an independent runtime while the current one continues to render.
  static Prepared prepare(double sampleRate, const std::string& shimJs, const std::string& engineJs,
                          const std::string& storageJson, std::string& err, bool controlOnly = false) {
    auto runtime = std::make_unique<WaJs>(sampleRate, controlOnly);
    if (controlOnly) {
      err = runtime->eval("globalThis.__SY1_CONTROL_ONLY = true;", "<control-only>");
      if (!err.empty()) return {};
    }
    err = runtime->eval(shimJs, "wa-shim.js");
    if (!err.empty()) return {};
    err = runtime->eval("__loadStorage(" + quote(storageJson) + ");", "<state>");
    if (!err.empty()) return {};
    err = runtime->eval(engineJs, "engine.js");
    if (!err.empty()) return {};
    err = runtime->eval("globalThis.__ctx = __makeCtx(); SY1E.initMachine(); SY1E.prepareAudio();", "<start>");
    if (!err.empty()) return {};
    // A control-only model never renders and must not build a second DSP graph.
    if (!controlOnly) {
      err = runtime->eval("__prepareAudioBuffer(SY1E.bus.getSharedNoiseBuffer(__ctx));", "<prepare-drum-noise>");
      if (!err.empty()) return {};
      runtime->g.prepareRenderStorage();
    }
    auto state = runtime->dumpStorage();
    return {std::move(runtime), std::move(state)};
  }

  // Serialized with processing by the caller. Destroy the returned old runtime
  // outside that critical section, where its graph can be freed safely.
  std::unique_ptr<WaJs> activate(Prepared prepared) {
    {
      std::lock_guard<std::mutex> l(inMu_);
      in_.discard();
    }
    auto retired = std::exchange(js_, std::move(prepared.runtime));
    resetRenderer();
    states_.publish(std::move(prepared.state));
    return retired;
  }

  // The host prepares the replacement and reclaims the transaction off the
  // audio thread. The callback only swaps already-owned storage.
  void replaceOnAudioThread(Prepared& prepared, size_t discardThrough) noexcept {
    in_.discardThrough(discardThrough);
    js_.swap(prepared.runtime);
    resetRenderer();
    states_.publishRetainingOld(prepared.state);
  }
  size_t inputPosition() const noexcept { return in_.writePosition(); }

  bool init(double sampleRate, const std::string& shimJs, const std::string& engineJs,
            const std::string& storageJson, std::string& err) {
    auto prepared = prepare(sampleRate, shimJs, engineJs, storageJson, err);
    if (!prepared.runtime) return false;
    activate(std::move(prepared));
    return true;
  }
  bool ready() const { return js_ != nullptr; }
  WaJs* js() { return js_.get(); }  // tests

  /** Queue an engine call (name + JSON array of arguments) from any thread. */
  bool post(std::string_view name, std::string_view argsJson) {
    std::lock_guard<std::mutex> lock(inMu_);
    if (in_.push(name, argsJson)) return true;
    droppedUiCommands_.fetch_add(1, std::memory_order_relaxed);
    return false;
  }
  size_t droppedUiCommands() const { return droppedUiCommands_.load(std::memory_order_relaxed); }
  /** Calls this engine made on its own (DAW MIDI, tempo): the window applies them too. */
  std::vector<std::pair<std::string, std::string>> takeOutgoing() {
    return out_.take();
  }
  /** Last ~1000 output samples (mono) for the window's scope. */
  std::vector<float> scope() {
    return scope_.take();
  }
  /** The plugin state: everything the app saves (machines, patches, banks, settings). */
  std::string state() {
    return states_.read();
  }

  // ---- audio thread ------------------------------------------------------
  /** A call made by the host side on the audio thread (MIDI, tempo, transport). */
  void hostCall(std::string_view name, const std::string& argsJson, double offsetSec = 0) {
    emitHostCall(name, argsJson.c_str(), offsetSec);
  }
  /** Format the host's existing numeric wire values without temporary heap strings. */
  void hostNumbers(std::string_view name, std::initializer_list<double> values, double offsetSec = 0) {
    char json[192] = {'['};
    size_t length = 1;
    double typed[8];
    unsigned count = 0;
    if (values.size() > 8) return;
    for (double value : values) {
      if (!std::isfinite(value)) return;
      const int written = std::snprintf(json + length, sizeof json - length, length == 1 ? "%.10g" : ", %.10g", value);
      if (written < 0 || static_cast<size_t>(written) >= sizeof json - length - 1) return;
      // Use the same rounded value that the previous JSON path delivered.
      typed[count++] = std::strtod(json + length + (length == 1 ? 0 : 2), nullptr);
      length += static_cast<size_t>(written);
    }
    json[length++] = ']';
    json[length] = '\0';
    js_->callHostNumbers(name, typed, count, offsetSec);
    out_.push(name, std::string_view(json, length));
  }
  void hostCc(int channel, int controller, int value, double offsetSec) {
    js_->callHostCc(channel, controller, value, offsetSec);
    // The WebView still receives the existing command and JSON payload.
    char json[48];
    char* end = json;
    *end++ = '[';
    for (int number : {channel, controller, value}) {
      if (end != json + 1) { *end++ = ','; *end++ = ' '; }
      end = std::to_chars(end, json + sizeof json - 1, number).ptr;
    }
    *end++ = ']';
    out_.push("hostCC", std::string_view(json, end - json));
  }

  /** The engine's audio clock (seconds; audio thread). */
  double time() const { return js_->g.ctx.currentTime(); }
  /** MIDI the engine produced since the last call (audio thread). */
  template <class F>
  void takeMidiOut(F&& each) {
    for (const auto& m : js_->midiOut) each(m.b0, m.b1, m.b2, m.t);
    js_->midiOut.clear();
  }
  /** The DAW's clock for the next block (audio thread). */
  void setHostClock(bool playing, double ppq, double bpm) { js_->host.playing = playing; js_->host.ppq = ppq; js_->host.bpm = bpm; }
  /** Render n frames (any block size), one engine quantum at a time. */
  template <class OnBlock>
  void process(float* L, float* R, int n, OnBlock beforeBlock) {
    for (int i = 0; i < n; i++) {
      if (fifoPos_ >= wa::RQ) {
        beforeBlock(i);  // the host applies MIDI events due before this block
        drainIn();
        js_->render(fifoL_, fifoR_);  // runs the JS timers too
        fifoPos_ = 0;
        pushScope();
        idleGc();
        const unsigned requested = saveRequest_.load(std::memory_order_acquire);
        if (requested != saveSeq_.load(std::memory_order_relaxed)) {
          js_->flushPatchSave();  // a knob turned just before the save is in it too
          saveState();
          saveSeq_.store(requested, std::memory_order_release);
        } else if (++blocks_ % (375 * wa::referenceQuantum / wa::RQ) == 0 && js_->takeStorageDirty()) {
          saveState();  // about every second at 48 kHz, only when something changed
        }
      }
      // never let a broken value (NaN / infinity) reach the speakers
      const float l = fifoL_[fifoPos_], r = fifoR_[fifoPos_];
      L[i] = std::isfinite(l) ? l : 0.0f;
      R[i] = std::isfinite(r) ? r : 0.0f;
      fifoPos_++;
    }
  }
  /** Save the state now (audio thread, or any thread while audio is not running). */
  void saveState() {
    // Serialization still allocates. The publication itself does not wait for readers.
    states_.publish(js_->dumpStorage());
  }
  /** From another thread (DAW saving the project, window opening): the audio thread saves the
   *  state at its next block; waits up to timeoutMs, then returns whatever state is newest. */
  std::string freshState(int timeoutMs) {
    const unsigned want = saveRequest_.fetch_add(1, std::memory_order_acq_rel) + 1;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (saveSeq_.load(std::memory_order_acquire) - want > std::numeric_limits<unsigned>::max() / 2) {
      if (std::chrono::steady_clock::now() >= deadline) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    return states_.read();
  }

  static std::string quote(const std::string& s) {
    std::string o = "\"";
    for (char c : s) {
      switch (c) {
        case '"': o += "\\\""; break;
        case '\\': o += "\\\\"; break;
        case '\n': o += "\\n"; break;
        case '\r': o += "\\r"; break;
        case '\t': o += "\\t"; break;
        default:
          if (static_cast<unsigned char>(c) < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); o += b; }
          else o += c;
      }
    }
    return o + "\"";
  }

 private:
  std::unique_ptr<WaJs> js_;
  float fifoL_[wa::RQ] = {}, fifoR_[wa::RQ] = {};
  int fifoPos_ = wa::RQ;
  size_t blocks_ = 0;
  unsigned quiet_ = 0;
  std::mutex inMu_;
  UiEvents in_;
  std::atomic<size_t> droppedUiCommands_{0};
  UiEvents out_;
  UiScope scope_;
  StateSnapshots states_;
  std::atomic<unsigned> saveRequest_{0}, saveSeq_{0};
  static_assert(std::atomic<unsigned>::is_always_lock_free);
  void resetRenderer() noexcept {
    fifoPos_ = wa::RQ;
    blocks_ = 0;
    quiet_ = 0;
  }
  void emitHostCall(std::string_view name, const char* argsJson, double offsetSec) {
    js_->callEngine(name, argsJson, offsetSec);
    out_.push(name, argsJson);
  }
  void drainIn() {
    in_.consume([this](const UiEvents::Event& event) {
      js_->callEngine(event.first, event.second.c_str());
    });
  }
  /** Garbage collection only after a second of silence (never while something sounds). */
  void idleGc() {
    float peak = 0;
    for (int k = 0; k < wa::RQ; k++) peak = std::max(peak, std::max(std::fabs(fifoL_[k]), std::fabs(fifoR_[k])));
    if (peak > 1e-5f) { quiet_ = 0; return; }
    if (++quiet_ == (400 * wa::referenceQuantum / wa::RQ)) js_->collectGarbage();
  }
  void pushScope() {
    scope_.push(fifoL_, fifoR_, wa::RQ);
  }
};

}  // namespace sy1
