// The single source of the "this spends tokens" label. Discovery calls no LLM and carries no label; only
// evaluation (scoring a role against your CV) spends tokens, on the user's own AI.
export const SPEND_COST = {
  label: "Uses tokens",
  tip: "Runs a real A–F evaluation on your own AI. This is the only thing that spends tokens — and only when you pick a role.",
};
