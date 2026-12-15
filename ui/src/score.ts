// Pure helpers for ABC scores sent to Flash. No DOM, so they can be tested
// with plain node (see ui/src/score.test.ts).

/** Seconds per bar from an ABC header (M: and Q:), or null when unknown. */
export function barSeconds(abc: string): number | null {
  const meter = /^M:\s*(C\|?|\d+\/\d+)/m.exec(abc)?.[1];
  const tempo = /^Q:\s*(?:(\d+)\/(\d+)\s*=\s*)?(\d+(?:\.\d+)?)/m.exec(abc);
  if (!meter || !tempo) return null;
  const [num, den] = meter === "C" ? [4, 4] : meter === "C|" ? [2, 2] : meter.split("/").map(Number);
  // Q:1/4=100 counts quarter notes; a bare Q:100 is taken as quarters too.
  const beatNote = tempo[1] && tempo[2] ? Number(tempo[1]) / Number(tempo[2]) : 1 / 4;
  const bpm = Number(tempo[3]);
  if (!num || !den || !bpm) return null;
  const barWhole = num / den; // bar length in whole notes
  return (barWhole / beatNote) * (60 / bpm);
}

const HEADER = /^[A-Za-z]:/;

/**
 * Repeat a score's music `times` times, voice by voice, so a short melody
 * fills a longer track. The header (up to and including K:) is kept once.
 * Inline voice lines (`V: Lead`) and comments are kept with their music.
 */
export function repeatScore(abc: string, times: number): string {
  const n = Math.max(1, Math.floor(times));
  if (n === 1) return abc;
  const lines = abc.replace(/\r\n/g, "\n").split("\n");
  const k = lines.findIndex((l) => /^K:/.test(l));
  if (k < 0) return abc;
  const head = lines.slice(0, k + 1);
  const body = lines.slice(k + 1);
  // Group the body by voice, keeping order of first appearance.
  const order: string[] = [];
  const voices = new Map<string, string[]>();
  let current = "";
  for (const line of body) {
    const v = /^V:\s*(\S+)/.exec(line);
    if (v) {
      current = v[1] ?? "";
      if (!voices.has(current)) {
        voices.set(current, []);
        order.push(current);
      }
      continue;
    }
    if (!voices.has(current)) {
      voices.set(current, []);
      order.push(current);
    }
    if (line.trim()) voices.get(current)!.push(line);
  }
  const out = [...head];
  for (const v of order) {
    const music = voices.get(v)!;
    if (!music.some((l) => !HEADER.test(l) && !l.startsWith("%"))) continue;
    if (v) out.push(`V: ${v}`);
    // The final barline closes the piece only on the last pass.
    const open = music.map((l) => l.replace(/\|\]\s*$/, "|"));
    for (let i = 0; i < n; i++) out.push(...(i === n - 1 ? music : open));
  }
  return out.join("\n") + "\n";
}

/**
 * The score to send for a track `target` seconds long, from one that lasts
 * `length` seconds: repeated whole when the track is longer, unchanged when
 * it is shorter (Flash stops at `duration`).
 */
export function fillScore(abc: string, length: number, target: number): { abc: string; repeats: number } {
  if (!(length > 0) || !(target > length * 1.05)) return { abc, repeats: 1 };
  const repeats = Math.ceil(target / length - 0.05);
  return { abc: repeatScore(abc, repeats), repeats };
}
