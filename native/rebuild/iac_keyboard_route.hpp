#pragma once
#include <array>
#include <atomic>
#include <bitset>
#include <cstdint>

namespace sy1::rebuild {
// Single explicitly selected keyboard source on the dedicated system IAC bus.
// This object is accessed by control/message threads only; never processBlock.
class IacKeyboardRoute {
 public:
  using Bytes = std::array<uint8_t, 3>;
  bool active() const noexcept { return active_; }
  unsigned channel() const noexcept { return channel_ + 1; }
  void enable(unsigned channel) noexcept {
    channel_ = uint8_t(channel >= 1 && channel <= 16 ? channel - 1 : 0);
    active_ = true;
  }
  // When routed, never trigger the local engine in parallel, even if an OS
  // send fails. A failed Note Off stays owned so it can be retried.
  template<class Send> bool route(Bytes b, Send&& send, bool& ok) {
    const unsigned type = b[0] & 0xf0;
    if (b[1] >= 128 || b[2] >= 128) return active_;
    const bool on = type == 0x90 && b[2] != 0;
    const bool off = type == 0x80 || (type == 0x90 && !b[2]);
    const auto note = b[1];
    if (on) cancelled_.reset(note);
    if (!active_) {
      if (off && cancelled_.test(note)) { cancelled_.reset(note); return true; }
      return false;
    }
    b[0] = uint8_t(type | channel_);
    if (on) {
      if (held_.test(note)) {
        if (!send(Bytes{uint8_t(0x80 | channel_), note, 0})) { ok = false; return true; }
        held_.reset(note);
      }
      if (send(b)) held_.set(note); else ok = false;
    } else if (off) {
      if (held_.test(note)) {
        if (send(Bytes{uint8_t(0x80 | channel_), note, 0})) held_.reset(note);
        else ok = false;
      }
    } else if (type == 0xb0 && (b[1] == 1 || b[1] == 64)) {
      if (send(b)) {
        if (b[1] == 64) sustain_ = b[2] >= 64;
        else mod_ = b[2] != 0;
      } else ok = false;
    } else if (type == 0xe0) {
      if (send(b)) bend_ = b[1] != 0 || b[2] != 64;
      else ok = false;
    } else return false;
    return true;
  }
  template<class Send> bool release(Send&& send) {
    if (!active_) return true;
    bool ok = true;
    if (sustain_) {
      if (send(Bytes{uint8_t(0xb0 | channel_), 64, 0})) sustain_ = false;
      else ok = false;
    }
    for (unsigned n = 0; n < 128; ++n) if (held_.test(n)) {
      cancelled_.set(n);
      if (send(Bytes{uint8_t(0x80 | channel_), uint8_t(n), 0})) held_.reset(n);
      else ok = false;
    }
    if (bend_) {
      if (send(Bytes{uint8_t(0xe0 | channel_), 0, 64})) bend_ = false;
      else ok = false;
    }
    if (mod_) {
      if (send(Bytes{uint8_t(0xb0 | channel_), 1, 0})) mod_ = false;
      else ok = false;
    }
    return ok;
  }
  // A non-forced disable can retry failed releases. A forced close cannot
  // guarantee delivery to a disconnected host; preserve stale-off suppression.
  template<class Send> bool disable(Send&& send, bool force) {
    const bool ok = release(send);
    if (ok || force) {
      cancelled_ |= held_;
      held_.reset(); sustain_ = bend_ = mod_ = false; active_ = false;
    }
    return ok;
  }
 private:
  std::bitset<128> held_, cancelled_;
  uint8_t channel_ = 0;
  bool active_ = false, sustain_ = false, bend_ = false, mod_ = false;
};
// One recording keyboard at a time, avoiding multiple instances sharing the
// same IAC channel. The host still decides which tracks receive the bus.
class IacKeyboardLease {
 public:
  bool acquire(const void* owner) noexcept {
    if (!owner) return false;
    const void* expected = nullptr;
    return owner_.compare_exchange_strong(expected, owner) || expected == owner;
  }
  void release(const void* owner) noexcept {
    if (owner) owner_.compare_exchange_strong(owner, nullptr);
  }
 private:
  std::atomic<const void*> owner_{nullptr};
};
}
