export type AgentJob = {
  deliveryId: string;
  event: string;
  action: string;
  repository: string;
  installationId: number | null;
  sender: string;
  target: { type: "issue" | "pull_request"; number: number };
  trigger: "mention" | "agent_author";
  issue: { title: string | null } | null;
  comment: {
    id: number;
    kind: "issue_comment" | "review_comment";
    body: string;
    author: string | null;
    url: string | null;
  } | null;
  review: {
    id: number;
    body: string;
    author: string | null;
    url: string | null;
  } | null;
};
