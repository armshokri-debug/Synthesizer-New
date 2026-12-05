// Browser regression for the one transport state machine. Run a candidate
// preview first, then: node scripts/mowj-transport-overlap-check.mjs.
//
// Covers what the laboratory cannot decide from unit tests alone: a Play accepted
// while a Stop receipt is closing the take, a newer Stop that cancels it, Record
// through count-in on the live graph, and position continuity across
// Pause/Resume. Every wait is bounded and every failure reports the captured
// take-error events.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpClient, sleep, waitForCdp } from './studio-cdp.mjs';

const directory = await mkdtemp(join(tmpdir(), 'mowj-overlap-'));
const port = Number(process.env.SY1_CDP_PORT ?? 19297);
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
      const check = (ok, message, extra) => {
        if (!ok) throw Error(message + (extra ? ' ' + JSON.stringify(extra) : '') + ' ' + JSON.stringify(faults));
      };
      const wait = async (condition, name, attempts = 250) => {
        for (let i = 0; i < attempts; i++) {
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
      const first = design.tracks[0];
      await engine.loadProject({...design,tracks:[first],focusedTrackId:first.id});
      const snapshot = () => engine.getTransportSnapshot();
      const peak = () => engine.getSharedAudioDiagnostics()?.outputPeak ?? 0;
      engine.setBars(4);
      engine.setLoopRange(1,4);
      engine.setBpm(240);
      engine.getTracks()[0].setEvents([
        {type:'noteOn',tick:0,midi:60,velocity:.6},
        {type:'noteOff',tick:960,midi:60}
      ]);

      // 1. Play accepted while a Stop receipt is closing the take. It must
      // wait for that receipt and then run, not start inside it.
      engine.setRecordingSettings({countIn:false,mode:'overdub'});
      await engine.record({midiOnly:false});
      await wait(() => snapshot().recording && snapshot().currentTick > 200, 'record for overlap');
      const stopPromise = engine.stop();
      const playPromise = engine.play();
      const queuedPhase = engine.getTransportSnapshot().playing;
      await Promise.all([stopPromise, playPromise]);
      await wait(() => snapshot().playing, 'queued Play starts after the receipt');
      const resumedFrom = snapshot().currentTick;
      await wait(() => snapshot().currentTick > resumedFrom, 'queued Play advances the clock');
      const resumedTick = snapshot().currentTick;
      await engine.pause();

      // 2. A newer Stop cancels that queued Play instead of restarting it.
      engine.setRecordingSettings({countIn:false,mode:'overdub'});
      await engine.record({midiOnly:false});
      await wait(() => snapshot().recording && snapshot().currentTick > 200, 'record for cancellation');
      const closing = engine.stop();
      void engine.play();
      await engine.stop();
      await closing;
      for (let i = 0; i < 25; i++) await new Promise(resolve => setTimeout(resolve, 20));
      check(!snapshot().playing, 'a newer Stop must cancel the queued Play');
      check(!snapshot().recording, 'a cancelled take is not recording');
      check(snapshot().currentTick === 0, 'explicit Stop rewinds', snapshot());

      // 3. Record through count-in on the live graph, then stop inside the
      // count-in: no capture boundary was opened, so nothing is finalized.
      engine.setRecordingSettings({countIn:true,mode:'overdub'});
      const takeBefore = engine.getLastLiveTake()?.wav?.size ?? 0;
      await engine.record({midiOnly:true});
      await wait(() => engine.getCountInBeat() > 0, 'count-in beat');
      const duringCountIn = snapshot();
      check(duringCountIn.recording, 'count-in is armed for capture', duringCountIn);
      await engine.stop();
      await wait(() => !snapshot().playing && !snapshot().recording, 'stop inside count-in');
      check((engine.getLastLiveTake()?.wav?.size ?? 0) === takeBefore,
        'a Stop inside count-in must not finalize a take');

      // 4. Count-in releases into capture, then Pause holds the position and
      // Play continues from it without rewinding.
      engine.setRecordingSettings({countIn:true,mode:'overdub'});
      await engine.record({midiOnly:true});
      await wait(() => engine.getCountInBeat() > 0, 'count-in before release');
      await wait(() => snapshot().currentTick > 400, 'capture after count-in');
      engine.liveNoteOn(64,.5);
      await new Promise(resolve => setTimeout(resolve, 60));
      engine.liveNoteOff(64);
      await engine.pause();
      const pausedTick = snapshot().currentTick;
      check(pausedTick > 0, 'Pause retains the position', snapshot());
      await new Promise(resolve => setTimeout(resolve, 200));
      check(snapshot().currentTick === pausedTick, 'a paused clock does not advance');
      const notes = engine.exportProject().tracks[0].events.filter(event => event.midi === 64);
      check(notes.length === 2, 'the take captured the note pair', notes);
      await engine.play();
      await wait(() => snapshot().playing && snapshot().currentTick > pausedTick, 'Resume continues');
      await engine.pause();

      // 5. Transport continuity across a loop seam while recording: the clock
      // keeps running, wraps, and the capture stays open.
      engine.setRecordingSettings({countIn:false,mode:'overdub'});
      await engine.record({midiOnly:true});
      await wait(() => snapshot().recording && snapshot().currentTick > 3400, 'approach the seam');
      await wait(() => snapshot().currentTick < 500, 'record loop wrap');
      check(snapshot().playing && snapshot().recording, 'recording continues across the seam', snapshot());
      await engine.pause();
      await engine.stop();
      check(!snapshot().playing && snapshot().currentTick === 0, 'final Stop rewinds');

      return {queuedPhase, resumedTick, pausedTick, faults};
    })()`),
    new Promise((_, reject) => { watchdog = setTimeout(() => reject(Error('Transport overlap check timed out')), 120000); })
  ]);
  assert.equal(evidence.faults.length, 0);
  assert.ok(evidence.resumedTick > 0, 'queued Play advanced the clock');
  console.log('PASS transport overlap, count-in and continuity', JSON.stringify(evidence));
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
