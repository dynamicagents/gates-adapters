/** Convert a Slack message ts (`"1719331800.123456"`) to an ISO-8601 instant. */
export function slackTsToIso(ts: string): string {
  return new Date(Math.round(parseFloat(ts) * 1000)).toISOString();
}
