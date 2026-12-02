# SY-1 plugin (AU / VST3 / Standalone) — JUCE 8.
#   ./prepare.sh                        # bundles the engine and the web UI into resources/
#   cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build --config Release
cmake_minimum_required(VERSION 3.22)
project(SY1 VERSION 0.1.0 LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
option(SY1_SHORT_RENDER_QUANTUM "Build the 32-frame candidate for DSP parity testing" OFF)
if(SY1_SHORT_RENDER_QUANTUM)
  # Only project sources include the DSP headers. Keep JUCE modules reusable.
  set_property(SOURCE Source/PluginProcessor.cpp Source/PluginEditor.cpp tests/host_test.cpp
               APPEND PROPERTY COMPILE_DEFINITIONS SY1_SHORT_RENDER_QUANTUM=1)
endif()

set(JUCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../third_party/JUCE" CACHE PATH
    "Local JUCE 8.0.15 source directory")
if(NOT EXISTS "${JUCE_DIR}/CMakeLists.txt" OR
   NOT EXISTS "${JUCE_DIR}/modules/juce_audio_processors_headless/juce_audio_processors_headless.h")
  message(FATAL_ERROR "JUCE 8.0.15 is required locally. Pass -DJUCE_DIR=/path/to/JUCE or stage it in third_party/JUCE.")
endif()
file(STRINGS "${JUCE_DIR}/modules/juce_core/juce_core.h" SY1_JUCE_VERSION_LINE
     REGEX "^ *version: *8[.]0[.]15[ \t\r]*$")
if(NOT SY1_JUCE_VERSION_LINE)
  message(FATAL_ERROR "The local JUCE directory must contain version 8.0.15.")
endif()
option(SY1_NATIVE_DEVELOPMENT "Build the independent compiled DSP development VST3" OFF)
option(SY1_NATIVE_VST3_QUEUE_BRIDGE "Enable experimental host point forwarding in the development VST3" OFF)
option(SY1_PRODUCT_VST3_QUEUE_BRIDGE "Forward host automation points to the original SY-1 product processor" ON)
if((SY1_NATIVE_DEVELOPMENT AND SY1_NATIVE_VST3_QUEUE_BRIDGE) OR
   (NOT SY1_NATIVE_DEVELOPMENT AND SY1_PRODUCT_VST3_QUEUE_BRIDGE))
  include(cmake/StageNativeVst3Bridge.cmake)
  set(SY1_JUCE_OVERLAY "${CMAKE_CURRENT_BINARY_DIR}/sy1-juce-overlay")
  sy1_stage_native_vst3_bridge("${JUCE_DIR}" "${SY1_JUCE_OVERLAY}")
  set(JUCE_DIR "${SY1_JUCE_OVERLAY}")
endif()
add_subdirectory("${JUCE_DIR}" juce)

if(SY1_NATIVE_DEVELOPMENT)
  option(SY1_NATIVE_RTSAN "Instrument native development playback with Clang RealtimeSanitizer" OFF)
  if(SY1_NATIVE_RTSAN)
    include(CheckCXXSourceCompiles)
    set(CMAKE_REQUIRED_FLAGS "-fsanitize=realtime -Werror=unknown-attributes")
    check_cxx_source_compiles("void render() [[clang::nonblocking]] {} int main() { render(); }" SY1_HAS_RTSAN)
    unset(CMAKE_REQUIRED_FLAGS)
    if(NOT SY1_HAS_RTSAN)
      message(FATAL_ERROR "SY1_NATIVE_RTSAN requires Clang and the RealtimeSanitizer runtime")
    endif()
    add_compile_options(-fsanitize=realtime)
    add_link_options(-fsanitize=realtime)
    add_compile_definitions(SY1_NATIVE_RTSAN=1)
  endif()
  juce_add_plugin(SY1NativeDevelopment
    COMPANY_NAME "Audiovido"
    BUNDLE_ID com.audiovido.sy1nativedev
    PLUGIN_MANUFACTURER_CODE Avdo
    PLUGIN_CODE SyNd
    PRODUCT_NAME "SY-1 Native Development"
    IS_SYNTH TRUE
    NEEDS_MIDI_INPUT TRUE
    FORMATS VST3
    COPY_PLUGIN_AFTER_BUILD FALSE)
  target_sources(SY1NativeDevelopment PRIVATE Rebuild/Processor.cpp)
  if(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    target_compile_definitions(SY1NativeDevelopment PUBLIC
      SY1_NATIVE_VST3_QUEUE_BRIDGE=1
      SY1_NATIVE_VST3_BRIDGE_HEADER="${CMAKE_CURRENT_SOURCE_DIR}/../native/rebuild/vst3_block_scope.hpp")
    target_include_directories(SY1NativeDevelopment PUBLIC
      "${JUCE_DIR}/modules/juce_audio_processors_headless/format_types/VST3_SDK")
  endif()
  target_compile_definitions(SY1NativeDevelopment PUBLIC
    JUCE_USE_CURL=0 JUCE_WEB_BROWSER=0 JUCE_VST3_CAN_REPLACE_VST2=0)
  target_link_libraries(SY1NativeDevelopment PRIVATE juce::juce_audio_processors_headless
    PUBLIC juce::juce_recommended_config_flags)
  if(NOT MSVC)
    target_compile_options(SY1NativeDevelopment PRIVATE -ffp-contract=off)
  endif()
  if(SY1_TESTS AND SY1_NATIVE_VST3_QUEUE_BRIDGE)
    enable_testing()
    add_executable(SY1DevelopmentProcessorTest tests/development_processor_test.cpp)
    target_link_libraries(SY1DevelopmentProcessorTest PRIVATE SY1NativeDevelopment juce::juce_audio_processors_headless)
    if(MSVC)
      target_compile_options(SY1DevelopmentProcessorTest PRIVATE /UNDEBUG)
    else()
      target_compile_options(SY1DevelopmentProcessorTest PRIVATE -UNDEBUG)
    endif()
    add_test(NAME development-processor-state COMMAND SY1DevelopmentProcessorTest)
  endif()
  return()
endif()

option(SY1_TESTS_HEADLESS "Build the original product VST3 without a WebView for host testing" OFF)
set(SY1_HAS_WEBVIEW TRUE)
if(SY1_TESTS_HEADLESS)
  set(SY1_HAS_WEBVIEW FALSE)
endif()
set(FORMATS VST3 Standalone)
if(APPLE)
  list(APPEND FORMATS AU)
endif()

# A/B test identities are deliberately different. Default release identity is unchanged.
set(SY1_DIAGNOSTIC_VARIANT "" CACHE STRING "Isolated experiment: stock or optimized")
set(SY1_PRODUCT_NAME "SY-1")
set(SY1_PRODUCT_CODE Sy1x)
set(SY1_PRODUCT_BUNDLE com.audiovido.sy1)
if(SY1_DIAGNOSTIC_VARIANT STREQUAL "stock")
  if(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
    message(FATAL_ERROR "Stock experiment requires unmodified JUCE")
  endif()
  set(SY1_PRODUCT_NAME "SY-1 Audit Stock")
  set(SY1_PRODUCT_CODE SyAs)
  set(SY1_PRODUCT_BUNDLE com.audiovido.sy1auditstock)
elseif(SY1_DIAGNOSTIC_VARIANT STREQUAL "optimized")
  if(NOT SY1_PRODUCT_VST3_QUEUE_BRIDGE)
    message(FATAL_ERROR "Optimized experiment requires the queue bridge")
  endif()
  set(SY1_PRODUCT_NAME "SY-1 Audit Optimized")
  set(SY1_PRODUCT_CODE SyAo)
  set(SY1_PRODUCT_BUNDLE com.audiovido.sy1auditoptimized)
elseif(NOT SY1_DIAGNOSTIC_VARIANT STREQUAL "")
  message(FATAL_ERROR "Unknown diagnostic variant")
endif()
if(NOT SY1_DIAGNOSTIC_VARIANT STREQUAL "")
  set(FORMATS VST3)
endif()
juce_add_plugin(SY1
  COMPANY_NAME "Audiovido"
  BUNDLE_ID ${SY1_PRODUCT_BUNDLE}
  PLUGIN_MANUFACTURER_CODE Avdo
  PLUGIN_CODE ${SY1_PRODUCT_CODE}
  PRODUCT_NAME "${SY1_PRODUCT_NAME}"
  IS_SYNTH TRUE
  NEEDS_MIDI_INPUT TRUE
  NEEDS_MIDI_OUTPUT TRUE
  IS_MIDI_EFFECT FALSE
  NEEDS_WEB_BROWSER ${SY1_HAS_WEBVIEW}
  NEEDS_WEBVIEW2 ${SY1_HAS_WEBVIEW}
  AU_MAIN_TYPE kAudioUnitType_MusicDevice
  VST3_CATEGORIES Instrument Synth
  COPY_PLUGIN_AFTER_BUILD FALSE
  FORMATS ${FORMATS})

file(GLOB_RECURSE SY1_RESOURCES CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/resources/*)
if(NOT SY1_RESOURCES)
  message(FATAL_ERROR "resources/ is empty: run plugin/prepare.sh first")
endif()
juce_add_binary_data(SY1Resources SOURCES ${SY1_RESOURCES})

set(QJS ${CMAKE_CURRENT_SOURCE_DIR}/../native/third_party/quickjs)
add_library(quickjs STATIC ${QJS}/quickjs.c ${QJS}/libregexp.c ${QJS}/libunicode.c ${QJS}/dtoa.c)
target_include_directories(quickjs PUBLIC ${QJS})
set_target_properties(quickjs PROPERTIES POSITION_INDEPENDENT_CODE ON C_STANDARD 11)
if(MSVC)
  target_compile_options(quickjs PRIVATE /w)
else()
  target_compile_options(quickjs PRIVATE -w -O2)
endif()

target_sources(SY1 PRIVATE Source/PluginProcessor.cpp Source/NativeProductState.cpp)
if(NOT SY1_DIAGNOSTIC_VARIANT STREQUAL "")
  target_compile_definitions(SY1 PRIVATE SY1_DIAGNOSTIC_PRODUCT_NAME="${SY1_PRODUCT_NAME}")
endif()
if(SY1_TESTS_HEADLESS)
  target_compile_definitions(SY1 PRIVATE SY1_HEADLESS_TEST=1)
else()
  target_sources(SY1 PRIVATE Source/PluginEditor.cpp)
endif()
target_include_directories(SY1 PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../native)
target_compile_definitions(SY1 PUBLIC
  JUCE_WEB_BROWSER=$<BOOL:${SY1_HAS_WEBVIEW}>
  JUCE_USE_CURL=0
  JUCE_VST3_CAN_REPLACE_VST2=0
  JUCE_DISPLAY_SPLASH_SCREEN=0
  $<$<PLATFORM_ID:Windows>:JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1>)
if(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
  target_compile_definitions(SY1 PUBLIC SY1_PRODUCT_VST3_QUEUE_BRIDGE=1
    SY1_NATIVE_VST3_BRIDGE_HEADER="${CMAKE_CURRENT_SOURCE_DIR}/../native/rebuild/vst3_block_scope.hpp")
  target_include_directories(SY1 PUBLIC "${JUCE_DIR}/modules/juce_audio_processors_headless/format_types/VST3_SDK")
endif()
# no fused multiply-add: the engine computes like the browser's JavaScript (same results on Apple Silicon)
if(NOT MSVC)
  target_compile_options(SY1 PRIVATE -ffp-contract=off)
endif()
target_link_libraries(SY1 PRIVATE SY1Resources quickjs
  juce::juce_audio_utils juce::juce_gui_extra
  PUBLIC juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)
if(NOT SY1_TESTS_HEADLESS)
  target_link_libraries(SY1 PUBLIC juce::juce_recommended_lto_flags)
endif()

# Host simulation test (not part of the plugin): cmake -DSY1_TESTS=ON
if(SY1_TESTS)
  enable_testing()
  find_package(Threads REQUIRED)
  add_executable(SY1UiEventsTest ../native/tests/ui_events.cpp)
  target_link_libraries(SY1UiEventsTest PRIVATE Threads::Threads)
  if(MSVC)
    target_compile_options(SY1UiEventsTest PRIVATE /UNDEBUG)
  else()
    target_compile_options(SY1UiEventsTest PRIVATE -UNDEBUG)
  endif()
  add_test(NAME ui-events COMMAND SY1UiEventsTest)
  add_executable(SY1UiScopeTest ../native/tests/ui_scope.cpp)
  target_link_libraries(SY1UiScopeTest PRIVATE Threads::Threads)
  if(MSVC)
    target_compile_options(SY1UiScopeTest PRIVATE /UNDEBUG)
  else()
    target_compile_options(SY1UiScopeTest PRIVATE -UNDEBUG)
  endif()
  add_test(NAME ui-scope COMMAND SY1UiScopeTest)
  add_executable(SY1ProductHostTest tests/native_product_host_test.cpp
      Source/PluginProcessor.cpp Source/NativeProductState.cpp)
  target_include_directories(SY1ProductHostTest PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../native
    "${JUCE_DIR}/modules/juce_audio_processors_headless/format_types/VST3_SDK")
  target_compile_definitions(SY1ProductHostTest PRIVATE SY1_HEADLESS_TEST=1 JUCE_USE_CURL=0
      JUCE_WEB_BROWSER=0 SY1_PRODUCT_VST3_QUEUE_BRIDGE=1)
  target_link_libraries(SY1ProductHostTest PRIVATE SY1Resources quickjs juce::juce_audio_utils Threads::Threads)
  if(MSVC)
    target_compile_options(SY1ProductHostTest PRIVATE /UNDEBUG)
  else()
    target_compile_options(SY1ProductHostTest PRIVATE -UNDEBUG -ffp-contract=off)
  endif()
  add_test(NAME production-native-host COMMAND SY1ProductHostTest)
endif()
