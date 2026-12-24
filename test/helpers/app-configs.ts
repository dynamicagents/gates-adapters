import {
  SystemConfigKeys as CoreConfigKeys,
  recordVerifiedOrigin
} from "@dynamicagents/gates-core/storage";
import { SlackConfigKeys } from "../../src/slack/db/models/configs.js";

/**
 * The configuration accessors the Slack specs were written against, where
 * they live now: core owns the generic keys, the Slack channel its team
 * anchor. Only names move here, never values, so a spec reads the same table
 * rows it always did.
 */

export {
  getConfig,
  setAllowedRemoteAgentDomains,
  setConfig
} from "@dynamicagents/gates-core/storage";

/** Core's keys and Slack's, under the one name the specs use. */
export const SystemConfigKeys = { ...CoreConfigKeys, ...SlackConfigKeys };

/** The public origin is pinned through the authenticated-request path now. */
export const setPublicUrl = recordVerifiedOrigin;
