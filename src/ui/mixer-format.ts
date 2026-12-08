/**
 * Mixer formatting helpers shared by the mixer view, mixer interactions and
 * their regression tests. Pure functions only — no DOM access.
 *
 * The dB law is the existing product law and must not change: track faders
 * show amplitude dB (20·log10), the master fader shows power dB (20·log10(v²)),
 * and silence is rendered as -∞ dB.
 */

export function fmtDb(vol: number): string {
  if (vol <= 0.001) return "-∞ dB";
  const db = 20 * Math.log10(vol);
  return `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB`;
}

export function fmtPan(pan: number): string {
  if (Math.abs(pan) < 0.04) return "C";
  return pan < 0 ? `L${Math.round(-pan * 100)}` : `R${Math.round(pan * 100)}`;
}

/** Human-readable pan for assistive technology ("center", "left 50", "right 50"). */
export function fmtPanSpoken(pan: number): string {
  if (Math.abs(pan) < 0.04) return "center";
  return pan < 0 ? `left ${Math.round(-pan * 100)}` : `right ${Math.round(pan * 100)}`;
}

/** Parse a typed dB value ("-6", "-6.5dB", "-inf", "-∞") into a linear fader volume. */
export function volumeFromDbText(text: string): number | null {
  const cleaned = text.trim().toLowerCase().replace(/db$/, "").trim().replace(",", ".");
  if (!cleaned) return null;
  if (cleaned === "-inf" || cleaned === "-infinity" || cleaned === "-∞") return 0;
  const db = Number(cleaned);
  if (!Number.isFinite(db)) return null;
  return volumeFromDb(db);
}

/** Linear fader volume for a dB request, clamped to the product fader range. */
export function volumeFromDb(db: number): number {
  const clamped = Math.min(0, Math.max(-60, db));
  if (clamped <= -60) return 0.001;
  const vol = Math.pow(10, clamped / 20);
  return Math.round(vol * 1000) / 1000;
}

/** Amplitude dB of a fader volume; silence reports exactly the -60 dB floor. */
export function dbFromVolume(vol: number): number {
  if (!Number.isFinite(vol) || vol <= 0.001) return -60;
  return Math.max(-60, Math.min(0, 20 * Math.log10(vol)));
}

/**
 * Keyboard fader/pan steps. Volume steps are in dB (shift = fine ±0.5 dB,
 * page keys = ±1 dB); pan steps are linear slider units (shift = ±0.05).
 * Returns null for every unhandled key so native range behaviour survives.
 */
export function faderKeyStep(
  type: "volume" | "pan",
  key: string,
  shift: boolean
): number | null {
  if (type === "volume") {
    if (shift && key === "ArrowUp") return 0.5;
    if (shift && key === "ArrowDown") return -0.5;
    if (key === "PageUp") return 1;
    if (key === "PageDown") return -1;
    return null;
  }
  if (shift && key === "ArrowLeft") return -0.05;
  if (shift && key === "ArrowRight") return 0.05;
  return null;
}

/** Two taps/two clicks on the same mixer target within the gap count as one double-tap. */
export function isDoubleTap(
  last: { key: string; t: number } | null,
  key: string,
  now: number,
  maxGapMs = 350
): boolean {
  return !!last && last.key === key && now - last.t <= maxGapMs;
}

/** Master uses a squared gain law, so invert the amplitude before applying the fader. */
export function masterVolumeFromDbText(text: string): number | null {
  const amplitude = volumeFromDbText(text);
  return amplitude === null ? null : Math.sqrt(amplitude);
}
