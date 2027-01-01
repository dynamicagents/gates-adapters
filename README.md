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
npm install @dynamicagents/gates-core @dynamicagents/gates-adapters \
  @dynamicagents/gates-builtins
```

`@dynamicagents/gates-builtins` is the agents a gate hosts. [Its
README](https://github.com/dynamicagents/gates-builtins) has what to install beside it.

## Slack

`slackAdapter` is what gates-core's `createGate` installs. Call both once, at the top
level of the Worker's entry module, so Workflow and Durable Object isolates that
load the same module install the gate too:

```ts
import { env } from "cloudflare:workers";
import { createGate } from "@dynamicagents/gates-core/worker";
import { slackAdapter } from "@dynamicagents/gates-adapters/slack";
import { slackBuiltins } from "@dynamicagents/gates-builtins/slack";

const gate = createGate<Env>({
  adapter: slackAdapter({ teamId: env.SLACK_TEAM_ID }),
  builtins: slackBuiltins({
    admin: { model: { id: "openai/luna" } },
    onboarding: { model: { id: "openai/luna" } }
  }),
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
export { SyncNamesWorkflow } from "@dynamicagents/gates-adapters/slack";
// The built-in agents' own classes go here too: gates-builtins' README has them.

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
- A message that starts work shows a 🛑 until the work is done, and tapping it stops the
  work. One that joins work already under way shows a ✅ for 5 seconds instead: the 🛑 is
  on the message that started it.
- `gate.scheduled` starts Slack's `SyncNamesWorkflow`, which saves the names of the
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
  and the `SYNC_NAMES_WORKFLOW` binding, on top of core's `GateEnv`.
  The deploying Worker's generated `Env` satisfies it under the same names.
  At startup the adapter names any missing or empty Slack credentials or
  `GATE_JWT_PRIVATE_KEY`.
  Cloudflare scopes all three Workflow `name` values to the account, so check
  that they are available before deploying a new gate. Keep the `binding` and
  `class_name` values as shown.
  [Wrangler Workflows configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#workflows)

  ```jsonc
  // wrangler.jsonc
  // For a new gate, prefix every Workflow name with its deployed Worker name.
  // For another Slack gate in this account, use its own Worker name, such as
  // "slack-gate-support". Give each environment its own prefix too.
  // When updating an existing gate, keep its current Workflow names.
  "name": "slack-gate",
  "workflows": [
    { "name": "slack-gate-message-workflow", "binding": "MESSAGE_WORKFLOW", "class_name": "MessageWorkflow" },
    { "name": "slack-gate-cancel-workflow", "binding": "CANCEL_WORKFLOW", "class_name": "CancelWorkflow" },
    { "name": "slack-gate-sync-names-workflow", "binding": "SYNC_NAMES_WORKFLOW", "class_name": "SyncNamesWorkflow" }
  ]
  ```

- The names of the workspace's users and channels are kept in core's `GateRegistry`, the
  one Durable Object a gate binds:

  ```jsonc
  // wrangler.jsonc
  "durable_objects": {
    "bindings": [{ "name": "GATE_REGISTRY", "class_name": "GateRegistry" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["GateRegistry"] }]
  ```

**The built-in agents are
[`@dynamicagents/gates-builtins`](https://github.com/dynamicagents/gates-builtins).**
Its `slackBuiltins` gives a Slack gate both: Agents Admin, in the admin channel, and
onboarding, in direct messages. They run in the gate's own Worker, so they add packages
to install, classes to export, and bindings and a secret of their own. That README has all
of it, with a whole Slack gate as its example.

`./slack` also exports what a gate's own code reads of the Slack side:
`slackAdapter`, the names of users, the Slack text helpers, and the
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
