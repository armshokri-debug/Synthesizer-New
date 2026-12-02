# Copy the pinned JUCE sources before applying private VST3 hooks.
# Production can opt into queue forwarding without the development-specific shortcuts.
function(sy1_stage_native_vst3_bridge source destination)
  set(rel "modules/juce_audio_plugin_client/juce_audio_plugin_client_VST3.cpp")
  file(READ "${source}/${rel}" content)
  set(anchor "namespace juce\n{")
  string(FIND "${content}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE wrapper namespace; refusing to patch")
  endif()
  string(REPLACE "${anchor}" "#ifdef SY1_NATIVE_VST3_BRIDGE_HEADER\n#include SY1_NATIVE_VST3_BRIDGE_HEADER\n#endif\n\n${anchor}" content "${content}")
  set(anchor "        midiBuffer.clear();\n\n        if (data.inputParameterChanges != nullptr)\n            processParameterChanges (*data.inputParameterChanges);")
  string(FIND "${content}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE VST3 processing path; refusing to patch")
  endif()
  string(REPLACE "${anchor}" "#ifdef SY1_NATIVE_VST3_BRIDGE_HEADER\n        sy1::rebuild::Vst3BlockScope sy1NativeBlock ({ pluginInstance, data.inputParameterChanges, comPluginInstance.get(),\n            +[] (void* context, Vst::ParamID id) noexcept -> AudioProcessorParameter*\n            { return static_cast<JuceAudioProcessor*> (context)->getParamForVSTParamID (id); }, data.outputEvents,\n#if JucePlugin_ProducesMidiOutput\n            isMidiOutputBusEnabled.load()\n#else\n            false\n#endif\n        });\n#endif\n${anchor}" content "${content}")
  set(anchor "            const ScopedLock sl (pluginInstance->getCallbackLock());")
  string(FIND "${content}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE VST3 audio callback lock; refusing to patch")
  endif()
  # This headless processor publishes its state through lock-free atomics.
  # Keep the wrapper's separate FL Studio lifecycle guard in place.
  string(REPLACE "${anchor}" "#if !defined(SY1_NATIVE_VST3_BRIDGE_HEADER) || defined(SY1_VST3_FORWARD_ONLY)\n${anchor}\n#endif" content "${content}")

  set(anchor "                    if (auto* param = comPluginInstance->getParamForVSTParamID (vstParamID))\n                        setValueAndNotifyIfChanged (*param, (float) change->value);")
  string(FIND "${content}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE VST3 parameter callback; refusing to patch")
  endif()
  # Avoid the synchronous listener mutex on the audio thread. The controller
  # already receives host edits. Only the audio-side atomic scalar is needed.
  string(REPLACE "${anchor}" "#if defined(SY1_NATIVE_VST3_BRIDGE_HEADER) && !defined(SY1_VST3_FORWARD_ONLY)\n                    if (std::isfinite (change->value) && change->value >= 0 && change->value <= 1)\n                        if (auto* param = comPluginInstance->getParamForVSTParamID (vstParamID))\n                            param->setValue ((float) change->value);\n#else\n${anchor}\n#endif" content "${content}")

  set(anchor "        midiBuffer.ensureSize (2048);")
  string(FIND "${content}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE VST3 MIDI buffer initialization; refusing to patch")
  endif()
  # 4,096 short events need at most 36,864 bytes in JUCE's MIDI buffer.
  string(REPLACE "${anchor}" "#if defined(SY1_NATIVE_VST3_BRIDGE_HEADER) && !defined(SY1_VST3_FORWARD_ONLY)\n        midiBuffer.ensureSize (65536);\n#else\n${anchor}\n#endif" content "${content}")

  set(anchor "        midiBuffer.clear();\n\n        if (data.inputParameterChanges != nullptr)")
  # Match the pristine process body before the borrowed queue view inserted above.
  set(bounds [=[
#if defined(SY1_NATIVE_VST3_BRIDGE_HEADER) && !defined(SY1_VST3_FORWARD_ONLY)
        int remainingEvents = 4096;
        if (auto* input = data.inputEvents)
        {
            const auto count = input->getEventCount();
            if (count < 0 || count > remainingEvents)
                return kResultFalse;
            remainingEvents -= count;
        }
        if (auto* changes = data.inputParameterChanges)
        {
            const auto queues = changes->getParameterCount();
            if (queues < 0 || queues > 256)
                return kResultFalse;
            for (int i = 0; i < queues; ++i)
                if (auto* queue = changes->getParameterData (i))
                {
                    const auto points = queue->getPointCount();
                    if (points < 0 || points > remainingEvents)
                        return kResultFalse;
                    remainingEvents -= points;
                }
        }
#endif

]=])
  string(FIND "${content}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE VST3 event-buffer boundary; refusing to patch")
  endif()
  string(REPLACE "${anchor}" "${bounds}${anchor}" content "${content}")

  # The development core only consumes short MIDI. Its former translation
  # path discarded SysEx after constructing a heap-backed JUCE message.
  set(common_rel "modules/juce_audio_processors_headless/format_types/juce_VST3Common.h")
  file(READ "${source}/${common_rel}" common)
  set(anchor "            if (const auto message = toMidiMessage (e))")
  string(FIND "${common}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE VST3 MIDI conversion; refusing to patch")
  endif()
  string(REPLACE "${anchor}" "#if defined(SY1_NATIVE_VST3_BRIDGE_HEADER) && !defined(SY1_VST3_FORWARD_ONLY)\n            if (e.type == Steinberg::Vst::Event::kDataEvent)\n                continue;\n#endif\n${anchor}" common "${common}")

  set(processor_rel "modules/juce_audio_processors_headless/processors/juce_AudioProcessor.h")
  file(READ "${source}/${processor_rel}" processor)
  set(anchor "    bool suspended = false;")
  string(FIND "${processor}" "${anchor}" first)
  if(first EQUAL -1)
    message(FATAL_ERROR "Unexpected JUCE suspend flag; refusing to patch")
  endif()
  string(REPLACE "${anchor}" "    std::atomic<bool> suspended { false };" processor "${processor}")
  file(MAKE_DIRECTORY "${destination}")
  file(COPY "${source}/" DESTINATION "${destination}")
  file(WRITE "${destination}/${rel}" "${content}")
  file(WRITE "${destination}/${processor_rel}" "${processor}")
  file(WRITE "${destination}/${common_rel}" "${common}")
endfunction()
