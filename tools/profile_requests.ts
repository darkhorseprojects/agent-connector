type Profile = {
  readyMs: number;
  activeMs: number;
  totalMs: number;
  stageTimings: { stage: string; receivedMs: number }[];
  droppedStages: number;
  firstOutputReceivedMs?: number;
  firstSendStartedMs?: number;
  firstSendCompletedMs?: number;
};
type RecordLine = { id: string; caseName?: string; profile?: Profile };

if (Deno.args.length !== 1) throw new Error("usage: deno run --allow-read tools/profile_requests.ts REQUESTS.jsonl");
const records = (await Deno.readTextFile(Deno.args[0])).split("\n").filter(Boolean).map((line) =>
  JSON.parse(line) as RecordLine
).filter((row) => row.profile);
if (!records.length) throw new Error("no profile records found");
const groups = new Map<string, RecordLine[]>();
for (const row of records) {
  const name = row.caseName ?? "connector";
  const selected = groups.get(name) ?? [];
  selected.push(row);
  groups.set(name, selected);
}
for (const [group, rows] of groups) {
  console.log(group);
  for (
    const [label, select] of [
      ["ready", (p: Profile) => p.readyMs],
      ["queue + grant", (p: Profile) => p.activeMs - p.readyMs],
      ["first output received", (p: Profile) => p.firstOutputReceivedMs],
      ["first Discord send", (p: Profile) => p.firstSendStartedMs],
      ["first Discord delivery", (p: Profile) => p.firstSendCompletedMs],
      ["total", (p: Profile) => p.totalMs],
    ] as const
  ) {
    const values = rows.map((row) => select(row.profile!)).filter((value): value is number => value !== undefined).sort(
      (a, b) => a - b,
    );
    if (values.length) {
      console.log(
        `  ${label}: n=${values.length} p50=${values[Math.ceil(values.length * 0.5) - 1].toFixed(1)}ms p95=${
          values[Math.ceil(values.length * 0.95) - 1].toFixed(1)
        }ms`,
      );
    }
  }
}
for (const row of records) {
  console.log(
    JSON.stringify({ id: row.id, droppedStages: row.profile!.droppedStages, stages: row.profile!.stageTimings }),
  );
}
