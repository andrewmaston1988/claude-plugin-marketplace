// Parses a checked-in hook command:
//   "<wrapper>" <event> <posture> <host> <target> [argv...]
// The executable path is the only quoted token; the rest are fixed tokens with
// no spaces. Returns null when the command does not have that shape.
export function parseHookCommand(command) {
  if (typeof command !== "string") return null;
  const match = /^"([^"]+)"\s+(\S.*)$/.exec(command.trim());
  if (!match) return null;
  const [event, posture, host, target, ...argv] = match[2].trim().split(/\s+/);
  if (!event || !posture || !host || !target) return null;
  return { wrapper: match[1], event, posture, host, target, argv };
}
