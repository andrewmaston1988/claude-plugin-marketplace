// `--name value`, and nothing else: the flag reader every command module shares.
export function getFlag(name, args) {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
}

// Every value of a repeatable `--name value` flag, in order.
export function getFlags(name, args) {
  return args.flatMap((a, i) => (a === `--${name}` && args[i + 1] !== undefined ? [args[i + 1]] : []));
}
