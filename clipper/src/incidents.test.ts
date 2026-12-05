import assert from "node:assert/strict";
import { test } from "node:test";
import { createIncidentTracker } from "./incidents.ts";

type Kind = "try" | "conversion" | "penalty" | "drop-goal" | "yellow-card" | "red-card";
const inc = (kind: Kind, team: "home" | "away", secs: number, player: string | null = "P") => ({
  kind,
  team,
  secs,
  clock: "",
  player,
});
const summary = (home: number, away: number, incidents: ReturnType<typeof inc>[]) => ({
  match: { phase: "live", home: { name: "H", score: home }, away: { name: "A", score: away } },
  incidents,
});

test("first summary is the baseline: nothing reported", () => {
  const update = createIncidentTracker();
  assert.deepEqual(
    update({
      summary: summary(7, 0, [inc("try", "home", 100), inc("conversion", "home", 160)]),
      now: 0,
    }),
    [],
  );
});

test("a score listed promptly is timed by its score change", () => {
  const update = createIncidentTracker();
  update({ summary: summary(0, 0, []), now: 0 });
  update({ summary: summary(0, 5, []), now: 10_000 }); // score moves, incident not listed yet
  const [t] = update({ summary: summary(0, 5, [inc("try", "away", 300)]), now: 20_000 });
  assert.equal(t?.timedBy, "score");
  assert.equal(t?.firstSeen, 10_000);
  assert.equal(t?.listedAt, 20_000);
});

test("a late-listed score from before watching started is not reported", () => {
  // The live case: 17-0 on the board with only 12 points listed; the 5-point try listed later.
  const update = createIncidentTracker();
  update({
    summary: summary(17, 0, [
      inc("try", "home", 100),
      inc("conversion", "home", 160),
      inc("try", "home", 400),
    ]),
    now: 0,
  });
  assert.deepEqual(update({ summary: summary(17, 0, [inc("try", "home", 654)]), now: 60_000 }), []);
});

test("try and conversion inside one poll share the 7-point change", () => {
  const update = createIncidentTracker();
  update({ summary: summary(0, 0, []), now: 0 });
  const out = update({
    summary: summary(7, 0, [inc("try", "home", 500), inc("conversion", "home", 560)]),
    now: 10_000,
  });
  assert.deepEqual(
    out.map((x) => [x.kind, x.timedBy, x.firstSeen]),
    [
      // The change is pinned to the conversion; the try was 60s of match clock earlier.
      ["try", "score", -50_000],
      ["conversion", "score", 10_000],
    ],
  );
});

test("scores are matched in order, per team", () => {
  const update = createIncidentTracker();
  update({ summary: summary(0, 0, []), now: 0 });
  update({ summary: summary(3, 0, []), now: 10_000 });
  update({ summary: summary(3, 3, []), now: 20_000 });
  update({ summary: summary(6, 3, []), now: 30_000 });
  const out = update({
    summary: summary(6, 3, [
      inc("penalty", "home", 100),
      inc("penalty", "away", 200),
      inc("penalty", "home", 300),
    ]),
    now: 40_000,
  });
  assert.deepEqual(
    out.map((x) => [x.team, x.firstSeen]),
    [
      ["home", 10_000],
      ["away", 20_000],
      ["home", 30_000],
    ],
  );
});

test("penalty try counts 7; cards are timed by listing", () => {
  const update = createIncidentTracker();
  update({ summary: summary(0, 0, []), now: 0 });
  const out = update({
    summary: summary(0, 7, [inc("try", "away", 900, null), inc("yellow-card", "home", 900)]),
    now: 10_000,
  });
  assert.deepEqual(
    out.map((x) => [x.kind, x.timedBy]),
    [
      ["try", "score"],
      ["yellow-card", "listed"],
    ],
  );
});

test("an incident listed before its score moves falls back to its listing time", () => {
  const update = createIncidentTracker();
  update({ summary: summary(0, 0, []), now: 0 });
  const [t] = update({ summary: summary(0, 0, [inc("penalty", "home", 100)]), now: 10_000 });
  assert.equal(t?.timedBy, "listed");
});
