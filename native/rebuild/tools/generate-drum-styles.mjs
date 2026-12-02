import { registerHooks } from "node:module";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// SY-1 uses extensionless imports in its TypeScript sources. This is a
// build-time loader only. The VST3 consumes checked-in C++ constants.
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.includes("/src/") || !url.endsWith(".ts")) return result;
    // Some imports predate explicit TypeScript type imports in this project.
    const source = result.source.toString().replace(
      /import\s*\{([^}]+)\}\s*from\s*("[^"]+");/g, (_, names, sourcePath) =>
        'import { ' + names.split(",").map(s => s.trim())
          .filter(s => !["MachineDef", "ChoiceOption", "SectionDef", "DrumKitDef", "DrumStyleDef", "PresetDef", "KitVoices", "DrumPattern", "ClassicModel", "HitCtx"].includes(s)).join(", ") + ' } from ' + sourcePath + ';');
    return { ...result, source };
  },
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL && !/\.[a-z]+$/i.test(specifier)) {
      const url = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, context);
    }
    return next(specifier, context);
  }
});

const { synthDefaults } = await import("../../../src/engine/params.ts");
const ids = ["kerman", "bushehr", "rasht", "hormoz"];
const models = ["analog", "persian", "acoustic", "minimal", "tr909", "tr707", "tr606", "cr78", "lm80"];
const pads = ["kick", "snare", "clap", "ch", "oh", "tom", "rim", "bell"];
const suffixes = ["Tune", "Decay", "Tone", "Level", "Pan", "Color", "Drive", "Send"];
const fx = ["drive", "eqLow", "eqMid", "eqHigh", "delayTime", "delayFb", "delayMix", "revSize", "revMix", "chorusMix", "chorusRate", "chorusDepth", "volume"];
const rows = [];
const patterns = [];
for (let i=0;i<ids.length;++i) {
  const m=(await import(`../../../src/machines/${ids[i]}.ts`))[ids[i].toUpperCase()];
  for (const style of m.styles) {
    const kit=m.kits.find(k=>k.id===style.kit); if(!kit)throw Error(style.kit);
    const p={...synthDefaults(),...m.base,...kit.patch};
    const padData=pads.map(v=>`{${suffixes.map(s=>p[v+s]).join(",")},${models.indexOf(p[v+"Model"]||p.kitModel||m.drumModel||"analog")}}`);
    if(padData.some(s=>s.endsWith(",-1}")))throw Error(style.id);
    const bank=Array.from({length:8},(_,slot)=>{
      const pat=style.patterns[slot];
      const cells=pads.flatMap(v=>Array.from({length:16},(_,step)=>{
        const state=pat?.steps[v]?.[step]??0, roll=pat?.roll?.[v]?.[step]??1, flam=pat?.flam?.[v]?.[step]??0, prob=pat?.prob?.[v]?.[step]??100;
        if (![0,1,2,3].includes(state)||roll<1||roll>4||![0,1].includes(flam)||![25,50,75,100].includes(prob)) throw Error(style.id);
        return state | ((roll-1)<<2) | (flam<<4) | ((prob/25-1)<<5);
      }));
      return `{${pat?.len??16}, {${cells.join(',')}}}`;
    });
    patterns.push(`  {{${bank.join(',')}}},`);
    rows.push(`  {${i},${JSON.stringify(style.id)},${JSON.stringify(m.name+" / "+style.name)},${style.bpm},${style.swing??p.drumSwing},${style.accent??p.drumAccent},${p.drumGlue}, {{${padData.join(",")}}}, {${fx.map(k=>p[k]).join(",")}}},`);
  }
}
writeFileSync(new URL("../drum_styles.hpp",import.meta.url),`// Generated from original drum kits and styles.
#pragma once
#include <array>
namespace sy1::rebuild {
struct DrumStylePad { double tune,decay,tone,level,pan,color,drive,send; int model; };
struct DrumStyle { int machine; const char* id; const char* name; double bpm,swing,accent,glue; std::array<DrumStylePad,8> pads; std::array<double,13> fx; };
inline constexpr const char* drumStyleFxKeys[]={${fx.map(JSON.stringify).join(",")}};
inline constexpr DrumStyle drumStyles[]={
${rows.join("\n")}
};
inline constexpr int drumStyleCount=sizeof drumStyles/sizeof *drumStyles;
}
`);
console.log(rows.length+" drum styles");

writeFileSync(new URL("../drum_patterns.hpp",import.meta.url),`// Generated from original factory rhythm banks.
#pragma once
#include <array>
#include <cstdint>
namespace sy1::rebuild {
struct DrumPattern { int length=16; std::array<uint8_t,128> cells{}; };
inline constexpr std::array<DrumPattern,8> factoryDrumPatterns[]={
${patterns.join("\n")}
};
}
`);
