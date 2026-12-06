import type { NotificationMessage } from "./notification-composer";

export type ProviderResult =
  | { status: "SUCCESS"; providerMessageId: string }
  | { status: "TRANSIENT_FAILURE"; code: "MOCK_UNAVAILABLE" }
  | { status: "PERMANENT_FAILURE"; code: "MOCK_REJECTED" }
  | { status: "UNKNOWN"; code: "MOCK_TIMEOUT" };
export interface NotificationProvider {
  send(message: NotificationMessage): Promise<ProviderResult>;
}
export type MockOutcome = "SUCCESS" | "TRANSIENT_FAILURE" | "PERMANENT_FAILURE" | "TIMEOUT";

/** In-memory test adapter only: no network, logging, retries or deduplication.
 * TIMEOUT simulates an uncertain provider response, not a confirmed failed send.
 */
export class MockNotificationProvider implements NotificationProvider {
  private readonly outcomes: readonly MockOutcome[];
  private readonly recorded: NotificationMessage[] = [];

  constructor(outcomes: readonly MockOutcome[] = ["SUCCESS"]) {
    this.outcomes = [...outcomes];
  }

  get calls(): readonly NotificationMessage[] {
    return structuredClone(this.recorded);
  }

  async send(message: NotificationMessage): Promise<ProviderResult> {
    const index = this.recorded.length;
    this.recorded.push(structuredClone(message));
    // Once a script is exhausted, retain its final outcome; failures never turn
    // into successes accidentally. An empty script uses the normal success mode.
    const outcome = this.outcomes[Math.min(index, this.outcomes.length - 1)] ?? "SUCCESS";
    switch (outcome) {
      case "TRANSIENT_FAILURE": return { status: "TRANSIENT_FAILURE", code: "MOCK_UNAVAILABLE" };
      case "PERMANENT_FAILURE": return { status: "PERMANENT_FAILURE", code: "MOCK_REJECTED" };
      case "TIMEOUT": return { status: "UNKNOWN", code: "MOCK_TIMEOUT" };
      case "SUCCESS": return { status: "SUCCESS", providerMessageId: `mock-${index + 1}` };
    }
  }
}
