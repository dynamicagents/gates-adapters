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

`slackAdapter` is what gates-core's `createGate` installs. Call both once, at the top
level of the Worker's entry module, so Workflow and Durable Object isolates that
load the same module install the gate too:

```ts
import { env } from "cloudflare:workers";
import { createGate } from "@dynamicagents/gates-core/worker";
import { slackAdapter } from "@dynamicagents/gates-adapters/slack";
import { builtins } from "./builtins"; // optional: your built-in agents

const gate = createGate<Env>({
  adapter: slackAdapter({ teamId: env.SLACK_TEAM_ID, builtins }),
  options: {
    publicOrigin: env.PUBLIC_ORIGIN,
    adminChannelId: env.ADMIN_CHANNEL_ID,
    hitlTtlSeconds: 7 * 24 * 60 * 60,
    defaultTaskDeadlineSeconds: 60 * 60,
    taskRetentionSeconds: 30 * 24 * 60 * 60,
    defaultContextScope: "channel"
  }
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

- `gate.fetch` serves core's routes and the built-ins' own, then Slack's
  `POST /slack/events` and `POST /slack/interactivity`: the Slack app's two request
  URLs.
- The Slack app subscribes to these bot events: `app_mention` and `message.channels`
  for what people post in channels, `message.groups` for private ones, `message.im`
  for direct messages, `reaction_added` for the 🛑 that stops an agent, and
  `team_join` for a new person's name. Slack tells of a mention twice, as
  `app_mention` and as the channel's message, and the adapter counts it once.
- `gate.scheduled` starts Slack's `ReconcileWorkflow`, which saves the names of the
  workspace's users and channels. Give the Worker a cron trigger for it, hourly say.
- `teamId` is the id of the Slack workspace the gate serves: the `T…` in the address of
  the workspace opened in a browser, after `app.slack.com/client/`. A gate serves one
  workspace for good, so a request from another is refused.
- `adminChannelId` is the Slack id of the admin channel. Whoever can post there
  administers the gate, so make it a private channel, create it before the first
  deploy, and invite the bot.
  Slack shows a channel's id in its details, at the end of the About tab. A
  channel's name in its place is refused at startup. A rename in Slack keeps the
  id, so it changes nothing here; moving the admin to another channel is a deploy.
- `publicOrigin`, and the options after `adminChannelId`, are core's own: gates-core's
  README has what each does. The example reads what differs from one environment to
  the next from variables of the Worker:

  ```jsonc
  // wrangler.jsonc
  "vars": {
    "PUBLIC_ORIGIN": "https://gate.example.com",
    "SLACK_TEAM_ID": "T0123456789",
    "ADMIN_CHANNEL_ID": "C0123456789"
  }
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
