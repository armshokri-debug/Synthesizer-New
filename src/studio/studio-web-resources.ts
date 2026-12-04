/** Start downloading the renderer when Studio opens, before the first Play gesture. */
export function preloadStudioWasm(): void {
  if (typeof document === "undefined" || !document.head) return;
  const modules = ["studio.wasm"];
  if (import.meta.env?.VITE_MOWJ_SHARED_PREPARATION === "1" &&
      globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === "function") {
    modules.push("studio-shared-prepare.wasm", "studio-shared-attach.wasm");
  }
  for (const name of modules) {
    if (document.getElementById(`mowj-preload-${name}`)) continue;
    const link = document.createElement("link");
    link.id = `mowj-preload-${name}`;
    link.rel = "preload";
    link.as = "fetch";
    link.crossOrigin = "anonymous";
    link.href = new URL(`./shared-studio/${name}`, document.baseURI).href;
    document.head.append(link);
  }
}
