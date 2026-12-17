// Built candidate smoke on Chromium's rendering clock. Run a candidate preview first.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpClient, sleep, waitForCdp } from './studio-cdp.mjs';

const directory = await mkdtemp(join(tmpdir(), 'mowj-transport-'));
const port = Number(process.env.SY1_CDP_PORT ?? 19287);
const chrome = spawn(process.env.SY1_CHROME_BIN ?? 'chromium', [
  '--headless', '--no-sandbox', '--disable-dev-shm-usage',
  '--autoplay-policy=no-user-gesture-required', '--user-data-dir=' + directory,
  '--remote-debugging-port=' + port, 'about:blank'
], { stdio: 'ignore' });
const exited = once(chrome, 'exit');
let cdp, watchdog;
try {
  cdp = new CdpClient(await waitForCdp(port));
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: process.argv[2] ?? 'http://127.0.0.1:4178/' });
  for (let i = 0; i < 120 && !await cdp.evaluate('!!window.SY1_STUDIO'); i++) await sleep(50);
  const evidence = await Promise.race([
    cdp.evaluate(`(async () => {
      const faults = [];
      window.addEventListener('sy1-studio-take-error', event => faults.push(event.detail));
      const check = (ok, message) => { if (!ok) throw Error(message + ' ' + JSON.stringify(faults)); };
      const wait = async (condition, name) => {
        for (let i = 0; i < 250; i++) {
          check(!faults.length, name);
          if (condition()) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        check(false, 'Timed out: ' + name);
      };
      await SY1_STUDIO.ready;
      SY1_STUDIO.open();
      const engine = SY1_STUDIO.engine;
      const design = engine.exportProject();
      const firstTrack = design.tracks[0];
      await engine.loadProject({...design,tracks:[firstTrack],focusedTrackId:firstTrack.id});
      const snapshot = () => engine.getTransportSnapshot();
      const click = action => document.querySelector('[data-st-action="' + action + '"]').click();
      engine.setBars(2);
      engine.setLoopRange(1, 2);
      engine.setLoopEnabled(true);
      engine.setBpm(240);
      const track = engine.getTracks()[0];
      track.setEvents([{type: 'noteOn', tick: 0, midi: 60, velocity: .6},
        {type: 'noteOff', tick: 960, midi: 60}]);
      click('play');
      await wait(() => snapshot().playing && snapshot().currentTick > 0, 'Studio Play');
      await wait(() => engine.getSharedAudioDiagnostics()?.outputPeak > 0, 'worklet PCM');
      const playingPeak = engine.getSharedAudioDiagnostics().outputPeak;
      const transport = engine.sharedTransport;
      const originalGraph = transport.graph;
      let retiredFrame = null;
      originalGraph.node.port.addEventListener('message', ({data}) => {
        if(data.type==='retiredAt')retiredFrame=data.frame;
      });
      engine.liveNoteOn(67, .5);
      const nextReverb = track.patch.revMix === .72 ? .61 : .72;
      engine.setTrackParam(track.id, 'revMix', nextReverb);
      await wait(() => transport.currentProject.tracks[0].nativePatch.patch.revMix === nextReverb, 'effect edit');
      check(transport.graph === originalGraph, 'a numeric effect edit must preserve the live renderer');
      check(engine.addTrack(), 'add track while playing');
      await new Promise(resolve => setTimeout(resolve, 150));
      check(transport.graph === originalGraph, 'a held live note must keep its graph');
      engine.liveNoteOff(67);
      await wait(() => transport.graph !== originalGraph, 'publish replacement graph');
      const cutover = transport.cutoverFrame;
      check(Number.isSafeInteger(cutover) && cutover > 0, 'sample-addressed graph cutover');
      await wait(() => transport.position.frame >= cutover && transport.retired.size === 0, 'finish graph crossfade');
      check(retiredFrame===cutover, 'outgoing DSP must enter its tail at the cutover sample '+JSON.stringify({
        retiredFrame,cutover,from:originalGraph.report.live,to:transport.graph.report.live
      }));
      check(snapshot().playing, 'transport stays running across replacement');
      engine.seekToTick(3100);
      await wait(() => snapshot().currentTick >= 3100, 'seek');
      await wait(() => snapshot().currentTick < 1600, 'loop wrap');
      engine.setTrackVolume(track.id, .001);
      await wait(() => engine.getSharedAudioDiagnostics()?.outputPeak < .005, 'mixer update');
      engine.setTrackVolume(track.id, .7);
      await engine.stop();
      check(!snapshot().playing && !snapshot().currentTick, 'Stop');
      engine.setRecordingSettings({ countIn: false, mode: 'overdub' });
      await engine.record({ midiOnly: true });
      await wait(() => snapshot().recording && snapshot().currentTick > 50, 'record clock');
      engine.liveNoteOn(72, .8);
      await new Promise(resolve => setTimeout(resolve, 120));
      engine.liveNoteOff(72);
      await wait(() => track.events.some(e => e.type === 'noteOff' && e.midi === 72), 'worklet MIDI receipt');
      await engine.pause();
      const notes = engine.exportProject().tracks[0].events.filter(e => e.midi === 72);
      check(notes.length === 2 && notes[0].type === 'noteOn' && notes[1].type === 'noteOff' &&
        notes[0].tick > 0 && notes[1].tick > notes[0].tick, 'recorded note pair');
      check(!snapshot().playing && !snapshot().recording && snapshot().currentTick >= notes[1].tick, 'Pause');
      const pausedTick = snapshot().currentTick;
      await engine.stop();
      engine.setRecordingSettings({ countIn: true, mode: 'overdub' });
      await engine.record({ midiOnly: false });
      await wait(() => engine.getCountInBeat() > 0, 'count-in');
      await wait(() => snapshot().currentTick > 300, 'post-count-in capture');
      await engine.pause();
      const take = engine.getLastLiveTake();
      check(take?.sampleRate > 0 && take.wav?.size > 44 && take.durationSec > 0, 'WAV capture');
      // Exercise the real iPad workflow: audition with the old graph, then
      // four live tracks, repeated MIDI + PCM recording, and a stop/restart.
      await engine.stop();
      const mixed = engine.exportProject();
      const first = mixed.tracks[0];
      const four = Array.from({length:4},(_,i)=>({...structuredClone(first),id:'ipad-t'+i,
        name:'iPad track '+i,armed:i===0,midiChannel:0,volume:.18,regions:[],
        events:[{type:'noteOn',tick:0,midi:48+i*5,velocity:.45},{type:'noteOff',tick:240,midi:48+i*5}]}));
      await engine.loadProject({...mixed,tracks:four,focusedTrackId:four[0].id});
      engine.setRecordingSettings({countIn:false,mode:'overdub'});
      // A 2-bar loop at 240 BPM is only 2 seconds. The 32-note take is
      // longer, so same-pitch overdubs may legitimately merge, and a held
      // note crossing the seam is split. Count physical inputs on a
      // non-wrapping arrangement; exercise the loop seam separately below.
      engine.setBars(16);
      engine.setLoopEnabled(false);
      engine.liveNoteOn(60,.5);
      await new Promise(resolve=>setTimeout(resolve,80));
      engine.liveNoteOff(60);
      const trials=[];
      for(let trial=0;trial<2;trial++){
        const startedAt=performance.now();
        await engine.record({midiOnly:false});
        await wait(()=>snapshot().recording&&snapshot().currentTick>0,'four-track recording');
        const startupMs=performance.now()-startedAt;
        const shared=engine.sharedTransport;
        const report=shared.graph.report;
        check(report.live+report.frozen===4,'four-track accounting');
        check(engine.getTracks().every(t=>!t.isAudioAttached()),'legacy graphs must be detached while recording');
        let peakLoad=0;
        const midi=73+trial;
        for(let i=0;i<32;i++){
          engine.liveNoteOn(midi,.6);
          await new Promise(resolve=>setTimeout(resolve,35));
          engine.liveNoteOff(midi);
          await new Promise(resolve=>setTimeout(resolve,35));
          const diag=engine.getSharedAudioDiagnostics();
          if(Number.isFinite(diag?.renderLoad))peakLoad=Math.max(peakLoad,diag.renderLoad);
          check(!faults.length&&snapshot().recording,'recording remains active '+JSON.stringify({trial,note:i,diagnostics:diag,warning:snapshot().liveRecWarning}));
        }
        await wait(()=>shared.receipts.size===0,'all four-track MIDI receipts');
        const raw=engine.getTracks()[0].events.filter(e=>e.midi===midi);
        check(raw.filter(e=>e.type==='noteOn').length===32&&raw.filter(e=>e.type==='noteOff').length===32,
          'all raw MIDI pairs retained '+JSON.stringify({trial,raw,position:shared.position}));
        check(shared.position.cycle===0,'no loop seam in exact-count trial');
        await engine.pause();
        const audio=engine.getLastLiveTake();
        const recorded=engine.exportProject().tracks[0].events.filter(e=>e.midi===midi);
        check(recorded.filter(e=>e.type==='noteOn').length===32&&recorded.filter(e=>e.type==='noteOff').length===32,
          'all exported MIDI pairs retained '+JSON.stringify({trial,recorded,raw}));
        check(audio?.wav?.size>44&&audio.durationSec>1,'four-track live PCM captured');
        trials.push({startupMs,live:report.live,frozen:report.frozen,peakLoad,wavBytes:audio.wav.size,notes:recorded.length});
        await engine.stop();
      }
      // Verify a held note is intentionally split across the recording loop
      // boundary, rather than misclassifying the two segments as extra input.
      engine.setBars(2);
      engine.setLoopRange(1,2);
      engine.setLoopEnabled(true);
      await engine.record({midiOnly:true});
      await wait(()=>snapshot().recording&&snapshot().currentTick>3300&&snapshot().currentTick<3650,'approach loop seam');
      const loopTransport=engine.sharedTransport;
      const cycle=loopTransport.position.cycle;
      engine.liveNoteOn(81,.6);
      await wait(()=>engine.getTracks()[0].events.some(e=>e.midi===81&&e.type==='noteOn'&&e.tick>3300),'held note before seam');
      await wait(()=>loopTransport.position.cycle>cycle,'recording loop wrap');
      engine.liveNoteOff(81);
      await wait(()=>loopTransport.receipts.size===0,'loop release receipt');
      await engine.pause();
      const seam=engine.exportProject().tracks[0].events.filter(e=>e.midi===81);
      check(seam.length===4&&seam.some(e=>e.type==='noteOn'&&e.tick===0)&&
        seam.some(e=>e.type==='noteOff'&&e.tick===3840),'held note split at loop boundary '+JSON.stringify(seam));
      return { playingPeak, cutover, captured: notes, pausedTick, wavRate: take.sampleRate, wavBytes: take.wav.size, trials, seam, faults };
    })()`),
    new Promise((_, reject) => { watchdog = setTimeout(() => reject(Error('Studio transport check timed out')), 90000); })
  ]);
  assert.equal(evidence.faults.length, 0);
  console.log('PASS candidate Studio transport and MIDI receipt', JSON.stringify(evidence));
} finally {
  clearTimeout(watchdog);
  if (chrome.exitCode === null && chrome.signalCode === null) {
    await Promise.race([cdp?.send('Browser.close').catch(() => {}), exited, sleep(1500)]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
  }
  await exited;
  cdp?.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
