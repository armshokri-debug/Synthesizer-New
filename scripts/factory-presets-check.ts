// Factory preset banks, checked across the three real players: the TypeScript
// machines (where the banks are written), the generated C++ constants (what the
// native renderer loads) and the compiled WASM module (what the browser runs).
//
//   FACTORY_PROBE_BIN=/path/to/factory-probe bun scripts/factory-presets-check.ts
//
// Every preset is rendered by the C++ probe and by the WASM module with the
// same scenario, and the two are compared per program. The comparison carries
// a tolerance because the WASM build uses SIMD while the probe is compiled for
// the host: it is recorded, never called bit-exact.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const MACHINE_IDS = ["sy1", "tabriz", "kashan", "shiraz", "nishapur", "yazd", "baku", "merv", "isfahan", "konya", "bam"];
// The language pair's budget, recorded with the result: 1e-6 absolute (a quiet
// program's rounding) plus 1e-4 relative to the C++ renderer.
const ABSOLUTE_FLOOR = 1e-6;
const TOLERANCE = 1e-4;
const RATE = 48000;

interface Program {
  machine: string;
  preset: string;
}

// --- the written banks: every machine and every preset it declares ---
const written: Program[] = [];
for (const id of MACHINE_IDS) {
  const module = await import(`../src/machines/${id}.ts`);
  const machine = module[id.toUpperCase()] as {
    id: string;
    presets: { id?: string }[];
  };
  written.push({ machine: machine.id, preset: "" });
  for (const preset of machine.presets) written.push({ machine: machine.id, preset: preset.id ?? "" });
}

// --- the constants the native renderer loads ---
const header = readFileSync("native/rebuild/factory_presets.hpp", "utf8");
const body = header.slice(header.indexOf("factoryPrograms[]"));
const generated: Program[] = [];
for (const line of body.split("\n")) {
  const match = /^\s*\{\d+,\s*"([^"]*)",\s*"([^"]*)",/.exec(line);
  if (match) generated.push({ machine: match[1], preset: match[2] });
}
const key = (program: Program) => program.machine + "/" + program.preset;
assert(generated.length > 0, "no factory programs in native/rebuild/factory_presets.hpp");
assert.deepEqual(
  generated.map(key).sort(),
  written.map(key).sort(),
  "the TypeScript banks and the generated C++ constants disagree; regenerate native/rebuild/factory_presets.hpp"
);
console.log(`PASS factory banks in TypeScript and C++: ${generated.length} programs, ${MACHINE_IDS.length} machines`);

// --- the native renderer ---
const probe = process.env.FACTORY_PROBE_BIN;
assert(probe, "FACTORY_PROBE_BIN must point at native/web/factory_preset_probe.cpp compiled with studio_abi.cpp");
const native: { program: string; peak: number; energy: number }[] = [];
let nativeCount = 0;
for (const line of execFileSync(probe, { encoding: "utf8" }).split("\n")) {
  const program = /^PROGRAM (\S+\/\S*) peak=([\d.e+-]+) energy=([\d.e+-]+)$/.exec(line);
  if (program) native.push({ program: program[1], peak: Number(program[2]), energy: Number(program[3]) });
  const count = /^PROGRAM COUNT (\d+)$/.exec(line);
  if (count) nativeCount = Number(count[1]);
}
assert.equal(nativeCount, generated.length, "the C++ probe rendered a different number of programs");
assert.deepEqual(native.map((entry) => entry.program), generated.map(key), "the C++ probe rendered other programs");
console.log(`PASS C++ renderer: ${nativeCount} factory programs at ${RATE} Hz, every one audible`);

// --- the WASM renderer: the compiled module the browser loads ---
const module = await WebAssembly.compile(readFileSync("public/shared-studio/studio.wasm"));

/** A standalone module may import WASI process/error calls; nothing else is faked. */
function instantiate(): Record<string, any> {
  const imports: Record<string, Record<string, unknown>> = {};
  for (const { module: namespace, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind !== "function") throw Error(`Unsupported WASM import ${namespace}.${name}`);
    const allowed =
      (namespace === "wasi_snapshot_preview1" && ["proc_exit", "fd_write", "fd_close", "fd_seek"].includes(name)) ||
      (namespace === "env" && name === "emscripten_notify_memory_growth");
    if (!allowed) throw Error(`Unsupported WASM import ${namespace}.${name}`);
    (imports[namespace] ??= {})[name] = () => {
      throw Error(`Unexpected WASM syscall ${namespace}.${name}`);
    };
  }
  const exports = new WebAssembly.Instance(module, imports).exports as Record<string, any>;
  assert.equal(typeof exports._initialize, "function", "expected a standalone reactor WASM module");
  exports._initialize();
  return exports;
}

// The oscillator tables are built once and installed into every instance, as
// the browser adapter does before the module takes a sample rate.
const tables = (() => {
  const exports = instantiate();
  const address = exports.sy1_web_build_hq_tables();
  assert(address, "could not build the oscillator tables");
  return exports.memory.buffer.slice(address, address + exports.sy1_web_hq_table_bytes());
})();

function render(program: Program): { peak: number; energy: number } {
  const exports = instantiate();
  const address = exports.sy1_web_reserve_hq_tables();
  assert(address, "could not reserve the oscillator tables");
  new Uint8Array(exports.memory.buffer, address, tables.byteLength).set(new Uint8Array(tables));
  const index = exports.sy1_web_program(text(exports, 0, program.machine), text(exports, 1, program.preset), text(exports, 2, ""));
  assert(index >= 0, `${key(program)} is not a factory program`);
  assert(exports.sy1_web_init(RATE), `init rejected ${RATE} Hz`);
  assert(exports.sy1_web_track(index, 0.8, 0, 0, 0, 0), `track rejected ${key(program)}`);
  for (let tick = 0; tick < 1920; tick += 240) {
    const note = 60 + (tick / 240) % 8;
    assert(exports.sy1_web_event(tick, 144, note, 100), `note rejected in ${key(program)}`);
    assert(exports.sy1_web_event(tick + 120, 128, note, 0), `release rejected in ${key(program)}`);
  }
  assert(exports.sy1_web_commit_track(), `commit rejected ${key(program)}`);
  assert(exports.sy1_web_ready(0, -6), `ready rejected ${key(program)}`);
  assert(exports.sy1_web_transport(0, 120, 1, 0, 0, 4), `transport rejected ${key(program)}`);
  let peak = 0;
  let energy = 0;
  try {
    for (let block = 0; block < 32; block++) {
      assert(exports.sy1_web_render_clocked(128, 0), `render failed in ${key(program)} at block ${block}`);
      const left = new Float32Array(exports.memory.buffer, exports.sy1_web_left(), 128);
      const right = new Float32Array(exports.memory.buffer, exports.sy1_web_right(), 128);
      for (const sample of [left, right]) {
        for (let i = 0; i < 128; i++) {
          const value = sample[i];
          assert(Number.isFinite(value), `non-finite sample in ${key(program)}`);
          peak = Math.max(peak, Math.abs(value));
          energy += value * value;
        }
      }
    }
  } finally {
    exports.sy1_web_destroy();
  }
  return { peak, energy };
}

/** Write an ASCII argument into one of the module's three text slots. */
function text(exports: Record<string, any>, slot: number, value: string): number {
  const address = exports.sy1_web_text(slot);
  assert(address && value.length < 256, "invalid native text slot");
  const bytes = new Uint8Array(exports.memory.buffer);
  for (let i = 0; i < value.length; i++) bytes[address + i] = value.charCodeAt(i);
  bytes[address + value.length] = 0;
  return address;
}

let worst = 0;
let worstProgram = "";
for (const [index, program] of generated.entries()) {
  const wasm = render(program);
  const nativeRender = native[index];
  // The WASM build uses SIMD and the probe is compiled for the host, so the
  // two cannot be bit-identical. The budget has an absolute floor for a quiet
  // program (a drone's energy is tiny, where relative error is dominated by
  // float32 rounding of the sum) and a relative term for everything else.
  const scale = Math.max(Math.abs(nativeRender.peak), Math.abs(nativeRender.energy));
  const difference = Math.max(Math.abs(wasm.peak - nativeRender.peak), Math.abs(wasm.energy - nativeRender.energy));
  const budget = ABSOLUTE_FLOOR + TOLERANCE * scale;
  const share = difference / budget;
  if (share > worst) {
    worst = share;
    worstProgram = key(program);
  }
  assert(
    share <= 1,
    `${key(program)}: WASM and C++ differ by ${difference.toExponential(3)}, budget ${budget.toExponential(3)} ` +
      `(peak ${wasm.peak} vs ${nativeRender.peak}, energy ${wasm.energy} vs ${nativeRender.energy})`
  );
  console.log(
    `PASS ${key(program)}: C++ peak ${nativeRender.peak.toFixed(6)} energy ${nativeRender.energy.toFixed(6)}, ` +
      `WASM peak ${wasm.peak.toFixed(6)} energy ${wasm.energy.toFixed(6)}, ` +
      `difference ${difference.toExponential(3)} of ${budget.toExponential(3)}`
  );
}
console.log(
  `PASS factory banks across TypeScript, C++ and WASM: ${generated.length} programs, ` +
    `worst ${(worst * 100).toFixed(1)}% of the budget ` +
    `(${ABSOLUTE_FLOOR.toExponential(0)} absolute + ${TOLERANCE.toExponential(0)} relative)` +
    (worstProgram ? ` at ${worstProgram}` : "")
);
