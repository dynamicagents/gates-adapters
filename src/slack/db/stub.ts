import { slackEnv } from "../env.js";
import type { SlackDirectory } from "./directory.js";

/** The one name the directory is reached under: a gate serves one workspace. */
const DIRECTORY_NAME = "directory";

/**
 * The gate's Slack directory, for one call: a stub that has thrown must not be
 * used again, so every call makes its own.
 */
export function directory(): DurableObjectStub<SlackDirectory> {
  return slackEnv().SLACK_DIRECTORY.getByName(DIRECTORY_NAME);
}
