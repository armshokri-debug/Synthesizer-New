#include "PluginEditor.h"

#include <BinaryData.h>

static std::string resourceByFile(const juce::String& file, int& size) {
  for (int i = 0; i < BinaryData::namedResourceListSize; i++) {
    if (file == BinaryData::getNamedResourceOriginalFilename(BinaryData::namedResourceList[i])) {
      const char* d = BinaryData::getNamedResource(BinaryData::namedResourceList[i], size);
      return d ? std::string(d, static_cast<size_t>(size)) : std::string();
    }
  }
  size = 0;
  return {};
}

static juce::String mimeFor(const juce::String& f) {
  const auto ext = f.fromLastOccurrenceOf(".", false, false).toLowerCase();
  if (ext == "html") return "text/html; charset=utf-8";
  if (ext == "js" || ext == "mjs") return "text/javascript; charset=utf-8";
  if (ext == "css") return "text/css; charset=utf-8";
  if (ext == "svg") return "image/svg+xml";
  if (ext == "png") return "image/png";
  if (ext == "jpg" || ext == "jpeg") return "image/jpeg";
  if (ext == "json") return "application/json; charset=utf-8";
  if (ext == "woff2") return "font/woff2";
  return "application/octet-stream";
}

SY1Editor::SY1Editor(SY1Processor& p) : AudioProcessorEditor(&p), proc_(p) {
  setResizable(true, true);
  setResizeLimits(720, 480, 2400, 1600);
  setSize(1180, 780);
  proc_.takeOutgoing();  // calls made while the window was closed are already in the state it starts from
  build();
  #if JUCE_MAC
  diagnosticFile_=juce::File::getSpecialLocation(juce::File::userHomeDirectory).getChildFile("Library/Logs/SY-1").getChildFile("host-"+juce::Uuid().toString()+".txt");
  #endif
  startTimerHz(20); // display clock only; audio/MIDI timing is independent
}

SY1Editor::~SY1Editor() {
  stopTimer();
  proc_.releaseEditorKeys();
  #if JUCE_MAC
  if(diagnosticFile_.getParentDirectory().createDirectory())diagnosticFile_.replaceWithText(proc_.diagnosticSummary()+"\n");
  #endif
  studioExport_.reset();
  for (int i = 0; i < 16; i++) proc_.macroGesture(i, false);
}

std::optional<juce::WebBrowserComponent::Resource> SY1Editor::serve(const juce::String& url) {
  // UI files are stored flat (vite names are unique): serve by file name
  juce::String file = url.upToFirstOccurrenceOf("?", false, false).fromLastOccurrenceOf("/", false, false);
  if (file.isEmpty() || file == "index.html") file = "ui-index.html";
  int size = 0;
  const std::string data = resourceByFile(file, size);
  if (!size) return std::nullopt;
  std::vector<std::byte> bytes(data.size());
  std::memcpy(bytes.data(), data.data(), data.size());
  return juce::WebBrowserComponent::Resource{std::move(bytes), mimeFor(file)};
}

juce::String SY1Editor::userScript() {
  int size = 0;
  const std::string shim = resourceByFile("wa-shim.js", size);
  const std::string state = proc_.currentState();
  juce::String s;
  s << "window.__SY1_UI = true; window.__SY1_RATE = " << juce::String(proc_.engineRate() > 0 ? proc_.engineRate() : 48000.0) << ";\n";
  // the window starts from the plugin's saved state, in its own memory (never the WebView's storage)
  s << "(function () { let seed = {}; try { seed = JSON.parse(" << juce::JSON::toString(juce::var(juce::String::fromUTF8(state.empty() ? "{}" : state.c_str())))
    << "); } catch (e) {}\n"
       "  const m = new Map(Object.entries(seed));\n"
       "  // settings only the window keeps (open page, favourites) are stored in the plugin's state too\n"
       "  const uiOnly = (k) => /^sy1\\.m\\.[^.]+\\.(page|favs)$/.test(k);\n"
       "  const ls = { getItem: (k) => (m.has(k) ? m.get(k) : null),\n"
       "    setItem: (k, v) => { v = String(v); m.set(k, v); if (uiOnly(k) && window.__SY1_PLUGIN__) window.__SY1_PLUGIN__.send('uiStore', [k, v]); },\n"
       "    removeItem: (k) => { m.delete(k); },\n"
       "    clear: () => m.clear(), key: (i) => Array.from(m.keys())[i] ?? null, get length() { return m.size; } };\n"
       "  try { Object.defineProperty(window, 'localStorage', { configurable: true, get: () => ls }); } catch (e) {}\n"
       "})();\n";
  s << juce::String::fromUTF8(shim.c_str(), static_cast<int>(shim.size())) << "\n";
  // The editable Studio document is a separate snapshot from legacy engine
  // storage. Do not automatically start playback or activate the Studio UI.
  const auto project=proc_.currentStudioProject();
  s << "window.__SY1_NATIVE_STUDIO_PROJECT__ = JSON.parse("
    << juce::JSON::toString(juce::var(juce::String::fromUTF8(project.c_str()))) << ");\n";
  s << "window.__SY1_KEYBOARD_RECORDING__ = " << juce::JSON::toString(proc_.keyboardRecordingState(),true) << ";\n";
  s << "window.__SY1_SCOPE = new Float32Array(512);\n"
       "window.__SY1_PLUGIN__ = { onCall: null, send(name, args, requestId) { const b = window.__JUCE__ && window.__JUCE__.backend; if (!b) return false; b.emitEvent('sy1call', { name, args: JSON.stringify(args), requestId }); return true; } };\n"
       "(function hook() { const b = window.__JUCE__ && window.__JUCE__.backend; if (!b) { setTimeout(hook, 20); return; }\n"
       "  const updateKeyboardRecording = (state) => { if (!state || JSON.stringify(state) === JSON.stringify(window.__SY1_KEYBOARD_RECORDING__)) return; window.__SY1_KEYBOARD_RECORDING__ = state; window.dispatchEvent(new Event('sy1-keyboard-recording')); };\n"
       "  b.addEventListener('sy1-keyboard-recording', updateKeyboardRecording);\n"
       "  b.addEventListener('sy1-studio-command', (e) => window.dispatchEvent(new CustomEvent('sy1-studio-command', {detail:e})));\n"
       "  b.addEventListener('sy1-studio-offline-export', (e) => window.dispatchEvent(new CustomEvent('sy1-studio-offline-export', {detail:e})));\n"
       "  b.addEventListener('sy1-studio-wav-export', (e) => window.dispatchEvent(new CustomEvent('sy1-studio-wav-export', {detail:e})));\n"
       "  b.addEventListener('sy1', (e) => { if (e.scope) window.__SY1_SCOPE = e.scope;\n"
       "    const p = window.__SY1_PLUGIN__; if (p.onCalls) p.onCalls(e.calls || []);\n"
       "    else for (const c of e.calls || []) { try { if (p.onCall) p.onCall(c.name, JSON.parse(c.args)); } catch (x) {} }\n"
       "    try { if (e.host && p.onHost) p.onHost(e.host); } catch (x) {}\n"
       "    if (e.keyboardRecording) updateKeyboardRecording(e.keyboardRecording);\n"
       "    if (e.recording) window.dispatchEvent(new CustomEvent('sy1-studio-recording', {detail:e.recording}));\n"
       "    window.dispatchEvent(new Event('sy1-frame')); });\n"
       "})();\n";
  return s;
}

void SY1Editor::build() {
  revision_ = proc_.editorRevision();
  keyboardRecordingRevision_=proc_.keyboardRecordingRevision();
  studioSubscribed_=false;nextReceiptPush_=0;
  auto options = juce::WebBrowserComponent::Options{}
                     .withBackend(juce::WebBrowserComponent::Options::Backend::webview2)
                     .withWinWebView2Options(juce::WebBrowserComponent::Options::WinWebView2{}.withUserDataFolder(
                         juce::File::getSpecialLocation(juce::File::tempDirectory).getChildFile("SY-1-webview")))
                     .withKeepPageLoadedWhenBrowserIsHidden()
                     .withNativeIntegrationEnabled()
                     .withUserScript(userScript())
                     .withResourceProvider([this](const juce::String& url) { return serve(url); })
                     .withEventListener("sy1call", [this](const juce::var& v) {
                       const juce::String name = v.getProperty("name", {}).toString();
                       const juce::String args = v.getProperty("args", "[]").toString();
                       if(name=="setKeyboardRecording") {
                         const auto a=juce::JSON::parse(args);
                         if(a.isArray()&&a.size()==1&&a[0].isBool()) {
                           const auto state=proc_.setKeyboardRecording(bool(a[0]));
                           if(web_)web_->emitEventIfBrowserIsVisible("sy1-keyboard-recording",state);
                         }
                         return;
                       }
                       if (name == "nativeStudioSubscribe") { studioSubscribed_=true; return; }
                       if (name == "nativeStudioAck") {
                         (void)proc_.postStudioCommand(name.toStdString(),args.toStdString());
                         return;
                       }
                       if (name == "nativeStudioOfflineExport") {
                         auto request=juce::JSON::parse(args);
                         auto payload=request.getProperty("project",{});
                         const auto stems=request.getProperty("stems",{});
                         const auto rate=proc_.engineRate();
                         juce::String error;
                         if(studioExport_)error="An offline export is already running";
                         else if(args.getNumBytesAsUTF8()>sy1::product::maxStudioSessionBytes||!stems.isBool()||!payload.isObject()||rate<8000||rate>384000)error="Invalid native export request";
                         else try{studioExport_=std::make_unique<sy1::product::StudioOfflineJob>(juce::JSON::toString(payload,true),bool(stems),unsigned(rate));}catch(...){error="Could not start offline render";}
                         if(error.isNotEmpty()){
                           auto* response=new juce::DynamicObject();response->setProperty("ok",false);response->setProperty("error",error);
                           juce::var result(response);if(web_)web_->emitEventIfBrowserIsVisible("sy1-studio-offline-export",result);
                         }
                         return;
                       }
                       if (name=="nativeStudioPad") { proc_.post(name.toStdString(),args.toStdString());return; }
                       if (name.startsWith("nativeStudio")) {
                         const auto error=proc_.postStudioCommand(name.toStdString(),args.toStdString());
                         auto* response=new juce::DynamicObject();
                         response->setProperty("name",name);
                         response->setProperty("requestId",v.getProperty("requestId",{}));
                         response->setProperty("ok",error.isEmpty());
                         response->setProperty("error",error);
                         if(web_)web_->emitEventIfBrowserIsVisible("sy1-studio-command",juce::var(response));
                         else { juce::var discarded(response); }
                         return;
                       }
                       if (name == "revealStudioLiveWav") {
                         const auto a=juce::JSON::parse(args);
                         const auto path=a.isArray()&&a.size()==1?proc_.revealStudioLiveWav(static_cast<uint64_t>(static_cast<juce::int64>(a[0]))):juce::String{};
                         auto* response=new juce::DynamicObject();response->setProperty("path",path);
                         juce::var result(response);if(web_)web_->emitEventIfBrowserIsVisible("sy1-studio-wav-export",result);
                         return;
                       }
                       if (name == "saveStudioWav") {
                         const auto path=saveFile(args);
                         auto* response=new juce::DynamicObject();response->setProperty("path",path);
                         juce::var result(response);if(web_)web_->emitEventIfBrowserIsVisible("sy1-studio-wav-export",result);
                         return;
                       }
                       if (name == "saveFile") { saveFile(args); return; }
                       if (name == "dragFile") { saveFile(args, true); return; }
                       if (name == "macroValue" || name == "macroGesture") {
                         const auto a = juce::JSON::parse(args);
                         if (!a.isArray() || a.size() != 2) return;
                         if (name == "macroValue") proc_.setMacroFromUi(static_cast<int>(a[0]), static_cast<float>(a[1]));
                         else proc_.macroGesture(static_cast<int>(a[0]), a[1].toString() == "begin");
                         return;
                       }
                       if (name.isNotEmpty()) proc_.post(name.toStdString(), args.toStdString());
                     });
  web_ = std::make_unique<juce::WebBrowserComponent>(options);
  addAndMakeVisible(*web_);
  web_->goToURL(juce::WebBrowserComponent::getResourceProviderRoot());
  resized();
}

/** A file from the window (the drum pattern as MIDI): written to Music/SY-1 and shown in
 *  Finder / Explorer, from where it is dragged into the DAW. args = [fileName, base64]. */
juce::String SY1Editor::saveFile(const juce::String& argsJson, bool drag) {
  const juce::var a = juce::JSON::parse(argsJson);
  if (!a.isArray() || a.size() < 2) return {};
  juce::String fileName = juce::File::createLegalFileName(a[0].toString());
  if (fileName.isEmpty()) fileName = "SY-1.mid";
  juce::MemoryOutputStream bytes;
  if (!juce::Base64::convertFromBase64(bytes, a[1].toString()) || bytes.getDataSize() == 0) return {};
  const juce::File dir = juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("SY-1");
  if (!dir.createDirectory()) return {};
  const juce::File f = dir.getNonexistentChildFile(juce::File(dir.getChildFile(fileName)).getFileNameWithoutExtension(),
                                                   juce::File(fileName).getFileExtension(), false);
  if (!f.replaceWithData(bytes.getData(), bytes.getDataSize())) {
    juce::AlertWindow::showMessageBoxAsync(juce::MessageBoxIconType::WarningIcon, "SY-1 file export", "Could not write " + f.getFullPathName());
    return {};
  }
  if (drag && juce::DragAndDropContainer::performExternalDragDropOfFiles({f.getFullPathName()}, false, this)) return f.getFullPathName();
  f.revealToUser();
  return f.getFullPathName();
}

void SY1Editor::reloadUi() {
  removeChildComponent(web_.get());
  web_.reset();
  build();
}

void SY1Editor::timerCallback() {
  if (!web_) return;
  if (!isShowing() || !web_->isVisible()) {
    if(keyboardWasVisible_)proc_.releaseKeyboardRecordingNotes();
    keyboardWasVisible_=false;
    return;
  }
  keyboardWasVisible_=true;
  // A temporary hide must retain the pending MIDI take. Atomic macro updates
  // are read on the next visible tick; a real host state restore reloads the UI.
  if (revision_ != proc_.editorRevision()) {
    reloadUi();
    return;
  }
  if(studioExport_&&studioExport_->done()){
    const auto result=studioExport_->result();studioExport_.reset();
    web_->emitEventIfBrowserIsVisible("sy1-studio-offline-export",result);
    if(bool(result.getProperty("ok",false)))juce::File(result.getProperty("path",{}).toString()).revealToUser();
  }
  auto calls = proc_.takeOutgoing();
  const auto scope = proc_.takeScope();
  auto* obj = new juce::DynamicObject();
  juce::Array<juce::var> cs;
  for (auto& c : calls) {
    auto* o = new juce::DynamicObject();
    o->setProperty("name", juce::String(c.first));
    o->setProperty("args", juce::String(c.second));
    cs.add(juce::var(o));
  }
  obj->setProperty("calls", cs);
  juce::Array<juce::var> sc;
  for (const float sample : scope) sc.add(sample);
  obj->setProperty("scope", sc);
  auto* host = new juce::DynamicObject();
  host->setProperty("bpm", proc_.hostBpmForUi());
  host->setProperty("playing", proc_.hostPlayingForUi());
  obj->setProperty("host", juce::var(host));
  const auto keyboardRevision=proc_.keyboardRecordingRevision();
  if(keyboardRevision!=keyboardRecordingRevision_) {
    keyboardRecordingRevision_=keyboardRevision;
    obj->setProperty("keyboardRecording",proc_.keyboardRecordingState());
  }
  if(studioSubscribed_) {
    const auto now=juce::Time::getMillisecondCounterHiRes();
    const auto recording=proc_.studioRecordingSnapshot(now>=nextReceiptPush_);
    if(recording.getProperty("receipt",{}).isObject())nextReceiptPush_=now+250;
    obj->setProperty("recording",recording);
  }
  web_->emitEventIfBrowserIsVisible("sy1", juce::var(obj));
}

void SY1Editor::paint(juce::Graphics& g) {
  g.fillAll(juce::Colour(0xff121316));
  if (proc_.engineError().isNotEmpty()) {
    g.setColour(juce::Colours::orange);
    g.drawFittedText("SY-1 engine error: " + proc_.engineError(), getLocalBounds().reduced(20), juce::Justification::centred, 8);
  }
}

void SY1Editor::resized() {
  if (web_) web_->setBounds(getLocalBounds());
}
