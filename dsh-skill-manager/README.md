# @local/dsh-skill-manager

A sidebar panel that manages DeepSeek Harness skills: multi-select, enable, disable, delete, create and import.

## What it adds

- A **Skills** entry in the sidebar (below Code review), opening a management page in the main column.
- The list shows every discovered skill with its source (user, project, bundled, other), its description and its file path. A detail dialog shows the complete `SKILL.md`.
- The list covers every view DSH can see: the registry's global layer, each agent preset's scope (with and without every workspace directory) and each live session's own scope. Each row says where it is visible.
- Search, source and state filters. Checkboxes select several rows (Shift-click selects a range) for bulk enable, disable and delete.
- **New skill** writes a `SKILL.md` into `~/.dsh/skills/<name>/`.
- **Import** copies skills from a chosen folder, chosen Markdown files, a pasted `SKILL.md` or a link (a direct `SKILL.md` URL, or a GitHub blob/tree link), with a preview list to pick from. Imported skills go to `~/.dsh/skills/`.

## How disabling works

DSH's skill registry is one service with layers and has no way to exclude a skill: host-plane providers live in the global layer, while the `skill-filesystem` row an agent preset mounts (which discovers user, project, bundled and custom skills) lives in that preset's layer, and the nearest layer wins a name. This plugin registers a provider that re-lists every disabled skill at rank 0 with `modelInvocable: false` and `userInvocable: false`, and never loads its body: one in the global layer and one in the layer of every live session (attached on `agent/created`, released on `agent/disposed`). Every consumer filters on that policy, so a disabled skill disappears from the model catalog, the `skill` tool, the `/name` gesture and the composer's `/` menu, for every source, including bundled skills inside `app.asar`. The disabled set is stored in `<DSH_HOME>/skill-manager/state.json`.

## Limits

- Deleting removes the files of user, project and custom skills. Bundled and runtime-registered skills have no removable file and can only be disabled.
- A session that has no live agent yet (not opened since the app started) reads its `/` menu from the preset's scope alone, so a skill disabled meanwhile stays in that menu until the session's agent is created. The model catalog is never affected: it is only read by live agents.
- An already open session keeps its cached `/` menu until that session's catalog is fetched again (new session, preset switch or page refresh). The model catalog updates on the session's next step.
- Imports accept up to 2000 files, 2 MB per file and 8 MB in total.
- Only the local owner can use the panel; the page talks to an owner-only route on the existing Web server.

## Tests

`node --test test/host.test.mjs` covers the frontmatter reader, upload path checks, skill grouping and delete-target checks.
