#pragma once
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <utility>

namespace sy1::rebuild {
// Runs exclusively on a non-audio thread. Both predicates and service run
// under the owner's control mutex, serializing the SPSC consumer with UI polls.
// Construct lazily on the first audio recording. Idle workers sleep indefinitely.
class StudioDiskWorker {
 public:
  explicit StudioDiskWorker(std::mutex& mutex) noexcept : mutex_(mutex) {}
  ~StudioDiskWorker() { stop(); }
  StudioDiskWorker(const StudioDiskWorker&)=delete;
  StudioDiskWorker& operator=(const StudioDiskWorker&)=delete;
  template<class Pending,class Service>
  bool startLocked(Pending pending, Service service) {
    if(stopped_)return false;
    if(!thread_.joinable()) {
      try {
        thread_=std::thread([this,pending=std::move(pending),service=std::move(service)]() mutable {
          std::unique_lock<std::mutex> lock(mutex_);
          while(!stopped_) {
            wake_.wait(lock,[&]{return stopped_||pending();});
            if(stopped_)break;
            service();
            if(pending())wake_.wait_for(lock,std::chrono::milliseconds(10),[&]{return stopped_;});
          }
        });
      } catch(...) { return false; }
    }
    wake_.notify_one();return true;
  }
  // Owner must not hold the control mutex when stopping/joining.
  void stop() {
    {const std::lock_guard<std::mutex> lock(mutex_);stopped_=true;}
    wake_.notify_one();
    if(thread_.joinable())thread_.join();
  }
 private:
  std::mutex& mutex_;
  std::condition_variable wake_;
  std::thread thread_;
  bool stopped_=false;
};
}
