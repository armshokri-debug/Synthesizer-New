// SY-1 native — runs the web app's own engine JavaScript (QuickJS) on top of
// native/wa, so hit-building code such as the drum machines (src/engine/drums.ts,
// drum-models.ts) is the very same code as on the web, and its Web Audio nodes
// render like Chrome's. js/wa-shim.js maps the Web Audio API onto the `__wa`
// functions defined here.
//
// Threading: everything here runs on one thread (the plugin calls it from the
// audio thread between 128-frame quanta). Nodes no longer reachable from the
// output are freed by sweep().
#pragma once
#include <cstdlib>
#include <cstdio>
#include <array>
#include <limits>
#include <cstring>
#include <memory>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

extern "C" {
#include "../third_party/quickjs/quickjs.h"
}
#include "../wa/wa.hpp"
#include "worklets.hpp"
#include "../dsp/fm.hpp"
#include "../dsp/strings.hpp"
#include "../dsp/vector.hpp"

#if defined(SY1_GRAPH_TIMING)
#include <ctime>
#endif

namespace sy1 {

class WaJs {
 public:
  explicit WaJs(double sampleRate, bool controlOnly = false) : g(sampleRate) {
    if (!controlOnly) g.prepareBuiltinWaves();
    sweepStack_.reserve(256);
    sweepParams_.reserve(16);
    rt_ = JS_NewRuntime();
    JS_SetMaxStackSize(rt_, 256 * 1024);  // fits the small stacks of DAW audio threads
    // No automatic garbage collection while playing: a collection pass takes several ms (an audible
    // dropout). Almost everything is freed at once by reference counting; the rest is collected
    // by collectGarbage(), which the plugin calls only during silence.
    if (!controlOnly) JS_SetGCThreshold(rt_, static_cast<size_t>(-1));
    ctx_ = JS_NewContext(rt_);
    JS_SetContextOpaque(ctx_, this);
    dest_ = g.make<wa::Gain>();  // id 0 = ctx.destination
    nodes_.push_back(dest_);
    born_.push_back(0);
    installApi();
    hostCcName_ = JS_NewString(ctx_, "hostCC");
    // Compile dispatch once; resolve the globals on each call so instrumented
    // entry points and the original promise-job ordering remain unchanged.
    const char* dispatch = "(function(name,args,offset){if(offset>0){__evOffset=offset;try{return SY1E.call(name,args);}finally{__evOffset=0;}}return SY1E.call(name,args);})";
    dispatch_ = JS_Eval(ctx_, dispatch, std::strlen(dispatch), "<dispatch>", JS_EVAL_TYPE_GLOBAL);
    const char* timers = "(function(){return __runTimers();})";
    timers_ = JS_Eval(ctx_, timers, std::strlen(timers), "<timer-dispatch>", JS_EVAL_TYPE_GLOBAL);
    // Resolve globals at invocation time, preserving state instrumentation and
    // restore behavior, without compiling these expressions in audio callbacks.
    dirty_ = compileStateCall("(function(){return __takeDirty();})");
    storage_ = compileStateCall("(function(){return __dumpStorage();})");
    flush_ = compileStateCall("(function(){SY1E.flushPatchSave();})");
  }
  ~WaJs() {
    JS_FreeValue(ctx_, hostCcName_);
    JS_FreeValue(ctx_, dispatch_);
    JS_FreeValue(ctx_, timers_);
    JS_FreeValue(ctx_, dirty_);
    JS_FreeValue(ctx_, storage_);
    JS_FreeValue(ctx_, flush_);
    JS_FreeContext(ctx_);
    JS_FreeRuntime(rt_);
  }
  WaJs(const WaJs&) = delete;
  WaJs& operator=(const WaJs&) = delete;

  wa::Graph g;

#if defined(SY1_GRAPH_TIMING)
  static double threadMicros() noexcept {
    timespec now{};
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &now) != 0) return -1.0;
    return now.tv_sec * 1e6 + now.tv_nsec * 1e-3;
  }
  // Test builds read this only from the thread that called render().
  double graphCpuMicros = 0.0;
#endif

  /** Evaluate a script (the shim, then the engine bundle). Returns "" or the error text. */
  std::string eval(const std::string& code, const char* name = "<eval>") {
    JS_UpdateStackTop(rt_);  // the host may call in from any thread (audio thread, UI thread)
    JSValue v = JS_Eval(ctx_, code.c_str(), code.size(), name, JS_EVAL_TYPE_GLOBAL);
    std::string err;
    if (JS_IsException(v)) err = exceptionText();
    JS_FreeValue(ctx_, v);
    runJobs();  // promise callbacks run right after each script, as in a browser
    return err;
  }
  void runJobs() {
    JSContext* c;
    while (JS_ExecutePendingJob(rt_, &c) > 0) {}
  }
  /** Evaluate an expression and return its value as a string ("" on error). */
  std::string evalString(const std::string& code) {
    JS_UpdateStackTop(rt_);
    JSValue v = JS_Eval(ctx_, code.c_str(), code.size(), "<expr>", JS_EVAL_TYPE_GLOBAL);
    std::string out;
    if (!JS_IsException(v)) out = str(ctx_, v);
    else JS_FreeValue(ctx_, JS_GetException(ctx_));
    JS_FreeValue(ctx_, v);
    return out;
  }
  bool takeStorageDirty() { return !callStateString(dirty_).empty(); }
  std::string dumpStorage() { return callStateString(storage_); }
  void flushPatchSave() {
    JS_UpdateStackTop(rt_);
    JSValue result = JS_Call(ctx_, flush_, JS_UNDEFINED, 0, nullptr);
    if (JS_IsException(result)) (void) exceptionText();
    JS_FreeValue(ctx_, result);
    runJobs();  // same job boundary as the previous eval-based flush
  }

  /** Call a global function path like "SY1E.triggerDrum" with numeric/string args given as a JS expression. */
  std::string run(const std::string& expr) { return eval(expr, "<run>"); }

  /** Invoke the engine with JSON data instead of compiling a script per event. */
  std::string callEngine(std::string_view name, const char* argsJson, double offsetSec = 0) {
    JS_UpdateStackTop(rt_);
    const char* json = *argsJson ? argsJson : "[]";
    auto command = JS_NewStringLen(ctx_, name.data(), name.size());
    auto values = JS_ParseJSON(ctx_, json, std::strlen(json), "<args>");
    auto error = dispatchEngine(command, values, offsetSec);
    JS_FreeValue(ctx_, command);
    return error;
  }

  // The production processor can provide arguments directly. The control
  // script receives the same numeric values and the original event time.
  void callHostNumbers(std::string_view name, const double* values, unsigned count, double offsetSec) {
    JS_UpdateStackTop(rt_);
    JSValue args[8];
    if (count > 8) return;
    for (unsigned i = 0; i < count; ++i) args[i] = JS_NewFloat64(ctx_, values[i]);
    const auto command = JS_NewStringLen(ctx_, name.data(), name.size());
    dispatchEngine(command, JS_NewArrayFrom(ctx_, count, args), offsetSec);
    JS_FreeValue(ctx_, command);
  }

  // Host MIDI already has typed integer data. Preserve JS handler order and
  // timestamps without a stringify/parse round trip on the audio callback.
  std::string callHostCc(int channel, int controller, int value, double offsetSec) {
    JS_UpdateStackTop(rt_);
    const JSValue values[] = {JS_NewInt32(ctx_, channel), JS_NewInt32(ctx_, controller),
                              JS_NewInt32(ctx_, value)};
    return dispatchEngine(hostCcName_, JS_NewArrayFrom(ctx_, 3, values), offsetSec);
  }

 private:
  std::string dispatchEngine(JSValueConst command, JSValue values, double offsetSec) {
    JSValue args[3] = {command, values, JS_UNDEFINED};
    // Preserve the old event-time rounding, even at fractional sample rates.
    if (offsetSec == 0) args[2] = JS_NewFloat64(ctx_, offsetSec);
    else {
      char offset[48];
      std::snprintf(offset, sizeof offset, "%.12g", offsetSec);
      args[2] = JS_NewFloat64(ctx_, std::strtod(offset, nullptr));
    }
    JSValue result = JS_IsException(args[1]) ? JS_EXCEPTION : JS_Call(ctx_, dispatch_, JS_UNDEFINED, 3, args);
    std::string err;
    if (JS_IsException(result)) err = exceptionText();
    JS_FreeValue(ctx_, result);
    JS_FreeValue(ctx_, args[1]);
    JS_FreeValue(ctx_, args[2]);
    runJobs();
    return err;
  }

 public:
  /** Render one quantum of the destination, then run due JS timers. */
  void render(float* L, float* R) {
#if defined(SY1_GRAPH_TIMING)
    const double start = threadMicros();
#endif
    g.render(dest_, L, R);
#if defined(SY1_GRAPH_TIMING)
    const double stop = threadMicros();
    if (start >= 0.0 && stop >= start) graphCpuMicros += stop - start;
#endif
    if (++blocks_ % (64 * wa::referenceQuantum / wa::RQ) == 0) sweep();
    JS_UpdateStackTop(rt_);
    JS_FreeValue(ctx_, JS_Call(ctx_, timers_, JS_UNDEFINED, 0, nullptr));
    JSContext* c;
    while (JS_ExecutePendingJob(rt_, &c) > 0) {}
  }

  /** The DAW's clock for the block about to render (set by the plugin before each block). */
  struct HostClock { bool playing = false; double ppq = 0, bpm = 120; } host;

  /** MIDI the engine sends to the DAW (drum hits as GM notes), with their audio time; the plugin
   *  takes them after each block (audio thread only, no allocation while playing). */
  struct MidiOut { uint8_t b0, b1, b2; double t; };
  std::vector<MidiOut> midiOut = [] { std::vector<MidiOut> v; v.reserve(1024); return v; }();
  // Hardware feedback to the host; fixed-size, consumed on the audio thread.
  std::array<double, 16> macroOut = [] { std::array<double, 16> a; a.fill(std::numeric_limits<double>::quiet_NaN()); return a; }();

  void collectGarbage() { JS_UpdateStackTop(rt_); JS_RunGC(rt_); }

  size_t liveNodes() const {
    size_t n = 0;
    for (auto* p : nodes_) n += p != nullptr;
    return n;
  }

 private:
  JSRuntime* rt_;
  JSValue hostCcName_ = JS_UNDEFINED;
  JSContext* ctx_;
  JSValue dispatch_ = JS_UNDEFINED, timers_ = JS_UNDEFINED;
  JSValue dirty_ = JS_UNDEFINED, storage_ = JS_UNDEFINED, flush_ = JS_UNDEFINED;

  JSValue compileStateCall(const char* source) {
    return JS_Eval(ctx_, source, std::strlen(source), "<state-dispatch>", JS_EVAL_TYPE_GLOBAL);
  }
  std::string callStateString(JSValue function) {
    JS_UpdateStackTop(rt_);
    JSValue value = JS_Call(ctx_, function, JS_UNDEFINED, 0, nullptr);
    std::string result;
    if (!JS_IsException(value)) result = str(ctx_, value);
    else JS_FreeValue(ctx_, JS_GetException(ctx_));
    JS_FreeValue(ctx_, value);
    return result;
  }
  wa::Gain* dest_;
  std::vector<wa::Node*> nodes_;  // id -> node (nullptr once freed)
  std::vector<size_t> born_;
  std::vector<std::shared_ptr<std::vector<float>>> buffers_{nullptr};
  std::vector<std::shared_ptr<wa::PeriodicWave>> waves_;
  std::vector<double> bufferRates_{0};
  size_t blocks_ = 0;
  int apCount_ = 0;
  // Scratch graph walks reuse capacity; no per-sweep allocation in a stable graph.
  std::vector<wa::Node*> sweepStack_;
  std::vector<wa::Param*> sweepParams_;

  static WaJs* self(JSContext* c) { return static_cast<WaJs*>(JS_GetContextOpaque(c)); }
  std::string exceptionText() {
    JSValue e = JS_GetException(ctx_);
    const char* s = JS_ToCString(ctx_, e);
    std::string out = s ? s : "exception";
    if (s) JS_FreeCString(ctx_, s);
    JSValue st = JS_GetPropertyStr(ctx_, e, "stack");
    if (!JS_IsUndefined(st)) {
      const char* ss = JS_ToCString(ctx_, st);
      if (ss) { out += "\n"; out += ss; JS_FreeCString(ctx_, ss); }
    }
    JS_FreeValue(ctx_, st);
    JS_FreeValue(ctx_, e);
    return out;
  }
  wa::Node* node(JSContext* c, JSValueConst v) {
    int32_t id = -1;
    JS_ToInt32(c, &id, v);
    return id >= 0 && id < static_cast<int>(nodes_.size()) ? nodes_[id] : nullptr;
  }
  static std::string str(JSContext* c, JSValueConst v) {
    const char* s = JS_ToCString(c, v);
    std::string r = s ? s : "";
    if (s) JS_FreeCString(c, s);
    return r;
  }
  static double num(JSContext* c, JSValueConst v) {
    double d = 0;
    JS_ToFloat64(c, &d, v);
    return d;
  }

  static wa::Param* paramOf(wa::Node* n, const std::string& p) {
    using namespace wa;
    if (!n) return nullptr;
    if (auto x = dynamic_cast<Gain*>(n)) return p == "gain" ? &x->gain : nullptr;
    if (auto x = dynamic_cast<wa::Biquad*>(n)) {
      if (p == "frequency") return &x->frequency;
      if (p == "Q") return &x->Q;
      if (p == "gain") return &x->gain;
      if (p == "detune") return &x->detune;
      return nullptr;
    }
    if (auto x = dynamic_cast<Delay*>(n)) return p == "delayTime" ? &x->delayTime : nullptr;
    if (auto x = dynamic_cast<Compressor*>(n)) {
      if (p == "threshold") return &x->threshold;
      if (p == "knee") return &x->knee;
      if (p == "ratio") return &x->ratio;
      if (p == "attack") return &x->attack;
      if (p == "release") return &x->release;
      return nullptr;
    }
    if (auto x = dynamic_cast<StereoPanner*>(n)) return p == "pan" ? &x->pan : nullptr;
    if (auto x = dynamic_cast<Oscillator*>(n)) return p == "frequency" ? &x->frequency : p == "detune" ? &x->detune : nullptr;
    if (auto x = dynamic_cast<BufferSource*>(n)) return p == "playbackRate" ? &x->playbackRate : p == "detune" ? &x->detune : nullptr;
    return nullptr;
  }
  static void paramsOf(wa::Node* n, std::vector<wa::Param*>& out) { n->params(out); }

  /** Free nodes that can no longer reach the output (older than one second, so nothing half-built is lost). */
  void sweep() {
    for (wa::Node* n : nodes_) if (n) n->mark = 0;
    auto& stack = sweepStack_;
    auto& ps = sweepParams_;
    stack.clear(); stack.push_back(dest_);
    ps.clear();
    while (!stack.empty()) {
      wa::Node* n = stack.back();
      stack.pop_back();
      if (!n || n->mark) continue;
      n->mark = 1;
      for (auto& in : n->inputs) for (wa::Node* s : in) if (!s->mark) stack.push_back(s);
      ps.clear();
      n->params(ps);
      for (wa::Param* p : ps) for (wa::Node* s : p->inputs) if (!s->mark) stack.push_back(s);
    }
    const size_t now = g.ctx.frame;
    const size_t minAge = static_cast<size_t>(g.ctx.sampleRate);
    bool any = false;
    for (size_t i = 1; i < nodes_.size(); i++) {
      wa::Node* n = nodes_[i];
      if (n && !n->mark && now - born_[i] > minAge) { n->mark = 2; nodes_[i] = nullptr; any = true; }
    }
    if (any) {
      g.sweep([](wa::Node* n) { return n->mark == 2; });
      g.changed();
    }
    while (nodes_.size() > 1 && !nodes_.back()) { nodes_.pop_back(); born_.pop_back(); }
  }

  int add(wa::Node* n) {
    nodes_.push_back(n);
    born_.push_back(g.ctx.frame);
    return static_cast<int>(nodes_.size() - 1);
  }

  // ------------------------------------------------------------ __wa API ----
  static JSValue fnTime(JSContext* c, JSValueConst, int, JSValueConst*) { return JS_NewFloat64(c, self(c)->g.ctx.currentTime()); }
  static JSValue fnCreate(JSContext* c, JSValueConst, int argc, JSValueConst* argv) {
    WaJs* h = self(c);
    const std::string ty = str(c, argv[0]);
    wa::Node* n = nullptr;
    using namespace wa;
    if (ty == "gain") n = h->g.make<Gain>();
    else if (ty == "biquad") n = h->g.make<wa::Biquad>();
    else if (ty == "delay") n = h->g.make<Delay>(argc > 1 ? num(c, argv[1]) : 1.0);
    else if (ty == "shaper") n = h->g.make<WaveShaper>();
    else if (ty == "comp") n = h->g.make<Compressor>();
    else if (ty == "panner") n = h->g.make<StereoPanner>();
    else if (ty == "osc") n = h->g.make<Oscillator>();
    else if (ty == "buffersrc") n = h->g.make<BufferSource>();
    else if (ty == "pass") n = h->g.make<Passthrough>();
    else if (ty == "merger") n = h->g.make<Merger>(argc > 1 ? static_cast<int>(num(c, argv[1])) : 6);
    else if (ty == "worklet") {
      const std::string name = str(c, argv[1]);
      if (name == "sy1-voices") n = h->g.make<HQWorklet>();
      else if (name == "sy1-analog") n = h->g.make<AnalogWorklet>();
      else if (name == "sy1-fm") n = h->g.make<FmWorklet>();
      else if (name == "sy1-strings") n = h->g.make<StringsWorklet>();
      else if (name == "sy1-vector") n = h->g.make<VectorWorklet>();
      else return JS_ThrowTypeError(c, "worklet %s is not available natively yet", name.c_str());
    }
    else if (ty == "iir") {
      auto parse = [&](const std::string& s) { std::vector<double> v; std::stringstream ss(s); std::string x; while (std::getline(ss, x, ',')) v.push_back(std::stod(x)); return v; };
      n = h->g.make<IIR>(parse(str(c, argv[1])), parse(str(c, argv[2])));
    }
    if (!n) return JS_ThrowTypeError(c, "unsupported node %s", ty.c_str());
    return JS_NewInt32(c, h->add(n));
  }
  static JSValue fnConnect(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Node *a = h->node(c, argv[0]), *b = h->node(c, argv[1]);
    int32_t input = 0;
    JS_ToInt32(c, &input, argv[2]);
    if (a && b && input >= 0 && input < static_cast<int>(b->inputs.size())) {
      a->connect(b, input);
      // Test hook (parity tests only): Chrome pulls the reverb allpass branches (-g*u gain, delay) in a
      // per-page-load order; SY1_AP_ORDER=mask puts allpass i's delay first when bit i is set.
      static const char* mask = std::getenv("SY1_AP_ORDER");
      if (mask && dynamic_cast<wa::Delay*>(a) && dynamic_cast<wa::Gain*>(b) && b->inputs[0].size() == 2 && dynamic_cast<wa::Gain*>(b->inputs[0][0])) {
        if (std::atoi(mask) & (1 << h->apCount_)) std::swap(b->inputs[0][0], b->inputs[0][1]);
        h->apCount_++;
      }
      h->g.changed();
    }
    return JS_UNDEFINED;
  }
  static JSValue fnConnectParam(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Node *a = h->node(c, argv[0]), *b = h->node(c, argv[1]);
    if (wa::Param* p = paramOf(b, str(c, argv[2]))) if (a) { a->connect(p); h->g.changed(); }
    return JS_UNDEFINED;
  }
  static JSValue fnDisconnect(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Node* a = h->node(c, argv[0]);
    if (!a) return JS_UNDEFINED;
    for (wa::Node* n : h->nodes_) {
      if (!n) continue;
      a->disconnect(n);
      std::vector<wa::Param*> ps;
      paramsOf(n, ps);
      for (wa::Param* p : ps) p->inputs.erase(std::remove(p->inputs.begin(), p->inputs.end(), a), p->inputs.end());
    }
    h->g.changed();
    return JS_UNDEFINED;
  }
  static JSValue fnParam(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Param* p = paramOf(h->node(c, argv[0]), str(c, argv[1]));
    if (!p) return JS_UNDEFINED;
    int32_t m = 0;
    JS_ToInt32(c, &m, argv[2]);
    const float v = static_cast<float>(num(c, argv[3]));
    const double t = num(c, argv[4]), tc = num(c, argv[5]);
    switch (m) {
      case 0: p->setValueAtTime(v, t); break;
      case 1: p->linearRampToValueAtTime(v, t); break;
      case 2: p->exponentialRampToValueAtTime(v, t); break;
      case 3: p->setTargetAtTime(v, t, tc); break;
      case 4: p->cancelScheduledValues(t); break;
    }
    return JS_UNDEFINED;
  }
  static JSValue fnParamSet(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    if (wa::Param* p = paramOf(h->node(c, argv[0]), str(c, argv[1]))) p->setValue(static_cast<float>(num(c, argv[2])));
    return JS_UNDEFINED;
  }
  static JSValue fnParamGet(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Param* p = paramOf(h->node(c, argv[0]), str(c, argv[1]));
    return JS_NewFloat64(c, p ? p->value() : 0);
  }
  static JSValue fnProp(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Node* n = h->node(c, argv[0]);
    const std::string k = str(c, argv[1]);
    using namespace wa;
    if (auto b = dynamic_cast<wa::Biquad*>(n)) {
      if (k == "type") {
        const std::string t = str(c, argv[2]);
        static const char* T[] = {"lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass"};
        for (int i = 0; i < 8; i++) if (t == T[i]) b->type = static_cast<wa::Biquad::Type>(i);
      }
    } else if (auto o = dynamic_cast<Oscillator*>(n)) {
      if (k == "type") {
        const std::string t = str(c, argv[2]);
        o->setType(t == "square" ? PeriodicWave::Square : t == "sawtooth" ? PeriodicWave::Sawtooth : t == "triangle" ? PeriodicWave::Triangle : PeriodicWave::Sine);
      } else if (k == "wave") {
        const int id = static_cast<int>(num(c, argv[2]));
        if (id >= 0 && id < static_cast<int>(h->waves_.size())) o->setPeriodicWave(h->waves_[id]);
      }
    } else if (auto s = dynamic_cast<WaveShaper*>(n)) {
      if (k == "oversample") { const std::string t = str(c, argv[2]); s->setOversample(t == "2x" ? WaveShaper::X2 : t == "4x" ? WaveShaper::X4 : WaveShaper::None); }
    } else if (auto bs = dynamic_cast<BufferSource*>(n)) {
      if (k == "loop") bs->loop = num(c, argv[2]) != 0;
      else if (k == "buffer") {
        const int id = static_cast<int>(num(c, argv[2]));
        if (id > 0 && id < static_cast<int>(h->buffers_.size())) bs->setBuffer(h->buffers_[id], h->bufferRates_[id]);
      }
    }
    return JS_UNDEFINED;
  }
  static JSValue fnCurve(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    auto* s = dynamic_cast<wa::WaveShaper*>(h->node(c, argv[0]));
    if (!s) return JS_UNDEFINED;
    size_t len = 0;
    uint8_t* p = JS_GetArrayBuffer(c, &len, argv[1]);
    std::vector<float> curve;
    if (p && len >= sizeof(float)) { curve.resize(len / sizeof(float)); std::memcpy(curve.data(), p, curve.size() * sizeof(float)); }
    s->setCurve(std::move(curve));
    return JS_UNDEFINED;
  }
  static JSValue fnBuffer(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    size_t len = 0;
    uint8_t* p = JS_GetArrayBuffer(c, &len, argv[0]);
    auto v = std::make_shared<std::vector<float>>(p ? len / sizeof(float) : 0);
    if (p) std::memcpy(v->data(), p, v->size() * sizeof(float));
    h->buffers_.push_back(v);
    h->bufferRates_.push_back(num(c, argv[1]));
    return JS_NewInt32(c, static_cast<int>(h->buffers_.size() - 1));
  }
  static JSValue fnStart(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    wa::Node* n = h->node(c, argv[0]);
    if (auto b = dynamic_cast<wa::BufferSource*>(n)) b->start(num(c, argv[1]), num(c, argv[2]));
    else if (auto s = dynamic_cast<wa::Source*>(n)) s->start(num(c, argv[1]));
    return JS_UNDEFINED;
  }
  static JSValue fnStop(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    if (auto s = dynamic_cast<wa::Source*>(h->node(c, argv[0]))) s->stop(num(c, argv[1]));
    return JS_UNDEFINED;
  }
  static JSValue fnWkParam(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    auto* w = dynamic_cast<WorkletNode*>(self(c)->node(c, argv[0]));
    if (!w) return JS_UNDEFINED;
    const std::string k = str(c, argv[1]);
    if (JS_IsString(argv[2])) { const std::string v = str(c, argv[2]); w->post([w, k, v] { w->param(k, v); }); }
    else { const double v = num(c, argv[2]); w->post([w, k, v] { w->param(k, v); }); }
    return JS_UNDEFINED;
  }
  static JSValue fnWkSnap(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    if (auto* w = dynamic_cast<WorkletNode*>(self(c)->node(c, argv[0]))) w->post([w] { w->snap(); });
    return JS_UNDEFINED;
  }
  static JSValue fnWkMsg(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    auto* w = dynamic_cast<WorkletNode*>(self(c)->node(c, argv[0]));
    if (!w) return JS_UNDEFINED;
    int32_t id = 0;
    JS_ToInt32(c, &id, argv[2]);
    const std::string t = str(c, argv[1]);
    const double a3 = num(c, argv[3]), a4 = num(c, argv[4]), a5 = num(c, argv[5]), a6 = num(c, argv[6]), a7 = num(c, argv[7]), a8 = num(c, argv[8]), a9 = num(c, argv[9]);
    w->post([=] { w->message(t, id, a3, a4, a5, a6, a7, a8, a9); });
    return JS_UNDEFINED;
  }
  static std::vector<float> floats(JSContext* c, JSValueConst v) {
    size_t len = 0;
    uint8_t* p = JS_GetArrayBuffer(c, &len, v);
    std::vector<float> f(p ? len / sizeof(float) : 0);
    if (p) std::memcpy(f.data(), p, f.size() * sizeof(float));
    return f;
  }
  /** createPeriodicWave(real, imag, {disableNormalization}) */
  static JSValue fnWave(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    WaJs* h = self(c);
    h->waves_.push_back(std::make_shared<wa::PeriodicWave>(h->g.ctx.sampleRate, floats(c, argv[0]), floats(c, argv[1]), JS_ToBool(c, argv[2]) != 0));
    return JS_NewInt32(c, static_cast<int>(h->waves_.size() - 1));
  }
  static JSValue fnWkPath(JSContext* c, JSValueConst, int, JSValueConst* argv) {
    auto* w = dynamic_cast<WorkletNode*>(self(c)->node(c, argv[0]));
    if (!w) return JS_UNDEFINED;
    size_t len = 0;
    uint8_t* p = JS_GetArrayBuffer(c, &len, argv[1]);
    std::vector<double> pts(p ? len / sizeof(double) : 0);
    if (p) std::memcpy(pts.data(), p, pts.size() * sizeof(double));
    w->post([w, pts] { w->path(pts); });
    return JS_UNDEFINED;
  }
  static JSValue fnHost(JSContext* c, JSValueConst, int, JSValueConst*) {
    WaJs* h = self(c);
    if (!h->host.playing) return JS_NULL;
    JSValue o = JS_NewObject(c);
    JS_SetPropertyStr(c, o, "playing", JS_TRUE);
    JS_SetPropertyStr(c, o, "ppq", JS_NewFloat64(c, h->host.ppq));
    JS_SetPropertyStr(c, o, "bpm", JS_NewFloat64(c, h->host.bpm));
    JS_SetPropertyStr(c, o, "t", JS_NewFloat64(c, h->g.ctx.currentTime()));
    return o;
  }
  static JSValue fnMidiOut(JSContext* c, JSValueConst, int argc, JSValueConst* argv) {
    WaJs* h = self(c);
    if (argc < 4 || h->midiOut.size() >= 1024) return JS_UNDEFINED;
    int32_t b0 = 0, b1 = 0, b2 = 0;
    double t = 0;
    JS_ToInt32(c, &b0, argv[0]);
    JS_ToInt32(c, &b1, argv[1]);
    JS_ToInt32(c, &b2, argv[2]);
    JS_ToFloat64(c, &t, argv[3]);
    h->midiOut.push_back({static_cast<uint8_t>(b0), static_cast<uint8_t>(b1 & 0x7f), static_cast<uint8_t>(b2 & 0x7f), t});
    return JS_UNDEFINED;
  }
  static JSValue fnLog(JSContext* c, JSValueConst, int argc, JSValueConst* argv) {
    for (int i = 0; i < argc; i++) std::fprintf(stderr, "%s%s", i ? " " : "", str(c, argv[i]).c_str());
    std::fprintf(stderr, "\n");
    return JS_UNDEFINED;
  }

  static JSValue fnMacroOut(JSContext* c, JSValueConst, int argc, JSValueConst* argv) {
    int32_t slot = -1;
    double value = 0;
    if (argc < 2 || JS_ToInt32(c, &slot, argv[0]) || JS_ToFloat64(c, &value, argv[1])
        || slot < 0 || slot >= 16 || !std::isfinite(value)) return JS_UNDEFINED;
    self(c)->macroOut[static_cast<size_t>(slot)] = std::clamp(value, 0.0, 1.0);
    return JS_UNDEFINED;
  }
  void installApi() {
    JSValue global = JS_GetGlobalObject(ctx_);
    JSValue wa = JS_NewObject(ctx_);
    auto fn = [&](const char* name, JSCFunction* f, int n) { JS_SetPropertyStr(ctx_, wa, name, JS_NewCFunction(ctx_, f, name, n)); };
    fn("time", fnTime, 0);
    fn("create", fnCreate, 3);
    fn("connect", fnConnect, 3);
    fn("connectParam", fnConnectParam, 3);
    fn("disconnect", fnDisconnect, 1);
    fn("param", fnParam, 6);
    fn("paramSet", fnParamSet, 3);
    fn("paramGet", fnParamGet, 2);
    fn("prop", fnProp, 3);
    fn("curve", fnCurve, 2);
    fn("buffer", fnBuffer, 2);
    fn("start", fnStart, 3);
    fn("stop", fnStop, 2);
    fn("wkParam", fnWkParam, 3);
    fn("wkSnap", fnWkSnap, 1);
    fn("wkMsg", fnWkMsg, 10);
    fn("wkPath", fnWkPath, 2);
    fn("wave", fnWave, 3);
    fn("host", fnHost, 0);
    fn("midiOut", fnMidiOut, 4);
    fn("macroOut", fnMacroOut, 2);
    JS_SetPropertyStr(ctx_, wa, "sampleRate", JS_NewFloat64(ctx_, g.ctx.sampleRate));
    JS_SetPropertyStr(ctx_, global, "__wa", wa);
    JSValue console = JS_NewObject(ctx_);
    JS_SetPropertyStr(ctx_, console, "log", JS_NewCFunction(ctx_, fnLog, "log", 1));
    JS_SetPropertyStr(ctx_, console, "warn", JS_NewCFunction(ctx_, fnLog, "warn", 1));
    JS_SetPropertyStr(ctx_, global, "console", console);
    JS_FreeValue(ctx_, global);
  }
};

}  // namespace sy1
