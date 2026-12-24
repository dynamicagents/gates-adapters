# @dynamicagents/gates-adapters

The adapters that connect a Dynamic Agents gate, built on
`@dynamicagents/gates-core`, to a messaging platform. A gate runs exactly one,
and each adapter is its own subpath, so a gate's bundle holds only that adapter.
There is no root export.

| subpath   | platform |
| --------- | -------- |
| `./slack` | Slack    |

`@dynamicagents/gates-core` is a peer dependency: the deploying gate
installs it once, and every adapter shares that copy.

```bash
npm install @dynamicagents/gates-core @dynamicagents/gates-adapters
```

## Slack

`createSlackGate` installs gates-core with the Slack adapter and returns the
Worker's handlers. Call it once, at the top level of the Worker's entry module,
so Workflow and Durable Object isolates that load the same module install it
too:

```ts
import { env } from "cloudflare:workers";
import { createSlackGate } from "@dynamicagents/gates-adapters/slack";
import { builtins } from "./builtins"; // optional: your built-in agents

const gate = createSlackGate<Env>({
  options: {
    adminChannelId: env.ADMIN_CHANNEL_ID,
    hitlTtlSeconds: 7 * 24 * 60 * 60,
    defaultTaskDeadlineSeconds: 60 * 60,
    taskRetentionSeconds: 30 * 24 * 60 * 60,
    defaultContextScope: "channel"
  },
  builtins
});

// The runtime resolves each Workflow's and Durable Object's `class_name` from the
// entry module's exports. Re-export the classes by name so `wrangler types` can
// name each one in `Env`.
export {
  CancelWorkflow,
  GateRegistry,
  MessageWorkflow
} from "@dynamicagents/gates-core/worker";
export {
  ReconcileWorkflow,
  SlackDirectory
} from "@dynamicagents/gates-adapters/slack";

export default {
  fetch: gate.fetch,
  scheduled: gate.scheduled
} satisfies ExportedHandler<Env>;
```

- `gate.fetch` serves core's routes (the public JWKS, the agents' push callback,
  the built-ins' own routes), then Slack's `POST /slack/events` and
  `POST /slack/interactivity`, then 404. `gate.handle` is the same without the
  404, for an entry module with routes of its own.
- `gate.scheduled` starts Slack's `ReconcileWorkflow`, which saves the names of the
  workspace's users and channels. Give the Worker a cron trigger for it, hourly say.
- `adminChannelId` is the Slack id of the admin channel. Whoever can post there
  administers the gate, so make it a private channel, create it before the first
  deploy, and invite the bot.
  Slack shows a channel's id in its details, at the end of the About tab. A
  channel's name in its place is refused at startup. A rename in Slack keeps the
  id, so it changes nothing here; moving the admin to another channel is a deploy.
  The example reads it from a variable of the Worker:

  ```jsonc
  // wrangler.jsonc
  "vars": { "ADMIN_CHANNEL_ID": "C0123456789" }
  ```

- The bindings the adapter reads are `SlackEnv`
  ([`src/slack/env.ts`](src/slack/env.ts)): the bot token, the signing secret,
  the `RECONCILE_WORKFLOW` binding and the directory, on top of core's `GateEnv`.
  The deploying Worker's generated `Env` satisfies it under the same names. The
  Workflows, core's two and Slack's one, are bound as:

  ```jsonc
  // wrangler.jsonc
  "workflows": [
    { "name": "message-workflow", "binding": "MESSAGE_WORKFLOW", "class_name": "MessageWorkflow" },
    { "name": "cancel-workflow", "binding": "CANCEL_WORKFLOW", "class_name": "CancelWorkflow" },
    { "name": "reconcile-workflow", "binding": "RECONCILE_WORKFLOW", "class_name": "ReconcileWorkflow" }
  ]
  ```

- The names of the workspace's users live in a Durable Object, `SlackDirectory`,
  beside core's `GateRegistry`, which holds the channels' names. Each creates its
  own tables:

  ```jsonc
  // wrangler.jsonc
  "durable_objects": {
    "bindings": [
      { "name": "GATE_REGISTRY", "class_name": "GateRegistry" },
      { "name": "SLACK_DIRECTORY", "class_name": "SlackDirectory" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["GateRegistry", "SlackDirectory"] }
  ]
  ```

**Built-in agents are supplied by the deploying gate.** This package never
imports `@dynamicagents/agents-core`, so it cannot host agents. A gate that has
some passes an `AdapterBuiltins` (from `@dynamicagents/gates-core`) as
`builtins`: who they are, the identity each is called as in a channel, their
endpoint and in-process transport, the key their callbacks are signed with,
and their own routes. Without `builtins`, a registry row of kind `local` is
refused at dispatch. slack-gate's builtins module is a working example.

`./slack` also exports what a gate's own code reads of the Slack side:
`slackAdapter`, the directory's names of users, the Slack text helpers, and the
prompt renderers.
[`src/slack/index.ts`](src/slack/index.ts) is the list.

## Working on this package

```bash
npm install
npm run check   # peer ranges, comment paths, types, prettier, eslint, tsc, build, verify:exports
npm test        # vitest, inside real workerd
```

[`AGENTS.md`](AGENTS.md) has the rules for changing it.

## License

Apache-2.0
