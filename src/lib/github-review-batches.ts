import type { GitHubUser } from './github-issues';
import type { GitHubOpenPullRequest, GitHubReview } from './github-open-pull-requests';

// Keep both nested connections small enough to bound response size. Longer
// histories and incomplete nodes go through the existing paginated REST path.
const PRS_PER_BATCH = 25;
const CONCURRENT_BATCHES = 4;
const QUERY = `query PullRequestReviews($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      isDraft
      reviewRequests(first: 50) {
        pageInfo { hasNextPage }
        nodes {
          requestedReviewer {
            __typename
            ... on User { login id: databaseId avatar_url: avatarUrl }
            ... on Bot { login id: databaseId avatar_url: avatarUrl }
            ... on Team { id: databaseId name slug }
          }
        }
      }
      reviews(first: 50) {
        pageInfo { hasNextPage }
        nodes {
          state
          submitted_at: submittedAt
          user: author {
            login
            avatar_url: avatarUrl
            ... on User { id: databaseId }
            ... on Bot { id: databaseId }
          }
        }
      }
    }
  }
}`;

interface Connection<T> {
  pageInfo: { hasNextPage: boolean };
  nodes: (T | null)[];
}

type Team = NonNullable<GitHubOpenPullRequest['requested_teams']>[number];
type Reviewer = (GitHubUser & { __typename: 'User' | 'Bot' }) | (Team & { __typename: 'Team' });

interface ReviewNode {
  id: string;
  isDraft: boolean;
  reviewRequests: Connection<{ requestedReviewer: Reviewer | null }>;
  reviews: Connection<GitHubReview>;
}

interface ReviewResponse {
  data?: { nodes?: (ReviewNode | null)[] };
  errors?: { path?: (string | number)[] }[];
}

interface ReviewTarget {
  pr: GitHubOpenPullRequest;
  token: string;
}

function completeReviews(pr: GitHubOpenPullRequest, node: ReviewNode): GitHubReview[] | undefined {
  if (
    node.id !== pr.node_id ||
    typeof node.isDraft !== 'boolean' ||
    !Array.isArray(node.reviewRequests?.nodes) ||
    !Array.isArray(node.reviews?.nodes) ||
    node.reviewRequests?.pageInfo?.hasNextPage !== false ||
    node.reviews?.pageInfo?.hasNextPage !== false
  )
    return;

  const users: GitHubUser[] = [];
  const teams: Team[] = [];
  for (const request of node.reviewRequests.nodes) {
    const reviewer = request?.requestedReviewer;
    if (!reviewer?.id) return;
    if (reviewer.__typename === 'Team') teams.push(reviewer);
    else if (reviewer.__typename === 'User' || reviewer.__typename === 'Bot') users.push(reviewer);
    else return;
  }
  const reviews: GitHubReview[] = [];
  for (const review of node.reviews.nodes) {
    if (!review || (review.user && !review.user.id)) return;
    reviews.push(review);
  }
  pr.draft = node.isDraft;
  pr.requested_reviewers = users;
  pr.requested_teams = teams;
  return reviews;
}

async function readBatch<T extends ReviewTarget>(batch: T[], reviews: Map<T, GitHubReview[]>) {
  try {
    const response = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${batch[0].token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: QUERY,
        variables: { ids: batch.map((item) => item.pr.node_id) },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return;
    const { data, errors } = (await response.json()) as ReviewResponse;
    // GitHub can return partial data with HTTP 200. A field error can turn
    // an actual reviewer into a null, so retry the affected PR via REST.
    if (errors?.some(({ path }) => path?.[0] !== 'nodes' || typeof path[1] !== 'number')) return;
    const failed = new Set(errors?.map(({ path }) => path?.[1]));
    batch.forEach((item, index) => {
      const node = data?.nodes?.[index];
      if (!node || failed.has(index)) return;
      const complete = completeReviews(item.pr, node);
      if (complete) reviews.set(item, complete);
    });
  } catch {
    // Timeouts and invalid responses also fall back to bounded REST reads.
  }
}

/** Never send node IDs from one installation using another installation's credential. */
export async function readReviewBatches<T extends ReviewTarget>(
  items: T[],
  reviews: Map<T, GitHubReview[]>
) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    if (!item.pr.node_id) continue;
    const group = groups.get(item.token) ?? [];
    group.push(item);
    groups.set(item.token, group);
  }
  const batches: T[][] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += PRS_PER_BATCH)
      batches.push(group.slice(i, i + PRS_PER_BATCH));
  }
  for (let i = 0; i < batches.length; i += CONCURRENT_BATCHES) {
    await Promise.all(
      batches.slice(i, i + CONCURRENT_BATCHES).map((batch) => readBatch(batch, reviews))
    );
  }
}
