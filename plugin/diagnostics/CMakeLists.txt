cmake_minimum_required(VERSION 3.22)
project(SY1AuditReference VERSION 0.1.0 LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT EXISTS "${JUCE_DIR}/modules/juce_core/juce_core.h")
  message(FATAL_ERROR "Pinned local JUCE required")
endif()
add_subdirectory("${JUCE_DIR}" juce)
juce_add_plugin(SY1AuditReference COMPANY_NAME "Audiovido" BUNDLE_ID com.audiovido.sy1auditreference
  PLUGIN_MANUFACTURER_CODE Avdo PLUGIN_CODE SyAr PRODUCT_NAME "SY-1 Audit MIDI Reference"
  IS_SYNTH TRUE NEEDS_MIDI_INPUT TRUE NEEDS_MIDI_OUTPUT TRUE IS_MIDI_EFFECT FALSE
  VST3_CATEGORIES Instrument Synth FORMATS VST3 COPY_PLUGIN_AFTER_BUILD FALSE)
target_sources(SY1AuditReference PRIVATE ReferenceProcessor.cpp)
target_compile_definitions(SY1AuditReference PUBLIC JUCE_USE_CURL=0 JUCE_WEB_BROWSER=0 JUCE_VST3_CAN_REPLACE_VST2=0)
target_link_libraries(SY1AuditReference PRIVATE juce::juce_audio_processors PUBLIC juce::juce_recommended_config_flags)
