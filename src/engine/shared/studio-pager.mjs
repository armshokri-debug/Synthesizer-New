import { FREEZE_PAGE_FRAMES as PAGE_FRAMES, FREEZE_PAGE_SLOTS as PAGE_SLOTS } from './studio-freeze-plan.mjs';

export function createStudioPager(project, rate) {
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
  let epoch = 0, closed = false, reading = false, requested;
  let slots = new Map(), currentTransport;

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
        if (pageEpoch !== epoch) continue;
        const wanted = desiredPages(frame, currentTransport);
        const next = new Map([...slots].filter(([page]) => wanted.includes(page)));
        for (const page of wanted) {
          if (next.has(page)) continue;
          let slot = 0;
          while ([...next.values()].includes(slot)) slot++;
          const batch = await loadPage(page, slot);
          if (closed || pageEpoch !== epoch) break;
          next.set(page, slot);
          slots = next;
          const buffers = [...new Set(batch.tracks.map(track => track.left.buffer))];
          post({type:'freezePage', pageEpoch, ...batch}, buffers);
        }
      }
    } catch (error) {
      if (!closed) fail('Freeze prefetch failed: '+error.message);
    } finally { reading = false; }
  }

  return {
    processorProject,
    async preparePosition(transport) {
      if (closed) throw Error('Freeze pager disposed');
      if (transport.bpm !== bpm) throw Error('Unfreeze tracks before changing tempo');
      const pageEpoch = ++epoch;
      requested = undefined;
      const wanted = desiredPages(toFrame(transport.beat), transport);
      const pages = [];
      const next = new Map([...slots].filter(([page]) => wanted.includes(page)));
      for (const page of wanted) {
        if (next.has(page)) continue;
        let slot = 0;
        while ([...next.values()].includes(slot)) slot++;
        const batch = await loadPage(page, slot);
        if (closed || epoch !== pageEpoch) throw Error('Freeze seek cancelled');
        next.set(page, slot);
        pages.push(batch);
      }
      slots = next;
      currentTransport = transport;
      return {...transport, freezePages:pages, pageEpoch};
    },
    position(message, post, fail) {
      if (closed || message.pageEpoch !== epoch) return;
      requested = message;
      if (!reading) void refill(post, fail);
    },
    dispose() { closed = true; requested = undefined; }
  };
}
