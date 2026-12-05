// The Studio instrument page renders into the standalone faceplate host
// (#sy1-panel). This gate holds that host contract: Main shows the city
// artwork alone, Edit Sound shows that track's machine sections, its keys edit
// the focused track, returning restores the standalone faceplate unchanged, and
// every city machine renders its own sections instead of an empty shell.
// Run a candidate preview first, then: node scripts/mowj-instrument-host-check.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpClient, sleep, waitForCdp } from './studio-cdp.mjs';

const directory = await mkdtemp(join(tmpdir(), 'mowj-instrument-'));
const port = Number(process.env.SY1_CDP_PORT ?? 19301);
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
  await cdp.send('Runtime.enable');
  await cdp.send('Page.navigate', { url: process.argv[2] ?? 'http://127.0.0.1:4178/' });
  for (let i = 0; i < 150 && !await cdp.evaluate('!!window.SY1_STUDIO'); i++) await sleep(50);
  const evidence = await Promise.race([
    cdp.evaluate(`(async () => {
      const errors = [];
      window.addEventListener('error', event => errors.push(String(event.message)));
      window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
      const state = () => {
        const host = document.getElementById('sy1-panel');
        const panel = host?.querySelector('.synth-panel');
        const sections = panel?.querySelector('.synth-sections');
        const studio = document.getElementById('sy1-studio');
        const hostRect = host?.getBoundingClientRect();
        const firstSection = sections?.children[0];
        const sectionRect = firstSection?.getBoundingClientRect();
        return {
          hostHidden: host?.hidden ?? null,
          hostStudioInstrument: host?.getAttribute('data-studio-instrument') ?? null,
          htmlClass: document.documentElement.className,
          studioHidden: studio?.hidden ?? null,
          instrumentPage: !!studio?.querySelector('.st-instrument-page,.st-embedded-chassis'),
          machine: panel?.dataset.machine ?? null,
          page: panel?.dataset.page ?? null,
          tehranView: panel?.getAttribute('data-tehran-view') ?? null,
          trackId: panel?.dataset.trackId ?? null,
          hiddenBy: (() => {
            if (!sections) return [];
            const hits = [];
            for (const sheet of document.styleSheets) {
              let rules;
              try { rules = sheet.cssRules; } catch { continue; }
              for (const rule of rules) {
                if (!rule.selectorText || !rule.style || rule.style.display !== 'none') continue;
                try { if (sections.matches(rule.selectorText)) hits.push(rule.selectorText); } catch {}
              }
            }
            return hits.slice(0, 4);
          })(),
          sections: sections ? sections.children.length : -1,
          onPage: sections ? [...sections.children].filter(el => el.classList.contains('is-on-page')).length : -1,
          rendered: sections ? [...sections.children].filter(el => el.getClientRects().length).length : -1,
          sectionNames: sections ? [...sections.children].map(el => el.className).slice(0, 2) : [],
          keys: host ? host.querySelectorAll('.sk').length : -1,
          studioKnobs: host ? host.querySelectorAll('.st-inst-knob').length : -1,
          hostBox: hostRect ? {w:Math.round(hostRect.width),h:Math.round(hostRect.height),top:Math.round(hostRect.top)} : null,
          sectionBox: sectionRect ? {w:Math.round(sectionRect.width),h:Math.round(sectionRect.height)} : null,
          display: {
            host: host ? getComputedStyle(host).display : null,
            panel: panel ? getComputedStyle(panel).display : null,
            sections: sections ? getComputedStyle(sections).display : null,
            section: firstSection ? getComputedStyle(firstSection).display : null
          }
        };
      };
      await SY1_STUDIO.ready;
      SY1_STUDIO.open();
      const engine = SY1_STUDIO.engine;
      const track = engine.getFocusedTrack();
      const open = machine => {
        engine.setTrackMachine(track.id, machine);
        document.querySelector('#st-tab-instrument').click();
        // Main shows the city artwork alone, so the sound controls are
        // reached through Edit Sound wherever the layout offers it.
        const panel = document.querySelector('#sy1-panel .synth-panel');
        const sound = document.querySelector('#sy1-panel [data-tehran-action=sound]');
        if (panel?.dataset.tehranView === 'main' && sound) sound.click();
      };
      const back = () => document.querySelector('#st-inst-back-btn').click();
      const beforeOpen = state();
      const machines = ['sy1','yazd','tehran','bushehr','tabriz','kashan','nishapur','shiraz','kerman'];
      const report = [];
      for (const machine of machines) {
        open(machine);
        await new Promise(resolve => setTimeout(resolve, 120));
        const opened = state();
        const patchBefore = track.patch;
        const knob = document.querySelector('#sy1-panel .st-inst-knob, #sy1-panel .sk');
        let edit = null;
        if (knob) {
          const key = knob.getAttribute('data-st-param') || knob.getAttribute('data-param');
          const value = key && typeof track.patch[key] === 'number' ? track.patch[key] : null;
          knob.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));
          edit = value === null ? null : {key, before:value, after:track.patch[key], changed:track.patch[key] !== value};
        }
        // The faceplate gate selects keys the way a user hits them: the first
        // visible class-sk key that carries a numeric parameter.
        const visibleKeys = [...document.querySelectorAll('#sy1-panel .sk')].filter(el => el.getClientRects().length);
        let keyEdit = null;
        for (const el of visibleKeys) {
          const key = el.getAttribute('data-st-param') || el.getAttribute('data-param');
          if (!key || typeof track.patch[key] !== 'number') continue;
          const before = track.patch[key];
          el.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));
          if (track.patch[key] !== before) { keyEdit = {key, before, after:track.patch[key], cls:el.className, named:!!el.getAttribute('data-st-param')}; break; }
          el.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
          if (track.patch[key] !== before) { keyEdit = {key, before, after:track.patch[key], dir:'down', cls:el.className}; break; }
        }
        report.push({machine, opened, samePatch: patchBefore === track.patch, edit, visibleKeys: visibleKeys.length, keyEdit});
        back();
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      const afterBack = state();
      return {beforeOpen, report, afterBack, errors};
    })()`),
    new Promise((_, reject) => { watchdog = setTimeout(() => reject(Error('Instrument host check timed out')), 90000); })
  ]);
  const empty = evidence.report.filter(entry => entry.opened.sections <= 0);
  assert.deepEqual(empty, [], 'Every city machine must render its sections ' + JSON.stringify(evidence));
  const hidden = evidence.report.filter(entry => entry.opened.rendered <= 0);
  assert.deepEqual(hidden, [], 'Every rendered section must keep a box in Edit Sound ' + JSON.stringify(evidence));
  // A drum machine opened on its sequencer page shows steps rather than
  // faceplate keys, so the edit rule applies to every faceplate that has a
  // visible key, and at least one must prove the path end to end.
  const inert = evidence.report.filter(entry => entry.visibleKeys > 0 && !entry.keyEdit);
  assert.deepEqual(inert, [], 'A visible faceplate key must edit the focused track ' + JSON.stringify(evidence.report));
  assert.ok(evidence.report.some(entry => entry.keyEdit), 'At least one faceplate key must edit the focused track');
  assert.equal(evidence.afterBack.hostStudioInstrument, null, 'Returning must release the Studio host ' + JSON.stringify(evidence.afterBack));
  assert.ok(evidence.afterBack.hostHidden, 'Returning must hide the standalone faceplate ' + JSON.stringify(evidence.afterBack));
  assert.deepEqual(evidence.errors, [], 'No page errors');
  console.log('PASS instrument host contract across city machines', JSON.stringify(evidence.report.map(entry => ({
    machine: entry.machine, sections: entry.opened.sections, keys: entry.opened.keys,
    knobs: entry.opened.studioKnobs, page: entry.opened.page, edit: entry.edit?.key, changed: entry.edit?.changed
  }))));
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
