// Run: node --experimental-strip-types --test ui/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { barSeconds, fillScore, repeatScore } from "../src/score.ts";

const HUM = "X:1\nT:Hummed melody\nM:4/4\nL:1/16\nQ:1/4=120\nK:G\nG4 A4 B4 G4 | d16 |]\n";

test("bar length from metre and tempo", () => {
  assert.equal(barSeconds(HUM), 2);
  assert.equal(barSeconds("M:3/4\nQ:1/4=90\nK:C\n"), 2);
  assert.equal(barSeconds("M:C\nQ:1/4=96\nK:C\n"), 2.5);
  assert.equal(barSeconds("M:6/8\nQ:3/8=60\nK:C\n"), 2);
  assert.equal(barSeconds("K:C\nCDEF|"), null);
});

test("a single voice repeats with one final barline", () => {
  const out = repeatScore(HUM, 3);
  assert.equal(out.split("G4 A4 B4 G4").length - 1, 3);
  assert.equal(out.split("|]").length - 1, 1);
  assert.ok(out.trimEnd().endsWith("d16 |]"));
  assert.ok(out.startsWith("X:1\nT:Hummed melody\nM:4/4\nL:1/16\nQ:1/4=120\nK:G\n"));
});

test("voices repeat separately", () => {
  const abc = 'X:1\nM:C\nL:1/8\nQ:1/4=96\nV: Lead clef=treble\nV: Pad clef=bass\nK:G\nV: Lead\n"G"G2 B2 d4 |]\nV: Pad\n[G,B,D]8 |]\n';
  const out = repeatScore(abc, 2);
  const lead = out.indexOf("V: Lead\n");
  const pad = out.indexOf("V: Pad\n");
  assert.ok(lead > 0 && pad > lead);
  assert.equal(out.slice(lead, pad).split("d4").length - 1, 2);
  assert.equal(out.slice(pad).split("[G,B,D]8").length - 1, 2);
  assert.equal(out.split("|]").length - 1, 2);
});

test("fill only when the track is longer", () => {
  assert.equal(fillScore(HUM, 4, 4).repeats, 1);
  assert.equal(fillScore(HUM, 4, 2).repeats, 1);
  assert.equal(fillScore(HUM, 4, 12).repeats, 3);
  assert.equal(fillScore(HUM, 4, 13).repeats, 4);
});
