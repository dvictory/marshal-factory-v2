import { setTimeout as wait } from "node:timers/promises";
import { localFactoryRequested } from "@factory/core";
import { z } from "zod";
import type { LinearState } from "./states";

export const LINEAR_API = "https://api.linear.app/graphql";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function linearEndpoint(env: Record<string, string | undefined>): string {
  const local = env.FACTORY_LOCAL_LINEAR_API_URL;
  return local && localFactoryRequested(env) && LOOPBACK.has(new URL(local).hostname) ? local : LINEAR_API;
}

const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;
const BACKOFF_MS = 250;
const PAGE = 50;

/**
 * not_found: deleted, or out of the key's sight. auth: the key is revoked, lacks access, or belongs to another organization.
 * outage: the path to Linear failed (5xx, a rate limit the retries outlasted, a timeout, a body that is not JSON).
 */
export type LinearErrorKind = "not_found" | "auth" | "refused" | "outage";

export class LinearError extends Error {
  override readonly name = "LinearError";
  constructor(
    message: string,
    readonly kind: LinearErrorKind,
  ) {
    super(message);
  }
}

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LinearClientOptions {
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  endpoint?: string;
  onKeyRefused?: (error: LinearError) => Promise<void>;
}

export interface LinearLabel {
  id: string;
  name: string;
  parentId: string | null;
  group: string | null;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  body: string;
  stateId: string;
  stateType: string;
  teamId: string;
  archived: boolean;
  labels: LinearLabel[];
  labelsComplete: boolean;
}

export interface IssueUpdate {
  stateId?: string;
  addedLabelIds?: string[];
  removedLabelIds?: string[];
}

export interface LinearPerson {
  id: string;
  name: string;
}

export interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  author: LinearPerson | null;
}

export interface LinearUser extends LinearPerson {
  active: boolean;
  guest: boolean;
  app: boolean;
}

export interface WorkspaceLabel {
  id: string;
  name: string;
  isGroup: boolean;
  archived: boolean;
}

export interface Labeling {
  labeled: { at: string; by: LinearPerson } | null;
  comments: { id: string; updatedAt: string }[];
}

const GraphQLReply = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ message: z.string(), extensions: z.object({ code: z.string().optional(), type: z.string().optional(), userPresentableMessage: z.string().optional() }).optional() })).optional(),
});

const LabelNode = z.object({ id: z.string(), name: z.string(), parent: z.object({ id: z.string(), name: z.string() }).nullable() });
const labelOf = (l: z.infer<typeof LabelNode>): LinearLabel => ({ id: l.id, name: l.name, parentId: l.parent?.id ?? null, group: l.parent?.name ?? null });

const IssueNode = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  archivedAt: z.string().nullable(),
  trashed: z.boolean().nullable().optional(),
  state: z.object({ id: z.string(), type: z.string() }),
  team: z.object({ id: z.string() }),
  labels: z.object({ nodes: z.array(LabelNode), pageInfo: z.object({ hasNextPage: z.boolean() }) }),
});
const ISSUE_FIELDS = "id identifier title description archivedAt trashed state { id type } team { id } labels(first: 20) { nodes { id name parent { id name } } pageInfo { hasNextPage } }";

const issueOf = (n: z.infer<typeof IssueNode>): LinearIssue => ({
  id: n.id,
  identifier: n.identifier,
  title: n.title,
  body: n.description ?? "",
  stateId: n.state.id,
  stateType: n.state.type,
  teamId: n.team.id,
  archived: n.archivedAt !== null || n.trashed === true,
  labels: n.labels.nodes.map(labelOf),
  labelsComplete: !n.labels.pageInfo.hasNextPage,
});

const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const nextOf = (page: z.infer<typeof PageInfo>) => (page.hasNextPage ? page.endCursor : null);

const Person = z.object({ id: z.string(), name: z.string() });
const Success = (field: string) => z.object({ [field]: z.object({ success: z.literal(true) }) });

const NOT_FOUND = /^(Could not find referenced|Entity not found)/;

function errorOf(status: number, errors: z.infer<typeof GraphQLReply>["errors"]): LinearError {
  const first = errors?.[0];
  const message = first?.extensions?.userPresentableMessage ?? first?.message ?? `Linear answered ${status}`;
  const code = first?.extensions?.code ?? "";
  if (code === "RATELIMITED" || status === 429 || status >= 500) return new LinearError(message, "outage");
  if (status === 401 || status === 403 || code === "AUTHENTICATION_ERROR" || code === "FORBIDDEN" || first?.extensions?.type === "authentication error") return new LinearError(message, "auth");
  if ([first?.message, first?.extensions?.userPresentableMessage].some((m) => m && NOT_FOUND.test(m))) return new LinearError(message, "not_found");
  return new LinearError(message, "refused");
}

/** A personal API key goes in `authorization` as it is, with no `Bearer`. */
export function linearClient(apiKey: string, { fetch: fetchImpl = fetch, sleep = (ms) => wait(ms), endpoint = LINEAR_API, onKeyRefused }: LinearClientOptions = {}) {
  async function send(body: string, attempts: number): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      let failure: LinearError;
      try {
        const res = await fetchImpl(endpoint, { method: "POST", headers: { authorization: apiKey, "content-type": "application/json" }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const json: unknown = await res.json().catch(() => null);
        const reply = GraphQLReply.safeParse(json);
        if (!reply.success || json === null) failure = new LinearError(`Linear answered ${res.status} with a body that is not GraphQL`, "outage");
        else if (!res.ok || reply.data.errors?.length) failure = errorOf(res.status, reply.data.errors);
        else return json;
      } catch (error) {
        failure = new LinearError(error instanceof Error ? error.message : String(error), "outage");
      }
      if (failure.kind === "auth") await onKeyRefused?.(failure);
      if (failure.kind !== "outage" || attempt >= attempts) throw failure;
      await sleep(BACKOFF_MS * 2 ** (attempt - 1) * (0.5 + Math.random()));
    }
  }

  async function gql<T>(operation: string, query: string, variables: Record<string, unknown>, shape: z.ZodType<T>, attempts = ATTEMPTS): Promise<T> {
    const json = await send(JSON.stringify({ operationName: operation, query, variables }), attempts);
    const data = shape.safeParse((json as { data?: unknown }).data);
    if (!data.success) throw new LinearError(`Linear's ${operation} answer has an unexpected shape`, "outage");
    return data.data;
  }

  async function orNull<T>(read: Promise<T>): Promise<T | null> {
    try {
      return await read;
    } catch (error) {
      if (error instanceof LinearError && error.kind === "not_found") return null;
      throw error;
    }
  }

  async function viewer() {
    const data = await gql(
      "Viewer",
      "query Viewer { viewer { id name organization { id name urlKey } } }",
      {},
      z.object({ viewer: Person.extend({ organization: z.object({ id: z.string(), name: z.string(), urlKey: z.string() }) }) }),
    );
    return data.viewer;
  }

  return {
    viewer,

    /** Throws `auth` when the key belongs to another organization, where every issue the factory knows reads as deleted. */
    async assertOrganization(organizationId: string): Promise<void> {
      const { organization } = await viewer();
      if (organization.id === organizationId) return;
      const error = new LinearError(`the API key belongs to the ${organization.name} workspace, not the one the factory is connected to`, "auth");
      await onKeyRefused?.(error);
      throw error;
    },

    async webhooks(): Promise<{ id: string; url: string }[]> {
      const data = await gql("Webhooks", "query Webhooks { webhooks(first: 100) { nodes { id url } } }", {}, z.object({ webhooks: z.object({ nodes: z.array(z.object({ id: z.string(), url: z.string().nullable() })) }) }));
      return data.webhooks.nodes.flatMap((n) => (n.url ? [{ id: n.id, url: n.url }] : []));
    },

    async createWebhook(input: { url: string; secret: string; label: string }): Promise<{ id: string }> {
      const data = await gql(
        "WebhookCreate",
        "mutation WebhookCreate($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }",
        { input: { ...input, allPublicTeams: true, resourceTypes: ["Issue", "Comment"] } },
        z.object({ webhookCreate: z.object({ success: z.literal(true), webhook: z.object({ id: z.string() }) }) }),
        1,
      );
      return data.webhookCreate.webhook;
    },

    async updateWebhook(id: string, input: { secret: string; label: string }): Promise<void> {
      await gql(
        "WebhookUpdate",
        "mutation WebhookUpdate($id: String!, $input: WebhookUpdateInput!) { webhookUpdate(id: $id, input: $input) { success } }",
        { id, input: { ...input, enabled: true, resourceTypes: ["Issue", "Comment"] } },
        Success("webhookUpdate"),
      );
    },

    async labelsNamed(name: string): Promise<WorkspaceLabel[]> {
      const data = await gql(
        "LabelsNamed",
        "query LabelsNamed($name: String!) { issueLabels(first: 50, includeArchived: true, filter: { name: { eqIgnoreCase: $name }, team: { null: true } }) { nodes { id name isGroup archivedAt parent { id } } } }",
        { name },
        z.object({ issueLabels: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string(), isGroup: z.boolean(), archivedAt: z.string().nullable(), parent: z.object({ id: z.string() }).nullable() })) }) }),
      );
      return data.issueLabels.nodes.filter((n) => n.parent === null).map((n) => ({ id: n.id, name: n.name, isGroup: n.isGroup, archived: n.archivedAt !== null }));
    },

    async labelExists(id: string): Promise<boolean> {
      return (await orNull(gql("Label", "query Label($id: String!) { issueLabel(id: $id) { id } }", { id }, z.object({ issueLabel: z.object({ id: z.string() }) })))) !== null;
    },

    async createLabel(input: { id: string; name: string; color: string; isGroup?: boolean }): Promise<void> {
      await gql("IssueLabelCreate", "mutation IssueLabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success } }", { input }, Success("issueLabelCreate"));
    },

    async issue(id: string): Promise<LinearIssue | null> {
      const data = await orNull(gql("Issue", `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id }, z.object({ issue: IssueNode })));
      return data ? issueOf(data.issue) : null;
    },

    async issueLabels(issueId: string): Promise<LinearLabel[]> {
      const labels: LinearLabel[] = [];
      let after: string | null = null;
      do {
        const data: { issue: { labels: { nodes: z.infer<typeof LabelNode>[]; pageInfo: z.infer<typeof PageInfo> } } } = await gql(
          "IssueLabels",
          "query IssueLabels($id: String!, $after: String) { issue(id: $id) { labels(first: 100, after: $after) { nodes { id name parent { id name } } pageInfo { hasNextPage endCursor } } } }",
          { id: issueId, after },
          z.object({ issue: z.object({ labels: z.object({ nodes: z.array(LabelNode), pageInfo: PageInfo }) }) }),
        );
        labels.push(...data.issue.labels.nodes.map(labelOf));
        after = nextOf(data.issue.labels.pageInfo);
      } while (after);
      return labels;
    },

    async issues(ids: readonly string[]): Promise<Map<string, LinearIssue>> {
      if (ids.length === 0) return new Map();
      const data = await gql(
        "IssuesById",
        `query IssuesById($ids: [ID!]) { issues(first: ${PAGE}, filter: { id: { in: $ids } }, includeArchived: true) { nodes { ${ISSUE_FIELDS} } } }`,
        { ids },
        z.object({ issues: z.object({ nodes: z.array(IssueNode) }) }),
      );
      return new Map(data.issues.nodes.map((n) => [n.id, issueOf(n)]));
    },

    async readyIssues(label: string, failed: string, skip: readonly string[], after: string | null): Promise<{ issues: LinearIssue[]; next: string | null }> {
      const data = await gql(
        "ReadyIssues",
        `query ReadyIssues($label: String!, $failed: String!, $skip: [ID!], $after: String) { issues(first: ${PAGE}, after: $after, filter: { and: [{ labels: { some: { name: { eqIgnoreCase: $label } } } }, { labels: { every: { name: { neqIgnoreCase: $failed } } } }], id: { nin: $skip }, state: { type: { eq: "unstarted" } } }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { label, failed, skip, after },
        z.object({ issues: z.object({ nodes: z.array(IssueNode), pageInfo: PageInfo }) }),
      );
      return { issues: data.issues.nodes.map(issueOf), next: nextOf(data.issues.pageInfo) };
    },

    async commentsSince(issueId: string, since: Date, after: string | null): Promise<{ comments: LinearComment[]; next: string | null }> {
      const data = await orNull(
        gql(
          "CommentsSince",
          `query CommentsSince($id: String!, $since: DateTimeOrDuration!, $after: String) { issue(id: $id) { comments(first: 100, after: $after, filter: { createdAt: { gt: $since } }) { nodes { id body createdAt user { id name } botActor { id } } pageInfo { hasNextPage endCursor } } } }`,
          { id: issueId, since: since.toISOString(), after },
          z.object({
            issue: z.object({
              comments: z.object({ nodes: z.array(z.object({ id: z.string(), body: z.string(), createdAt: z.string(), user: Person.nullable(), botActor: z.unknown().nullable().optional() })), pageInfo: PageInfo }),
            }),
          }),
        ),
      );
      if (!data) return { comments: [], next: null };
      const comments = data.issue.comments.nodes.map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: c.botActor ? null : c.user }));
      return { comments, next: nextOf(data.issue.comments.pageInfo) };
    },

    async labeling(issueId: string, labelId: string, watch: readonly string[]): Promise<Labeling> {
      const data = await gql(
        "Labeling",
        `query Labeling($id: String!, $watch: [ID!]) { issue(id: $id) { history(first: 100) { nodes { createdAt addedLabelIds actor { id name } botActor { id } } pageInfo { hasNextPage } } comments(first: ${watch.length || 1}, filter: { id: { in: $watch } }) { nodes { id updatedAt } } } }`,
        { id: issueId, watch },
        z.object({
          issue: z.object({
            history: z.object({
              nodes: z.array(z.object({ createdAt: z.string(), addedLabelIds: z.array(z.string()).nullable(), actor: Person.nullable(), botActor: z.unknown().nullable().optional() })),
              pageInfo: z.object({ hasNextPage: z.boolean() }),
            }),
            comments: z.object({ nodes: z.array(z.object({ id: z.string(), updatedAt: z.string() })) }),
          }),
        }),
      );
      if (data.issue.history.pageInfo.hasNextPage) return { labeled: null, comments: data.issue.comments.nodes };
      const added = data.issue.history.nodes.filter((h) => h.addedLabelIds?.includes(labelId)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      const labeled = added?.actor && !added.botActor ? { at: added.createdAt, by: added.actor } : null;
      return { labeled, comments: data.issue.comments.nodes };
    },

    async user(id: string): Promise<LinearUser | null> {
      const data = await orNull(gql("User", "query User($id: String!) { user(id: $id) { id name active guest app } }", { id }, z.object({ user: Person.extend({ active: z.boolean(), guest: z.boolean(), app: z.boolean() }) })));
      return data?.user ?? null;
    },

    async teamStates(teamId: string): Promise<LinearState[]> {
      const data = await gql(
        "TeamStates",
        "query TeamStates($id: String!) { team(id: $id) { states { nodes { id name type position } } } }",
        { id: teamId },
        z.object({ team: z.object({ states: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string(), type: z.string(), position: z.number() })) }) }) }),
      );
      return data.team.states.nodes;
    },

    async updateIssue(id: string, input: IssueUpdate): Promise<void> {
      await gql("IssueUpdate", "mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id, input }, Success("issueUpdate"));
    },

    async createComment(input: { id: string; issueId: string; body: string }): Promise<void> {
      await gql("CommentCreate", "mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input }, Success("commentCreate"));
    },

    async comment(id: string): Promise<{ id: string; archived: boolean } | null> {
      const data = await orNull(gql("Comment", "query Comment($id: String!) { comment(id: $id) { id archivedAt } }", { id }, z.object({ comment: z.object({ id: z.string(), archivedAt: z.string().nullable() }) })));
      return data ? { id: data.comment.id, archived: data.comment.archivedAt !== null } : null;
    },

    async updateComment(id: string, body: string): Promise<void> {
      await gql("CommentUpdate", "mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }", { id, input: { body } }, Success("commentUpdate"));
    },
  };
}

export type LinearClient = ReturnType<typeof linearClient>;
