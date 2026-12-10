#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// v1: one renderer per isolated module instance. Setup and destruction must
// never run in a connected real-time callback. All output storage is fixed.
#if defined(__EMSCRIPTEN__)
int sy1_web_hq_table_bytes(void);
const void* sy1_web_build_hq_tables(void);
void* sy1_web_reserve_hq_tables(void);
#endif
int sy1_web_init(double rate);
int sy1_web_init_budget(double rate, int live_budget);
void sy1_web_destroy(void);
int sy1_web_program(const char* machine, const char* preset, const char* drum);
int sy1_web_track(int program, double volume, double pan, int mute, int solo, int channel);
int sy1_web_number(const char* key, double value);
int sy1_web_choice(const char* key, const char* value);
int sy1_web_tuning(int note, double cents);
int sy1_web_vector(double x, double y);
int sy1_web_event(int tick, int status, int a, int b);
int sy1_web_commit_track(void);
// Frozen audio is pre-fader, fixed rate/tempo, rendered on a non-audio thread.
// Pointers valid only until commit/destroy. No allocation after ready.
int sy1_web_frozen_begin(int frames, double bpm, double volume, double pan, int mute, int solo);
float* sy1_web_frozen_left(void);
float* sy1_web_frozen_right(void);
int sy1_web_frozen_commit(void);
int sy1_web_paged_begin(int frames,double bpm,double volume,double pan,int mute,int solo);
int sy1_web_paged_alias(int source, double volume, double pan, int mute, int solo);
float* sy1_web_page_channel(int track,int slot,int right);
int sy1_web_page_publish(int track,int slot,int page);
int sy1_web_clock_frame(void);
int sy1_web_page_missed(void);
int sy1_web_select_page_bank(int bank);
int sy1_web_parameter_id(int track, const char* key);
int sy1_web_set_parameter(int track, int parameter, double value);
// Setup only, after track commit and before ready. param: 0 volume, 1 pan.
int sy1_web_automation_point(int track,int param,int tick,double value,int stepped);
// Experimental setup-only device lane. 0 cutoff (Hz), 1 delay mix, 2 reverb mix.
// base is the patch target to restore when stopped; identical for all points.
int sy1_web_device_automation_point(int track,int param,double base,int tick,double value,int stepped);
int sy1_web_ready(int focus, double trim_db);
// A bounded, allocation-free, all-or-none score update on the renderer owner.
void sy1_web_score_reset(void);
int sy1_web_score_track(int track);
int sy1_web_score_event(int track, int tick, int status, int a, int b);
int sy1_web_score_commit(void);
int sy1_web_mixer(int index, double volume, double pan, int mute, int solo);
int sy1_web_apply_mixer(double trim_db, int focus);
int sy1_web_live(int offset, int status, int a, int b, int ui);
int sy1_web_live_track(int offset, int status, int a, int b, int ui, int track);
int sy1_web_render(int frames, double position, double bpm, int playing, int panic);
int sy1_web_transport(double beat, double bpm, int playing, int loop, double first, double last);
int sy1_web_transport_end(double beat, double bpm, int playing, int loop, double first, double last, double end);
int sy1_web_retime(double bpm);
double sy1_web_beat_at(int offset);
double sy1_web_cycle_at(int offset);
int sy1_web_playing(void);
int sy1_web_render_clocked(int frames, int panic);
int sy1_web_capture_enable(int enabled);
int sy1_web_capture_count(void);
const double* sy1_web_capture_data(void);
int sy1_web_render_outgoing(int frames, int elapsed);
const float* sy1_web_left(void);
const float* sy1_web_right(void);
char* sy1_web_text(int index);
#ifdef __cplusplus
}
#endif
