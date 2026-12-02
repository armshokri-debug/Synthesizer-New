#include "../host/sy1_engine.hpp"
#include "../rebuild/factory_presets.hpp"
#include <cassert>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <chrono>
static std::string read(const char* p){std::ifstream f(p,std::ios::binary);return {std::istreambuf_iterator<char>(f),{}};}
int main(int argc,char** argv){
 assert(argc==3);const auto shim=read(argv[1]),bundle=read(argv[2]);assert(!shim.empty()&&!bundle.empty());
 for(double rate:{44100.,48000.}) {
   std::string err;auto legacy=sy1::Sy1Engine::prepare(rate,shim,bundle,"{}",err);assert(legacy.runtime&&err.empty());
   auto slim=sy1::Sy1Engine::prepare(rate,shim,bundle,"{}",err,true);assert(slim.runtime&&err.empty());
   auto& a=*legacy.runtime;auto& b=*slim.runtime;
   auto equal=[&]{auto x=a.evalString("JSON.stringify(SY1E.nativeProductSnapshot())"),y=b.evalString("JSON.stringify(SY1E.nativeProductSnapshot())");if(x!=y)std::fprintf(stderr,"snapshot mismatch: %.0f Hz\n",rate);assert(!x.empty()&&x==y);};
   auto call=[&](const char* n,const std::string& args){auto e=a.callEngine(n,args.c_str());if(!e.empty())std::fprintf(stderr,"full %s: %s\n",n,e.c_str());assert(e.empty());e=b.callEngine(n,args.c_str());if(!e.empty())std::fprintf(stderr,"control %s: %s\n",n,e.c_str());assert(e.empty());};
   equal();
   unsigned count=0;for(int i=0;i<sy1::rebuild::programCount;++i){const auto& f=sy1::rebuild::factoryPrograms[i];if(!*f.presetId)continue;call("setMachine","[\""+std::string(f.machineId)+"\"]");call("applySynthPreset","[\""+std::string(f.presetId)+"\"]");equal();++count;}
   call("setMachine","[\"sy1\"]");call("applySynthPreset","[\"init\"]");
   call("setSynthParam","[\"oriental\",\"on\"]");call("setSynthParam","[\"tuning\",\"shur\"]");equal();call("setSynthParam","[\"oriental\",\"off\"]");
   call("mapCcToParam","[128,\"cutoff\"]");call("hostMacro","[0,0.8]");equal();
   call("setPluginMidiOut","[false]");equal();call("setPluginMidiOut","[true]");equal();
   double oldUs=0,newUs=0;for(int i=0;i<2000;++i){auto args="[\"cutoff\","+std::to_string(100+i%2000)+"]";auto t=std::chrono::steady_clock::now();assert(a.callEngine("setSynthParam",args.c_str()).empty());auto m=std::chrono::steady_clock::now();assert(b.callEngine("setSynthParam",args.c_str()).empty());auto e=std::chrono::steady_clock::now();oldUs+=std::chrono::duration<double,std::micro>(m-t).count();newUs+=std::chrono::duration<double,std::micro>(e-m).count();}equal();
   a.flushPatchSave();b.flushPatchSave();assert(a.dumpStorage()==b.dumpStorage());
   const auto storage=b.dumpStorage();auto restore=sy1::Sy1Engine::prepare(rate,shim,bundle,storage,err,true);assert(restore.runtime&&err.empty());assert(restore.runtime->evalString("JSON.stringify(SY1E.nativeProductSnapshot())")==b.evalString("JSON.stringify(SY1E.nativeProductSnapshot())"));
   std::printf("PASS: %.0f Hz control-only snapshot parity for %u presets, tuning, macros, MIDI toggle, 2000 edits and recall; full %.1f us/edit vs control %.1f us/edit\n",rate,count,oldUs/2000,newUs/2000);
 }
}
