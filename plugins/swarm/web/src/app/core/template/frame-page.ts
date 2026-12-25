// The page a template runs in: the policy, then the `swarm` script, then the template.
// Imports nothing, so the browser tests can load this file in Node as it is.

/** The dashboard's variables a template can use. Template authors are given the same list, and a test compares the two. */
export const PAGE_VARIABLES = [
  '--ground', '--surface', '--surface-2', '--ink', '--muted', '--rule', '--accent', '--run',
  '--ok', '--ok-ink', '--ok-bg', '--warn', '--warn-bg', '--bad', '--bad-ink', '--bad-bg',
  '--sans', '--mono', '--gutter',
] as const;

/** The most of an error's text the dashboard shows. */
export const ERROR_LENGTH = 300;

export const FRAME_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const BASE_STYLE = `
body { margin: 0; padding: 12px var(--gutter) 24px; font: 16px/1.4 var(--sans); font-variant-numeric: tabular-nums; }
html { background: var(--ground); color: var(--ink); }
`;

const SWARM_SCRIPT = `
(() => {
  const dashboard = parent;
  const say = (message) => dashboard.postMessage(message, '*');
  const fail = (error) => say({ kind: 'error', text: String(error?.message ?? error).slice(0, ${ERROR_LENGTH}) });
  const listeners = [];
  const answers = new Map();
  let run = null;
  let height = 0;

  const call = (fn) => {
    try { fn(run); } catch (error) { fail(error); }
  };
  // Nothing before the first run, so the frame is not shown half drawn.
  const measure = () => {
    if (!run) return;
    const next = Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, document.body?.scrollHeight ?? 0));
    if (next !== height) say({ kind: 'height', height: (height = next) });
  };
  const waiting = (id) => ({
    id, task: null, state: 'waiting', word: 'Waiting', model: null, provider: null,
    startedMs: null, finishedMs: null, answer: null, error: null,
  });

  const receive = {
    look({ variables, scheme }) {
      const { style } = document.documentElement;
      style.colorScheme = scheme;
      for (const [name, value] of Object.entries(variables)) style.setProperty(name, value);
    },
    font({ faces }) {
      for (const { family, bytes, ...about } of faces) {
        new FontFace(family, bytes, about).load().then((face) => document.fonts.add(face)).then(measure, () => {});
      }
    },
    run({ name, state, agents, changed }) {
      for (const [id, answer] of changed) answers.set(id, answer);
      const all = agents.map((agent) => ({ ...agent, answer: answers.get(agent.id) ?? null }));
      run = {
        name, state, agents: all,
        agent: (id) => all.find((agent) => agent.id === id) ?? waiting(id),
        agentsOf: (task) => all.filter((agent) => agent.task === task),
      };
      listeners.forEach(call);
      measure();
    },
  };

  window.swarm = Object.freeze({
    onUpdate(fn) {
      listeners.push(fn);
      if (run) { call(fn); measure(); }
    },
    open: (id) => say({ kind: 'open', id: String(id) }),
  });

  addEventListener('message', ({ source, data }) => {
    if (source === dashboard && Object.hasOwn(receive, data?.kind)) receive[data.kind](data);
  });
  addEventListener('error', (event) => fail(event.message));
  addEventListener('unhandledrejection', (event) => fail(event.reason));
  const watch = new ResizeObserver(measure);
  watch.observe(document.documentElement);
  addEventListener('DOMContentLoaded', () => watch.observe(document.body));
  say({ kind: 'ready' });
})();
`;

/** The doctype is first because a policy before it would put every template in the browser's old layout mode. */
export function framePage(template: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><style>${BASE_STYLE}</style><script>${SWARM_SCRIPT}</script>\n${template}`;
}
