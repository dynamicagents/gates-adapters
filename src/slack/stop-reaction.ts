/**
 * Emoji reaction the gate pre-adds to a trigger message while its agents work.
 * It doubles as the **cancel affordance**: the human taps this same 🛑 to stop
 * the run (the `reaction_added` event ingress reads), so there's a single
 * one-tap control instead of a separate "working" indicator and stop emoji.
 */
export const STOP_REACTION = "octagonal_sign";
