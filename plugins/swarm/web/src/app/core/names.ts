/** Names as a person would say them. The exact ids stay in the agent's details. */
export function humanLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const isCommit = (part: string) => /^[0-9a-f]{7,12}$/.test(part) && /\d/.test(part);

/** "review-tutorial-and-handler-2d8fbb4-bbd9526-2" becomes "Review tutorial and handler, run 2". */
export function runTitle(name: string): string {
  const [, stem, nth] = /^(.*?)(?:-(\d+))?$/.exec(name) ?? [name, name];
  const words = stem.split('-').filter((part) => !isCommit(part)).join('-');
  const again = nth && Number(nth) > 1 ? `, run ${nth}` : '';
  return (humanLabel(words) || name) + again;
}

export const modelName = (model: string): string => model.replace(/:(\d+-)?cloud$/, '');
