#include "../studio_disk_worker.hpp"
#include "../studio_live_wav.hpp"
#include <cassert>
#include <sstream>
#include <iostream>
#include <atomic>
#include <memory>
using namespace sy1::rebuild;
int main(){
  for(unsigned rate:{44100u,48000u}){
    std::mutex mutex;StudioDiskWorker worker(mutex);StudioAudioCaptureQueue<32> queue;
    std::atomic<uint64_t> finished{0};bool pending=false;uint64_t take=0;bool success=false;
    std::ostringstream out;std::unique_ptr<StudioLiveWav> writer;
    auto service=[&]{
      const auto expected=finished.load(std::memory_order_acquire);
      StudioAudioChunk c;while(queue.pop(c))assert(writer->append(c));
      if(expected){success=queue.overflowTake()!=take&&writer->finish(expected);pending=false;}
    };
    for(uint64_t id:{1u,2u}){
      {std::lock_guard<std::mutex> lock(mutex);take=id;finished.store(0);pending=true;success=false;out.str("");out.clear();writer=std::make_unique<StudioLiveWav>(out,take,rate);assert(worker.startLocked([&]{return pending;},service));}
      float l[64]{},r[64]{};l[0]=.5f;r[0]=-.25f;
      // Producer never calls the drain/service. More packets than the queue can hold.
      for(int group=0;group<12;++group){for(int i=0;i<8;++i)queue.push(id,l,r,64);
        std::this_thread::sleep_for(std::chrono::milliseconds(25));}
      finished.store(12*8*64,std::memory_order_release);
      bool done=false;for(int i=0;i<100&&!done;++i){std::this_thread::sleep_for(std::chrono::milliseconds(10));std::lock_guard<std::mutex> lock(mutex);done=!pending;}
      {std::lock_guard<std::mutex> lock(mutex);assert(done&&success&&out.str().size()==44+12*8*64*6);}
    }
    worker.stop();std::cout<<"PASS: background disk service, repeated takes, no editor polling, "<<rate<<" Hz\n";
  }
}
