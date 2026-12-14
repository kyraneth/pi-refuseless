// Documentation helper: input is a saved, authenticated GET /v1/models response.
import { readFile } from "node:fs/promises";
// Pi's thinking-level vocabulary, as mapped by src/catalog.ts LEVELS.
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const { data } = JSON.parse(await readFile(process.argv[2], "utf8"));
console.log(
  "| Model | Pi cycle / wire values | Default |\n| --- | --- | --- |",
);
for (const m of data)
  console.log(
    `| \`${m.id}\` | ${LEVELS.filter((l) => m.reasoning_efforts?.includes(l)).join(" → ")} | ${m.reasoning_default ?? "unspecified"} |`,
  );
