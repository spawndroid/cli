/** A run that could not happen: setup, plan limit, device or network. */
export class InfraError extends Error {
  constructor(
    message,
    {
      code = null,
      phase = null,
      hint = null,
      status = null,
      requestId = null,
      attemptPhase = null,
      resetsAt = null,
      upgradeUrl = null,
    } = {},
  ) {
    super(message);
    this.name = "InfraError";
    this.code = code;
    this.phase = phase;
    this.hint = hint;
    /** When a plan limit starts over (ISO), from the refusal. */
    this.resetsAt = resetsAt;
    /** Where to upgrade past a plan limit, from the refusal. */
    this.upgradeUrl = upgradeUrl;
    /** HTTP status of the API call that failed, when one did. */
    this.status = status;
    /** The console's id for that request, to quote to support. */
    this.requestId = requestId;
    /** upload | register | start: where a run without a session stopped. */
    this.attemptPhase = attemptPhase;
  }
}
