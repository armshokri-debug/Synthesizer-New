/**
 * Instrument faceplate page state.
 *
 * Every machine layout hides the `.synth-sec` elements that are not marked
 * `.is-on-page`, and both the standalone faceplate and the Studio instrument
 * page render that same section markup from `renderOriginalFaceplate`. The
 * page filter therefore has to be applied on both hosts: a section rendered
 * into the Studio page without this mark is hidden, which also hides its keys
 * and makes the faceplate look unresponsive.
 *
 * The logic lives here, in a module with no DOM at import time, so both hosts
 * share one implementation without pulling a document or a window into
 * consumers that only render markup.
 */

/**
 * Mark the sections one page shows and update the matching tabs.
 *
 * `pages` is the page order of the machine that rendered the panel; when it is
 * empty the order is taken from the sections themselves, which lets the Studio
 * host validate its filter against the track's own markup.
 */
export function markPanelPage(
  panel: HTMLElement | null,
  page: string,
  pages: readonly string[],
  alsoShow?: string
): void {
  if (!panel) return;
  const ids = pages.length
    ? pages
    : [...new Set([...panel.querySelectorAll<HTMLElement>(".synth-sec")]
        .map((el) => el.getAttribute("data-page") || "")
        .filter(Boolean))];
  const valid = page === "all" || !ids.length || ids.includes(page) ? page : ids[0] ?? "all";
  panel.setAttribute("data-page", valid);

  const active = new Set<string>(valid === "all" ? ids : [valid]);
  if (valid !== "all" && alsoShow && alsoShow !== valid) active.add(alsoShow);

  const visible: HTMLElement[] = [];
  panel.querySelectorAll<HTMLElement>(".synth-sec").forEach((el) => {
    const on = active.has(el.getAttribute("data-page") || "");
    el.classList.toggle("is-on-page", on);
    el.classList.remove("is-page-first");
    if (on) visible.push(el);
  });
  if (visible[0]) visible[0].classList.add("is-page-first");
  panel.setAttribute("data-count", String(visible.length));

  panel.querySelectorAll<HTMLElement>(".synth-tab").forEach((t) => {
    const pg = t.getAttribute("data-page") || "";
    t.classList.toggle("active", valid === "all" ? pg === "all" : active.has(pg));
    t.setAttribute("aria-selected", pg === valid ? "true" : "false");
  });
}

/** Apply the page filter to the Studio instrument host. */
export function applyInstrumentHostPage(host: HTMLElement, page: string): void {
  markPanelPage(host.querySelector<HTMLElement>(".synth-panel"), page, []);
}
