// `swarm validate` is gone: the preview lives on `swarm run`, so a remembered
// command has to name its replacement in one round trip.
import { err } from "../src/ui.mjs";

export async function cmdValidate(rest) {
  const ref = rest[0] ?? "<plan.json | name>";
  err(`swarm: validate is gone — run \`swarm run ${ref}\``);
  return 1;
}
