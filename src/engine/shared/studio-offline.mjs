import {StudioFreezeCoordinator,createFreezeWorkerClient} from './studio-freeze-plan.mjs';
// Render a snapshot through the compiled timeline and the browser's real worklet.
// The completion acknowledgement also catches a silent processor failure.
export async function renderSharedArrangement(project, rate, frames, transport, base = './shared-studio/') {
  if (!Number.isSafeInteger(frames) || frames < 1 || frames * 8 > 128 * 1024 * 1024)
    throw Error('Shared mix exceeds the in-memory stereo render budget');
  const url = new URL(base, document.baseURI);
  const response = await fetch(new URL('studio.wasm', url));
  if (!response.ok) throw Error('Shared DSP unavailable (' + response.status + ')');
  const module = await WebAssembly.compile(await response.arrayBuffer());
  if (project.tracks.length > 4) {
    const coordinator = new StudioFreezeCoordinator();
    const worker = createFreezeWorkerClient(module, new URL('studio-freeze-worker.mjs', url));
    try {
      project = (await coordinator.prepare(project, rate, transport.bpm, frames, worker.render)).project;
    } finally { worker.dispose(); }
  }
  const context = new OfflineAudioContext(2, frames, rate);
  await context.audioWorklet.addModule(new URL('studio-worklet.mjs', url));
  const node = new AudioWorkletNode(context, 'sy1-shared-studio-experimental', {
    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
    processorOptions: {module, project, initialTransport: transport, renderFrames: frames}
  });
  let timer;
  const completion = new Promise((resolve, reject) => {
    node.onprocessorerror = () => reject(Error('Shared DSP processor failed'));
    node.port.onmessageerror = () => reject(Error('Shared DSP response unreadable'));
    node.port.onmessage = ({data}) => {
      if (data.type === 'error') reject(Error(data.reason));
      else if (data.type === 'rendered' && data.frames === frames) resolve();
    };
  });
  try {
    node.connect(context.destination);
    const [buffer] = await Promise.all([context.startRendering().then(async audio => {
      // Only bound acknowledgement after rendering, regardless of arrangement duration.
      await Promise.race([completion, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Shared DSP did not confirm the final frame')), 5000);
      })]);
      return audio;
    }), completion]);
    return buffer;
  } finally {
    clearTimeout(timer);
    node.disconnect();
    node.port.close();
  }
}

// One isolated worker/module for a sequential export batch. No AudioContext
// activation, master limiter, or shared live graph is involved.
export async function createSharedStemRenderer(base='./shared-studio/'){
  const url=new URL(base,document.baseURI);
  const response=await fetch(new URL('studio.wasm',url));
  if(!response.ok)throw Error('Shared DSP unavailable ('+response.status+')');
  const module=await WebAssembly.compile(await response.arrayBuffer());
  const client=createFreezeWorkerClient(module,new URL('studio-freeze-worker.mjs',url));
  return {render:client.renderStem,dispose:client.dispose};
}
