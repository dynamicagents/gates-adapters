# AGENTS.md: working in `@dynamicagents/gates-adapters`

The adapters that connect a gate built on `@dynamicagents/gates-core` to a
messaging platform, one subpath each. A gate runs exactly one. The only one so
far is Slack's, under `./slack`. [`README.md`](README.md) covers how a deploying
gate installs it. This file holds the rules for changing it.

**Read this with the workspace's `AGENTS.md`.** The rules that span the gate
repositories live one level up, in `dev-gates`: where a change goes, the
release order, and how a pull request is handled. gates-core's own `AGENTS.md`
holds the adapter contract rule, what "channel", "adapter" and "platform" each
mean, and the invariants core keeps; an adapter here is bound by them too. A
session started inside this repository may never be shown either, because each
repository is its own root.

---

## What an adapter owns, and what it does not

An adapter is everything about one platform people talk on: its ingress and signature
check, its interactivity, how a reply and a prompt render, the names of its
users. It lists the platform's channels too, and saves them in core, which keeps
them for every gate. It implements `GateAdapter` from gates-core and never decides
who may do what: the admin-channel check, which agent rows are built-ins, the gate's
public origin and sanitising before storage stay in core.

**What becomes of a message is core's.** Ingress puts a message, or a person's stop,
in core's terms and hands it over with `receiveTurn` or `receiveStop`, from
`@dynamicagents/gates-core/turns`. The fan-out, joining a task already open, its
deadline, the notices and stopping it all happen there, the same on every
platform. The adapter shows what core asks it to: `workStarted` and `workEnded`
are the 🛑 going on a message and coming off, and `messageJoined` is the ✅ shown for a
moment on a message that joined work already under way.

**The channel is the permission, so a user is an id and a name.** Whoever can
post in a channel may use the agents in it, and gates-core's `AGENTS.md` has the
rule, under "Trust anchors stay in core". So an adapter package keeps nothing
about a person's standing: no roles, no admin flag, no record of who is in which
channel. It names a turn's author, mentions people and says who answered, and
decides nothing by any of it.

**An adapter never imports `@dynamicagents/agents-core` or
`@dynamicagents/gates-builtins`.** The built-in agents run on the agent runtime, so
they are a package of their own, which depends on this one: what Slack changes in them
is its `./slack`. An adapter that imported the runtime would pull the agent side's
release train into every adapter release.
The `no-restricted-imports` rule in [`eslint.config.js`](eslint.config.js)
holds that line. For the same reason, specs that drive the real built-in agents
end to end live in gates-builtins, not here.

**One subpath per adapter and no root export.** `forbidRootExport` in
[`devkit.config.mjs`](devkit.config.mjs) fails a root barrel, so a gate's bundle
holds only the adapter it imports.

---

## The Slack adapter

The adapter is `slackAdapter`, in [`src/slack/adapter.ts`](src/slack/adapter.ts),
which a deploying gate passes to core's `createGate`. The rest of `src/slack/` is the
Slack side of the gate:

| area          | where                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| routes        | [`ingress/routes.ts`](src/slack/ingress/routes.ts)                                                                                                         |
| ingress       | [`ingress/events.ts`](src/slack/ingress/events.ts), [`ingress/classify.ts`](src/slack/ingress/classify.ts), [`ingress/turn.ts`](src/slack/ingress/turn.ts) |
| interactivity | [`ingress/interactivity.ts`](src/slack/ingress/interactivity.ts), `hitl/answer.ts`                                                                         |
| render        | [`wrappers/slack.ts`](src/slack/wrappers/slack.ts), `hitl/render.ts`, `util/slack-text.ts`                                                                 |
| names         | [`storage/users.ts`](src/slack/storage/users.ts), over core's `saveAdapterValues`                                                                          |
| sync          | `workflows/sync-names.ts`; a `team_join` saves its name from ingress                                                                                       |
| the 🛑        | [`util/stop-reaction.ts`](src/slack/util/stop-reaction.ts), `workStarted` and `workEnded` in the adapter                                                   |
| the ✅        | [`util/joined-reaction.ts`](src/slack/util/joined-reaction.ts), `messageJoined` in the adapter                                                             |
| bindings      | [`env.ts`](src/slack/env.ts) (`SlackEnv`, on top of core's `GateEnv`)                                                                                      |

**The admin channel is an id the deploying gate configures.** The adapter's
`checkOptions` refuses a value that is not a Slack channel id, and that is all this
package decides about it. Never look it up by name: a channel can be renamed, and another
can take the name.

**The workspace is an id the deploying gate configures too**, `slackAdapter`'s
`teamId`. Every id a gate keeps belongs to that workspace, so a signed request that
names another is refused (`isOtherTeam`), and the name sync saves nothing when the bot
token is another's. Never learn it from a request.

**One rule for a message, wherever it was posted.** `classifyEvent`
([`src/slack/ingress/classify.ts`](src/slack/ingress/classify.ts)) reads a mention, a channel's
message, a direct one and their edits from the event Slack sent, by the same rules. A
bot's message never wakes an agent, not even by mentioning the gate. A posted
message's id is its channel and `ts`, not the event's: an app subscribed to both
`app_mention` and `message.channels` is told of one mention twice.

**What the adapter keeps is in core's registry**: channels' names through
`saveChannelNames`, and users' names, which core has no use for, through
`saveAdapterValues` ([`src/slack/storage/users.ts`](src/slack/storage/users.ts)). There is no Durable
Object here. Both are labels: an id with no name saved is shown as the id.

**`SyncNamesWorkflow` is the one Workflow here, and its step names and return shapes
are frozen.** An instance in flight across a deploy replays its cached steps on the
new code. The rule is in gates-core's `AGENTS.md`, and no spec fails when one
changes.

---

## gates-core is a peer

`@dynamicagents/gates-core` is a `peerDependency` held inside one minor, because
an adapter contract change is a gates-core minor. The deploying gate
installs one copy and every adapter shares it: two copies would each keep their
own installed gate, so code reading the other copy would find none installed. The adapter states the contract
version it is written against as a literal (`contractVersion` in
[`src/slack/adapter.ts`](src/slack/adapter.ts)), which is what core's startup
check reads, and [`src/slack/adapter.spec.ts`](src/slack/adapter.spec.ts) asserts
both it and the installed core's, so a gates-core that moved to another contract
fails here until the adapter is updated and the range widened.

The `devDependency` is what this repository builds and tests against. Release
gates-core first: a version here whose peer range admits a gates-core that is
not on the registry is one nobody can install.

---

## Publishing constraints

**Development lands on `main`, and a release is a PR that bumps the version.**
A merge without a bump ships nothing. A version bump reaching `main` is what
ships it: on the first green Test run for a commit carrying that version,
[`.github/workflows/release.yml`](.github/workflows/release.yml) calls the
train's release protocol, devkit's `.github/workflows/npm-release.yml`,
which publishes over OIDC and only then cuts the tag.

---

## Working here

```bash
npm run check   # peer ranges, comment paths, types:check, prettier, eslint, tsc, build, verify:exports
npm test        # vitest, inside real workerd
npm run types   # regenerate worker-configuration.d.ts, then commit it
```

Run `check`, not only `test`: vitest transpiles specs without typechecking
them.

Specs live next to the code they test (`src/**/*.spec.ts`) and run inside
workerd against the bindings `wrangler.jsonc` declares for
[`test/worker.ts`](test/worker.ts). `test/` holds no specs, only what they
share: that host Worker, the setup file and `test/helpers/`.
[`test/setup.ts`](test/setup.ts) clears the JWKS cache and installs a fresh
Slack gate before every case. A spec that touches storage calls
`useStorageReset()` itself, from `@dynamicagents/gates-core/testing`.
[`src/slack/adapter.spec.ts`](src/slack/adapter.spec.ts)
checks the Slack adapter against the contract, through core's real delivery
paths.

A path a comment names is checked by `npm run verify:references`, from the
`@dynamicagents/devkit` devDependency. A path into another repository is not
checkable from this checkout, so name that module in prose instead.
