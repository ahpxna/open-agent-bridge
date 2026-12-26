/** An error as one line for the agent that ran the command. A sandboxed shell without network
 * (Codex's default) gets EPERM from every local connection, and the agent can act on that. */
export function shellError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
  if (cause?.code === "EPERM") {
    return "This shell's sandbox blocks the network, so oab cannot reach the bridge. Run the command with network access, or use the bridge's own tools: say, reply, claim_chair, staff.";
  }
  return error instanceof Error ? error.message : String(error);
}
