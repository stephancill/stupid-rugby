// The incident shape the app's summary endpoint returns (`Incident` in src/worldrugby.ts,
// restated so the clipper doesn't pull in the shared code's dependencies).
type Incident = {
  kind: "try" | "conversion" | "penalty" | "drop-goal" | "yellow-card" | "red-card";
  team: "home" | "away";
  secs: number;
  clock: string;
  player: string | null;
};

export type SeenIncident = Incident & {
  // Same key the match page computes, to put a clip on its timeline row.
  key: string;
  // Wall-clock time (ms) the clipper first saw it: the moment a clip is centred on. For
  // scores, when the score changed (see `watchLive`), not when the incident was listed.
  firstSeen: number;
  // When it appeared in the incident list.
  listedAt: number;
  // "score": timed by the score change it accounts for. "listed": timed by when it was
  // listed (cards, replays, or no score change found).
  timedBy: "score" | "listed";
};

type Side = { name: string; score: number };
type Summary = { match: { phase: string; home: Side; away: Side }; incidents: Incident[] };

// What each scoring incident adds. A try with no scorer is a penalty try (7, no conversion).
function points({ incident }: { incident: Incident }) {
  switch (incident.kind) {
    case "try":
      return incident.player === null ? 7 : 5;
    case "conversion":
      return 2;
    case "penalty":
    case "drop-goal":
      return 3;
    default:
      return 0;
  }
}

// A team's score going up between two polls. `at` is null for points already on the board
// when watching started.
type ScoreChange = {
  team: "home" | "away";
  at: number | null;
  remaining: number;
  // Match clock (secs) of the latest score that claimed it: the one `at` is closest to.
  latestSecs: number;
};

// Kind, side and clock second: the scorer's name is left out because it can be filled in
// after the incident first appears.
export const incidentKey = ({ incident }: { incident: Incident }) =>
  `${incident.kind}:${incident.team}:${incident.secs}`;

async function fetchSummary({ api, matchId }: { api: string; matchId: string }) {
  const res = await fetch(`${api}/api/matches/${matchId}/summary`);
  if (!res.ok) throw new Error(`summary ${matchId}: HTTP ${res.status}`);
  return (await res.json()) as Summary;
}

// Turns successive summaries of one match into new incidents, each timed.
//
// Incidents already there on the first summary happened before recording started, so they
// are recorded as seen but not reported.
//
// World Rugby's incident list can trail the score by minutes (a Premiership try at 10:54
// was listed 13 minutes after the score had it), so a clip centred on the listing would
// show the wrong moment. Scores are fresh, so each scoring incident is timed by the score
// change it accounts for: the earliest change for its team with points left to claim.
// Points on the board before watching started are a change with no time; an incident that
// claims those happened before recording and is not reported. Cards don't score, so they
// are timed by their listing.
//
// One change can hold several scores (a try and its conversion landing in one poll, a
// minute apart on the pitch). The change is when the last of them was on the board, so
// each earlier one is moved back by its match-clock gap to the last (over a minute or two
// the clock runs close to real time).
export function createIncidentTracker() {
  const seen = new Set<string>();
  const changes: ScoreChange[] = [];
  const scores = { home: 0, away: 0 };
  let first = true;

  // The score change this incident accounts for, or undefined if no change has room for
  // it (scores corrected down, or the incident listed before the score moved).
  function claim({ incident }: { incident: Incident }): ScoreChange | undefined {
    const pts = points({ incident });
    const change = changes.find((c) => c.team === incident.team && c.remaining >= pts);
    if (!change) return undefined;
    change.remaining -= pts;
    change.latestSecs = Math.max(change.latestSecs, incident.secs);
    return change;
  }

  return function update({ summary, now }: { summary: Summary; now: number }): SeenIncident[] {
    for (const team of ["home", "away"] as const) {
      const score = summary.match[team].score;
      if (score > scores[team]) {
        // On the first summary, points the listed incidents don't account for are still
        // pre-recording: it's their listing that lags.
        changes.push({
          team,
          at: first ? null : now,
          remaining: score - scores[team],
          latestSecs: 0,
        });
      }
      scores[team] = score;
    }
    const claimed: { incident: Incident; key: string; change: ScoreChange | undefined }[] = [];
    for (const incident of summary.incidents) {
      const key = incidentKey({ incident });
      if (seen.has(key)) continue;
      seen.add(key);
      const change = points({ incident }) > 0 ? claim({ incident }) : undefined;
      if (first || change?.at === null) continue;
      claimed.push({ incident, key, change });
    }
    first = false;
    // Times are set once every incident in this summary has claimed its change, so a try
    // knows about the conversion that shares it.
    return claimed.map(({ incident, key, change }) => ({
      ...incident,
      key,
      firstSeen: change?.at ? change.at - (change.latestSecs - incident.secs) * 1000 : now,
      listedAt: now,
      timedBy: change ? "score" : "listed",
    }));
  };
}

// Live: polls the app's summary endpoint (cached 10s at the proxy for live matches) and
// reports new incidents (see createIncidentTracker).
export function watchLive({
  api,
  matchId,
  pollMs,
  onIncident,
  onMatch,
}: {
  api: string;
  matchId: string;
  pollMs: number;
  onIncident: (incident: SeenIncident) => void;
  onMatch: (match: Summary["match"]) => void;
}) {
  const update = createIncidentTracker();
  async function poll() {
    try {
      const summary = await fetchSummary({ api, matchId });
      onMatch(summary.match);
      for (const incident of update({ summary, now: Date.now() })) {
        if (incident.timedBy === "listed" && points({ incident }) > 0) {
          console.warn(`[incidents ${matchId}] ${incident.key}: no score change to time it by`);
        }
        onIncident(incident);
      }
    } catch (error) {
      console.error(`[incidents ${matchId}] ${(error as Error).message}`);
    }
  }
  void poll();
  const timer = setInterval(poll, pollMs);
  return { stop: () => clearInterval(timer) };
}

// Replay: takes a finished match's incidents and reports each one `secs / speed` seconds
// after start (half-time skipped), to exercise the pipeline when no match is live.
export async function watchReplay({
  api,
  matchId,
  speed,
  onIncident,
  onMatch,
}: {
  api: string;
  matchId: string;
  speed: number;
  onIncident: (incident: SeenIncident) => void;
  onMatch: (match: Summary["match"]) => void;
}) {
  const summary = await fetchSummary({ api, matchId });
  onMatch(summary.match);
  const startedAt = Date.now();
  const timers = summary.incidents.map((incident) =>
    setTimeout(
      () => {
        const now = Date.now();
        onIncident({
          ...incident,
          key: incidentKey({ incident }),
          firstSeen: now,
          listedAt: now,
          timedBy: "listed",
        });
      },
      (incident.secs * 1000) / speed,
    ),
  );
  console.log(
    `[incidents ${matchId}] replaying ${summary.incidents.length} incidents over ` +
      `${Math.round((summary.incidents.at(-1)?.secs ?? 0) / speed)}s from ${new Date(startedAt).toLocaleTimeString()}`,
  );
  return { stop: () => timers.forEach(clearTimeout) };
}
