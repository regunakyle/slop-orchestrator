export type DecisionLog = {
  deliveryId: string | null;
  event: string | null;
  repository: string | null;
  sender: string | null;
  decision: "accepted" | "ignored" | "duplicate" | "busy" | "rejected" | "error";
  reason: string | null;
  status: number;
  detail?: string;
};

export function logDecision(entry: DecisionLog): void {
  console.log(JSON.stringify({ service: "webhook", time: new Date().toISOString(), ...entry }));
}
