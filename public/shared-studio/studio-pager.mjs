import { FREEZE_PAGE_FRAMES as PAGE_FRAMES, FREEZE_PAGE_SLOTS as PAGE_SLOTS } from './studio-freeze-plan.mjs';

export function createStudioPager(project, rate, shared=false) {
  const sources = [];
  const byAsset = new Map();
  const processorProject = {...project, tracks:(project.tracks??[]).map((track,index)=>{
    const frozen=track.frozen;
    if(!frozen?.paged)return track;
    const {rate,bpm,frames,file}=frozen;
    const backing=byAsset.get(file);
    if(backing===undefined){
      byAsset.set(file,index);
      sources.push({index,bpm,frames,file});
    }
    return {...track,frozen:{paged:true,rate,bpm,frames,backing}};
  })};
  if (!sources.length) return null;
  const frameCount = sources[0].frames;
  const bpm = sources[0].bpm;
  let generation = 0, closed = false, reading = false, requested;
  let active;
  const prepared = new Map();

  function desiredPages(frame, transport) {
    if (frame >= frameCount) return [];
    const result = [];
    const end = transport.loop ? Math.min(frameCount, toFrame(transport.loopEnd)) : frameCount;
    const loopStart = transport.loop ? toFrame(transport.loopStart) : 0;
    for (let lookahead = 0; lookahead < PAGE_SLOTS; lookahead++) {
      const index = Math.floor(frame / PAGE_FRAMES);
      if (result.includes(index)) break;
      result.push(index);
      frame = (index + 1) * PAGE_FRAMES;
      if (frame >= end) {
        if (!transport.loop) break;
        frame = loopStart;
      }
    }
    return result;
  }

  function toFrame(beat) {
    return Math.max(0, Math.round(beat * 60 * rate / bpm));
  }

  async function loadPage(page, slot) {
    if(shared)return {page,slot};
    const start = page * PAGE_FRAMES;
    const tracks = await Promise.all(sources.map(async ({index, frames, file}) => {
      const count = Math.min(PAGE_FRAMES, frames - start);
      if (count < 1) throw Error('Freeze page exceeds source duration');
      const data = await file.slice(start * 8, (start + count) * 8).arrayBuffer();
      if (data.byteLength !== count * 8) throw Error('Incomplete freeze page read');
      return {index, left:new Float32Array(data,0,count), right:new Float32Array(data,count*4,count)};
    }));
    return {page, slot, tracks};
  }

  async function refill(post, fail) {
    reading = true;
    try {
      while (requested && !closed) {
        const {frame, pageEpoch} = requested;
        requested = undefined;
        const state = active;
        if (state?.epoch !== pageEpoch) continue;
        const wanted = desiredPages(frame, state.transport);
        const next = new Map([...state.slots].filter(([page]) => wanted.includes(page)));
        for (const page of wanted) {
          if (next.has(page)) continue;
          let slot = 0;
          while ([...next.values()].includes(slot)) slot++;
          const batch = await loadPage(page, slot);
          if (closed || active !== state) break;
          next.set(page, slot);
          state.slots = next;
          const buffers = shared?[]:[...new Set(batch.tracks.map(track => track.left.buffer))];
          post({type:'freezePage', pageEpoch, ...batch}, buffers);
        }
      }
    } catch (error) {
      if (!closed) fail('Freeze prefetch failed: '+error.message);
    } finally { reading = false; }
  }

  return {
    processorProject,
    sources,
    async preparePosition(transport) {
      if (closed) throw Error('Freeze pager disposed');
      if (transport.bpm !== bpm) throw Error('Unfreeze tracks before changing tempo');
      const pageEpoch = ++generation;
      const wanted = desiredPages(toFrame(transport.beat), transport);
      const pages = [];
      const slots = new Map();
      for (const page of wanted) {
        const slot = slots.size;
        const batch = await loadPage(page, slot);
        if (closed || generation !== pageEpoch) throw Error('Freeze seek cancelled');
        slots.set(page, slot);
        pages.push(batch);
      }
      // The old rendering clock can still request pages while this command is
      // queued. The new slot map becomes authoritative only after application.
      prepared.set(pageEpoch, {epoch:pageEpoch, slots, transport});
      if (prepared.size > 64) prepared.delete(prepared.keys().next().value);
      return {...transport, freezePages:pages, pageEpoch};
    },
    position(message, post, fail) {
      if (closed) return;
      const state = prepared.get(message.pageEpoch);
      if (state) {
        active = state;
        for (const epoch of prepared.keys()) if (epoch <= state.epoch) prepared.delete(epoch);
      }
      if (message.pageEpoch !== active?.epoch) return;
      requested = message;
      if (!reading) void refill(post, fail);
    },
    dispose() { closed = true; requested = active = undefined; prepared.clear(); }
  };
}
