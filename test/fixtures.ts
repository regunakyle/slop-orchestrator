/**
 * Small GitHub webhook payload fixtures with the fields the service reads.
 *
 * `test/schema.test.ts` checks every field that is present here against the
 * official OpenAPI webhook schema (`@octokit/openapi-webhooks`, required lists
 * removed so the payloads can stay small). A wrong field type or action fails
 * the test.
 */

export type SenderType = "User" | "Bot" | "Organization";

export type IssueCommentOptions = {
  action?: "created" | "edited";
  repo?: string;
  sender?: { login: string; type: SenderType };
  issueNumber?: number;
  issueTitle?: string;
  issueBody?: string;
  issueAuthor?: string;
  isPullRequest?: boolean;
  commentId?: number;
  commentBody?: string;
  commentAuthor?: string;
};

export type PullRequestOptions = {
  action?: "submitted" | "edited";
  repo?: string;
  sender?: { login: string; type: SenderType };
  number?: number;
  prAuthor?: string;
  body?: string;
  author?: string;
  commentId?: number;
  commentBody?: string;
};

export const DEFAULT_REPO = "octo/repo";
export const DEFAULT_SENDER = "alice";

function senderOf(options: { sender?: { login: string; type: SenderType } }) {
  return options.sender ?? { login: DEFAULT_SENDER, type: "User" as SenderType };
}

export function issueCommentPayload(options: IssueCommentOptions = {}) {
  const repo = options.repo ?? DEFAULT_REPO;
  const sender = senderOf(options);
  const issueNumber = options.issueNumber ?? 7;
  const issue: Record<string, unknown> = {
    number: issueNumber,
    title: options.issueTitle ?? "Fix the thing",
    body: options.issueBody ?? "details",
    user: { login: options.issueAuthor ?? sender.login },
  };
  if (options.isPullRequest === true) {
    issue.pull_request = { url: `https://api.github.com/repos/${repo}/pulls/${issueNumber}` };
  }
  return {
    action: options.action ?? "created",
    repository: { full_name: repo },
    installation: { id: 4242 },
    sender: { login: sender.login, type: sender.type },
    issue,
    comment: {
      id: options.commentId ?? 1001,
      body: options.commentBody ?? "@my-agent please fix this",
      user: { login: options.commentAuthor ?? sender.login },
      html_url: `https://github.com/${repo}/issues/${issueNumber}#issuecomment-${options.commentId ?? 1001}`,
    },
  };
}

export function reviewCommentPayload(options: PullRequestOptions = {}) {
  const repo = options.repo ?? DEFAULT_REPO;
  const sender = senderOf(options);
  const number = options.number ?? 12;
  return {
    action: "created",
    repository: { full_name: repo },
    installation: { id: 4242 },
    sender: { login: sender.login, type: sender.type },
    pull_request: {
      number,
      title: "Add feature",
      user: { login: options.prAuthor ?? "bob" },
    },
    comment: {
      id: options.commentId ?? 2002,
      body: options.commentBody ?? "@my-agent update this line",
      user: { login: options.author ?? sender.login },
      html_url: `https://github.com/${repo}/pull/${number}#discussion_r${options.commentId ?? 2002}`,
    },
  };
}

export function reviewPayload(options: PullRequestOptions = {}) {
  const repo = options.repo ?? DEFAULT_REPO;
  const sender = senderOf(options);
  const number = options.number ?? 12;
  const id = options.commentId ?? 3003;
  return {
    action: options.action ?? "submitted",
    repository: { full_name: repo },
    installation: { id: 4242 },
    sender: { login: sender.login, type: sender.type },
    pull_request: {
      number,
      title: "Add feature",
      user: { login: options.prAuthor ?? "bob" },
    },
    review: {
      id,
      body: options.body ?? "@my-agent address the review",
      user: { login: options.author ?? sender.login },
      html_url: `https://github.com/${repo}/pull/${number}#pullrequestreview-${id}`,
    },
  };
}

export function issueOpenedPayload(options: IssueCommentOptions = {}) {
  const repo = options.repo ?? DEFAULT_REPO;
  const sender = senderOf(options);
  return {
    action: "opened",
    repository: { full_name: repo },
    installation: { id: 4242 },
    sender: { login: sender.login, type: sender.type },
    issue: {
      number: options.issueNumber ?? 21,
      title: options.issueTitle ?? "New idea",
      body: options.issueBody ?? "@my-agent please implement this",
      user: { login: options.issueAuthor ?? sender.login },
    },
  };
}
