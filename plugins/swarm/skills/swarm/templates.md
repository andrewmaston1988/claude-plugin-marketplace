# Templates: a page of your own for a run's answers

A template is one ordinary HTML file with its own styles and script. The dashboard shows it on the
run's screen, gives it the agents' states and answers, and gives them again whenever one changes.
Swarm never knows what the answers mean; the template does.

## From nothing to a page on the dashboard

1. Copy `template-starter.html`, which sits beside this file, to a new name: `review-board.html`.
2. Change it. The sections below say what it is given and what is blocked.
3. Save it: `swarm template --author review-board.html`. This checks the file and prints its name,
   such as `review-board-3f9a1c`. A saved page never changes: edit the file, save it again, and you
   get a new name. Old runs keep the page they were started with.
4. Name it once in the manifest, at the top level, with the tasks it reads:

   ```json
   {
     "template": {"use": "review-board-3f9a1c", "reads": ["find-bugs", "check-bugs"]},
     "tasks": [
       { "id": "find-bugs", "provider": "ollama", "model": "glm-5.3:cloud", "prompt": "…" },
       { "id": "check-bugs", "after": ["find-bugs"], "provider": "ollama", "model": "glm-5.3:cloud", "prompt": "…" }
     ]
   }
   ```

   Write the name out in full; `{{args.…}}` is not filled in here. A child manifest cannot set a
   template, because the parent owns the run.
5. Run it. The run's screen gets a slider: **Agents**, and your page's `<title>`.

Keep the HTML file beside whatever ships the manifest. On another machine, save it there once; the
same file gives the same name.

## What the page is given

Call `swarm.onUpdate(fn)`. It runs `fn(run)` when the run first arrives and after every change.
Draw the whole page from `run` each time; do not keep your own copy.

| Field | Meaning |
|---|---|
| `run.name` | the run's name |
| `run.state` | `running`, `finished`, `failed` (it ended and an agent failed, was blocked or was stopped by a limit), `stopped` (by hand) or `cut off` (swarm itself died) |
| `run.agents` | every agent of the tasks in `reads`, in run order |
| `run.agent(id)` | one agent. Always an object: one that has not started has `state: "waiting"` and `answer: null` |
| `run.agentsOf(task)` | every agent of one task: the copies of a `forEach`, or the agents inside a child run |

Each agent has all of these. A value that is not known is `null`.

| Field | Meaning |
|---|---|
| `id`, `task` | its id, and the id of the task in `reads` it belongs to |
| `state` | `waiting`, `working`, `blocked`, `failed` or `done`. Test this one |
| `word` | what the dashboard calls that state, such as `Timed out`. Show this one |
| `model`, `provider` | what it runs on |
| `startedMs`, `finishedMs` | times, as milliseconds since 1970 |
| `answer` | `null` until it finishes, then an object, a list or text |
| `error` | why it failed, as text |

`answer` is an object or a list when the agent's answer is JSON, or text around one block of JSON.
Anything else is text, so expect text even from an agent you asked for JSON.

`swarm.open(id)` opens that agent in the dashboard, with its prompt and full answer.

## Colours and font

The page starts with the dashboard's font, text colour, background and side margins. These CSS variables follow
its light and dark modes:

| Variable | Use |
|---|---|
| `--ground` | the page behind everything |
| `--surface`, `--surface-2` | a panel, and a panel on a panel |
| `--ink`, `--muted` | text, and quieter text |
| `--rule` | thin lines |
| `--accent` | links and what is picked |
| `--run` | working now |
| `--ok`, `--ok-ink`, `--ok-bg` | good: a mark, text, a background |
| `--warn`, `--warn-bg` | needs a look: a mark, a background |
| `--bad`, `--bad-ink`, `--bad-bg` | wrong: a mark, text, a background |
| `--sans`, `--mono` | the two fonts |
| `--gutter` | the space at the sides, already set on `body` |

## Three pieces to start from

**A list, with a second agent's verdict beside each item.** Here `find-bugs` answers
`{"bugs": [{"file": "…", "what": "…"}]}` and `check-bugs` answers
`{"verdicts": [{"bug": 0, "real": true}]}`.

```html
<title>Bugs</title>
<ul id="bugs"></ul>
<script>
  const verdictOf = (run, i) => {
    const verdicts = run.agent('check-bugs').answer?.verdicts;
    return Array.isArray(verdicts) ? verdicts.find((v) => v.bug === i) : undefined;
  };
  swarm.onUpdate((run) => {
    const bugs = run.agent('find-bugs').answer?.bugs;
    const rows = (Array.isArray(bugs) ? bugs : []).map((bug, i) => {
      const verdict = verdictOf(run, i);
      const row = document.createElement('li');
      row.textContent = `${bug.what}: ${verdict ? (verdict.real ? 'real' : 'not a bug') : 'not checked yet'}`;
      row.className = verdict ? (verdict.real ? 'real' : 'wrong') : '';
      return row;
    });
    document.getElementById('bugs').replaceChildren(...rows);
  });
</script>
```

**A look that depends on that verdict.** The class set above does it:

```html
<style>
  .real { color: var(--bad-ink); }
  .wrong { color: var(--muted); text-decoration: line-through; }
</style>
```

**Lines between agents.** An `svg` behind the boxes, drawn again after each update:

```html
<style>
  #map { position: relative; display: flex; gap: 48px; flex-wrap: wrap; }
  #map svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  #map path { stroke: var(--rule); fill: none; }
</style>
<div id="map"><svg></svg></div>
<script>
  const map = document.getElementById('map');
  const links = [['find-bugs', 'check-bugs']];
  function draw() {
    const from = map.getBoundingClientRect();
    const paths = links.map(([a, b]) => {
      const [p, q] = [a, b].map((id) => document.getElementById(id)?.getBoundingClientRect());
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      if (p && q) path.setAttribute('d', `M${p.right - from.x} ${p.y + p.height / 2 - from.y} L${q.x - from.x} ${q.y + q.height / 2 - from.y}`);
      return path;
    });
    map.querySelector('svg').replaceChildren(...paths);
  }
  swarm.onUpdate((run) => {
    map.querySelectorAll('button').forEach((box) => box.remove());
    map.append(...run.agents.map((agent) => {
      const box = document.createElement('button');
      box.id = agent.id;
      box.textContent = `${agent.id}: ${agent.word}`;
      box.onclick = () => swarm.open(agent.id);
      return box;
    }));
    draw();
  });
  addEventListener('resize', draw);
</script>
```

## What is blocked, and what to do instead

The page runs in a sealed frame. It cannot reach the network, the dashboard, its access code,
cookies or storage.

| You want | Do this |
|---|---|
| a style sheet or a library | put its text in the page, in `<style>` or `<script>` |
| a picture | put its bytes in a `data:` address, or draw it with `svg` |
| another font | the same, in an `@font-face` rule with a `data:` address |
| to remember something between visits | you cannot; draw from `run` |
| to open a web page | you cannot; show its address as text |
| a pop-up, `alert` or a form that sends | you cannot; show it in the page |

The whole file may be at most 256 KB.

**Only save templates from someone you trust.** The frame keeps a page away from the dashboard, but
a page written to do harm can still send out the answers it was given, over WebRTC, which browsers
do not let the frame block.

## Before you save it

- **Phone:** it reads well 360 pixels wide, with nothing to scroll sideways. Give wide tables their own
  `overflow-x: auto`.
- **Light and dark:** every colour is one of the variables above.
- **Answers not there yet:** it shows something sensible when `answer` is `null`, when it is text, and
  when a field is missing.
- **Text is text:** put answers in with `textContent`. With `innerHTML`, an answer that contains HTML
  becomes part of your page.
- **Height:** let the page grow. The frame follows its height, so avoid `100vh`.
