# CLAUDE.md - ZapDesk Project Guidelines

This document provides guidance for AI assistants (like Claude) working on the ZapDesk project.

## Project Overview

ZapDesk is a Zendesk-style support ticketing portal that integrates with Azure DevOps. It allows clients to view and manage support tickets through a familiar interface while using Azure DevOps as the backend work item tracker.

## Public Repository: No Private Information

**This repository is public.** Everything committed is published permanently: code, docs, tests, fixtures, screenshots, commit messages, branch names, and the text of issues, pull requests and review comments. A force-push or a deleting commit doesn't remove anything. GitHub keeps old commits reachable by their hash, and only GitHub Support can purge them.

Never commit or post:

- **Secrets**: tokens, PATs, client secrets, API keys, connection strings, session cookies, `.env` files.
- **Email addresses** of real people or customers. Use `@example.com` or `@example.test`. The published support address is the one exception.
- **Customer information**: client, organisation and project names, domains, and work item, ticket and comment content.
- **Real people's names**, other than maintainers as git authors. This covers colleagues, customers, requesters and assignees.
- **Internal identifiers**: tenant, client and subscription IDs, internal URLs, and production resource names.
- **Logs, HAR files, dumps or API responses** from a real organisation.

**Screenshots**: capture from the `KnowAllTest` Azure DevOps demo organisation only. Its projects are fictional (ABC Inc, Contoso Ltd, DEF Inc). Create fictional work items or pull requests there if you need data. Never capture from a production organisation. Check every frame for names, avatars, emails, org names and toasts, hide or crop anything real, and say in the PR what you hid. If in doubt, leave it out.

**Test data**: use fictional names (Alex Morgan, Sam Taylor), companies (Contoso, ABC Inc) and `example.com` addresses. Don't copy real tickets, even renamed.

**If something slips through**: rotate any secret at once, rewrite the unmerged branch so no commit contains it, clean the PR description and comments, and tell a maintainer so they can ask GitHub Support to purge it.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the full guide.

## Architecture

### Tech Stack

- **Frontend**: Next.js 16 with App Router, React 19, TypeScript
- **Runtime**: Node.js (production), Bun (local development)
- **Package Manager**: Bun
- **Styling**: Tailwind CSS 4 with custom CSS variables for theming
- **Authentication**: NextAuth.js with Azure AD provider
- **Backend API**: Azure DevOps REST API
- **Deployment**: Azure App Service

### Key Concepts

- **Tickets** = Azure DevOps work items tagged with "ticket"
- **Organizations** = Azure DevOps projects
- **Customers** = Work item requesters/creators

## Code Style Guidelines

### TypeScript

- Use strict TypeScript with explicit types
- Prefer interfaces over types for object shapes
- Use `type` for unions, intersections, and utility types
- Export types from `@/types/index.ts`

### React Components

- Use functional components with hooks
- Prefer `'use client'` directive for interactive components
- Keep components focused and single-purpose
- Use CSS variables for theming (defined in globals.css)

### File Organization

```
src/
├── app/          # Next.js App Router pages and API routes
├── components/   # Reusable React components
│   ├── layout/   # Layout components (Sidebar, Header, MainLayout)
│   ├── common/   # Shared UI components (Avatar, StatusBadge)
│   └── tickets/  # Ticket-specific components
├── lib/          # Utility functions and services
└── types/        # TypeScript type definitions
```

### Naming Conventions

- **Files**: kebab-case for multi-word files, PascalCase for components
- **Components**: PascalCase (e.g., `TicketList`, `StatusBadge`)
- **Functions**: camelCase (e.g., `fetchTickets`, `handleSubmit`)
- **CSS Variables**: kebab-case with `--` prefix (e.g., `--primary`, `--text-muted`)

## Development Guidelines

### Adding New Features

1. Create types in `src/types/index.ts`
2. Add API route in `src/app/api/`
3. Create components in appropriate `src/components/` subfolder
4. Add page in `src/app/`
5. Update documentation

### Azure DevOps Integration

- All DevOps API calls go through `src/lib/devops.ts`
- Use the user's OAuth token for authenticated requests
- Use PAT (Personal Access Token) for service account operations (email webhook)
- Work items must have "ticket" tag to appear in ZapDesk

### Authentication Flow

1. User clicks "Sign in with Microsoft"
2. Redirected to Azure AD for authentication
3. Token includes Azure DevOps scope
4. Token stored in NextAuth session
5. API routes extract token from session

### Error Handling

- Return appropriate HTTP status codes from API routes
- Log errors server-side with `console.error`
- Show user-friendly error messages in UI
- Handle loading states in components

### Security

- **Keep private information out of the public repo**: no secrets, real email addresses, customer data or real names, in code, screenshots or PR text. See [Public Repository: No Private Information](#public-repository-no-private-information) above. Use generic references like "configured mailbox" or "your support email" in docs.

## Testing

### Manual Testing Checklist

1. Sign in with Microsoft account
2. View ticket list (should show work items tagged "ticket")
3. Click on a ticket to view details
4. Add a comment
5. Change ticket status
6. View organizations and customers

### Playwright Tests

Tests are in `/tests` directory. Run with:

```bash
bun run test
```

## Code Quality & CI/CD

### Running Checks Locally

**CRITICAL: ALWAYS run `bun run check` before pushing to ensure CI will pass.** Failing to do so may cause CI/CD pipeline failures.

Before pushing code, run all checks to ensure CI will pass:

```bash
# Run all checks at once (recommended)
bun run check

# Individual checks
bun run typecheck      # TypeScript type checking
bun run lint           # ESLint code linting
bun run lint:fix       # ESLint with auto-fix
bun run format:check   # Prettier formatting check
bun run format         # Auto-format with Prettier
```

### CI Pipeline

The CI workflow (`.github/workflows/ci.yml`) runs automatically on:

- Every pull request to `main`
- Every push to `main`

It runs these jobs in parallel, then builds if all pass:

1. **Lint** - ESLint checks
2. **Format** - Prettier formatting verification
3. **Type Check** - TypeScript compilation check
4. **Build** - Next.js production build (runs after other checks pass)

All checks must pass before a PR can be merged.

### Code Style

- **Prettier** handles formatting (see `.prettierrc`)
- **ESLint** handles code quality (see `eslint.config.mjs`)
- **TypeScript** handles type safety (see `tsconfig.json`)

When making changes:

1. Run `bun run format` to auto-format code
2. Run `bun run lint:fix` to auto-fix linting issues
3. Run `bun run check` to verify all checks pass

## Common Tasks

### Adding a New View Filter

1. Add filter definition in `src/app/api/devops/tickets/route.ts`
2. Add view to sidebar in `src/components/layout/Sidebar.tsx`
3. Add title mapping in `src/app/tickets/page.tsx`

### Adding a New Status

1. Add to `TicketStatus` type in `src/types/index.ts`
2. Add CSS class in `src/app/globals.css`
3. Add mapping in `mapStateToStatus` in `src/lib/devops.ts`
4. Add to `StatusBadge` config in `src/components/common/StatusBadge.tsx`

### Modifying Theme Colors

1. Brand tokens live in the `@theme static` block of `src/app/globals.css`, named to match the other KnowAll apps:
   - `--color-brand` (KnowAll luminous green `#9dff0a`), `--color-brand-hover` (`#b4ff3d`, lighter)
   - `--color-brand-foreground` (gray-950 ink for text/icons on brand fills; never white on lime)
   - `--color-brand-on-light` (`#4d7c0f`, brand text on white, e.g. email)
   - `--color-primary` / `--color-primary-foreground` / `--color-ring` alias those
2. Use `bg-brand`, `text-brand`, `text-brand-foreground`, tints like `bg-brand/15`, or `var(--color-brand)` in inline styles. Shared variants: `.btn-primary`, `.badge-brand`, `.badge-brand-subtle`. Never put a raw brand hex in a component; `src/lib/brand.ts` mirrors the hexes for email and `<meta>` only.
3. Status green (success / resolved / paid / on track) is `--color-success` (`#22c55e`), not the brand. Bitcoin/Lightning stays `#f7931a`.
4. Logos: edit colours in `scripts/generate-logo.js`, run it, then `bun run generate-icons` (PNG/ICO) and `bun run scripts/generate-email-assets.mjs`.
5. Other CSS variables (surfaces, status, text) are under `:root`; the theme is dark by default.

## Environment Variables

| Variable                                                                                                         | Description                                                                                                                                                                                                                                           | Required                                            |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `NEXTAUTH_URL`                                                                                                   | Base URL of the application                                                                                                                                                                                                                           | Yes                                                 |
| `APP_URL`                                                                                                        | Public base URL used to build links and asset paths in outbound email                                                                                                                                                                                 | No (default: `NEXTAUTH_URL`)                        |
| `NEXTAUTH_SECRET`                                                                                                | Secret for NextAuth encryption                                                                                                                                                                                                                        | Yes                                                 |
| `AZURE_AD_CLIENT_ID`                                                                                             | Azure AD application client ID                                                                                                                                                                                                                        | Yes                                                 |
| `AZURE_AD_CLIENT_SECRET`                                                                                         | Azure AD application client secret                                                                                                                                                                                                                    | Yes                                                 |
| `AZURE_AD_TENANT_ID`                                                                                             | Azure AD tenant ID of the organisation running ZapDesk                                                                                                                                                                                                | Yes                                                 |
| `AZURE_AD_MULTI_TENANT`                                                                                          | `true` lets admins of other Entra tenants install ZapDesk through `/install`; the app registration must be multi-tenant                                                                                                                               | No (default: single tenant)                         |
| `APPROVED_TENANT_IDS`                                                                                            | Comma-separated Entra tenant IDs of the organisations approved to use ZapDesk. The KnowAll tenant is always approved, and so is `AZURE_AD_TENANT_ID` when it is a GUID (not `common`/`organizations`); anyone else sees `/not-approved`               | No (default: empty, so only those two are approved) |
| `AZURE_DEVOPS_ORG`                                                                                               | Default Azure DevOps organization for requests that do not name one (`x-devops-org`); there is no built-in default                                                                                                                                    | Yes                                                 |
| `AZURE_DEVOPS_PAT`                                                                                               | Personal Access Token for service account                                                                                                                                                                                                             | For email integration                               |
| `EMAIL_WEBHOOK_SECRET`                                                                                           | Shared secret for `/api/email/poll` and `/api/email/webhook`                                                                                                                                                                                          | For email integration                               |
| `MAIL_POLL_MAILBOX`                                                                                              | Mailbox ZapDesk polls for inbound email                                                                                                                                                                                                               | For inbound email                                   |
| `MAIL_POLL_SINCE`                                                                                                | Also log emails received after this time (ISO date) that someone opened before ZapDesk polled, at most 7 days back; set it to the deploy time of the version that added it (#804)                                                                     | No (default: unread mail only)                      |
| `MAIL_FROM`                                                                                                      | Sender address for outbound mail                                                                                                                                                                                                                      | For outbound email                                  |
| `MAIL_FROM_NAME`                                                                                                 | Display name for outbound mail                                                                                                                                                                                                                        | No (default: ZapDesk Support)                       |
| `MAIL_TENANT_ID`                                                                                                 | Tenant ID for the dedicated mail Azure AD app                                                                                                                                                                                                         | For email integration                               |
| `MAIL_CLIENT_ID`                                                                                                 | Client ID for the dedicated mail Azure AD app                                                                                                                                                                                                         | For email integration                               |
| `MAIL_CLIENT_SECRET`                                                                                             | Client secret for the dedicated mail Azure AD app                                                                                                                                                                                                     | For email integration                               |
| `SUPPORT_TEAM_NOTIFY_EMAIL`                                                                                      | Support team address(es), comma- or semicolon-separated: told about every new email ticket, and about customer replies on unassigned tickets                                                                                                          | No                                                  |
| `PROJECT_MANAGER_EMAILS`                                                                                         | JSON mapping of Azure DevOps project to the manager copied on that organisation's ticket mail, e.g. `{"Project": "manager@example.com"}`. Visible Cc: the manager is at the customer's own organisation                                               | No                                                  |
| `ZAPDESK_LOGO_URL`                                                                                               | Override URL for the ZapDesk logo in outbound email                                                                                                                                                                                                   | No (default: `${APP_URL}/email/zapdesk-logo.png`)   |
| `KNOWALL_LOGO_URL`                                                                                               | URL of the KnowAll AI logo for the outbound email footer. Unset, the footer shows a "Powered by KnowAll AI" wordmark instead — there is no logo asset in this repo                                                                                    | No (default: unset)                                 |
| `GITHUB_TOKEN`                                                                                                   | Server-side token for GitHub issues and pull requests, on the mapped repositories: Pull requests read-only; Issues read-only to only show issues, or read and write to change them from ZapDesk                                                       | For GitHub issues                                   |
| `GITHUB_PROJECT_REPOS`                                                                                           | JSON mapping of Azure DevOps project name to GitHub repositories, e.g. `{"Project": ["owner/repo"]}`, or `["owner/*"]` for a whole GitHub organization. A plain name applies only to `AZURE_DEVOPS_ORG`; use `"org/Project"` for another organisation | For GitHub issues                                   |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` | The ZapDesk GitHub App, so admins connect GitHub organisations and choose repositories on the GitHub page (`/setting`)                                                                                                                                | For the GitHub App                                  |
| `GITHUB_APPS`                                                                                                    | More GitHub Apps as a JSON array of `{appId, slug, clientId, clientSecret, privateKey, webhookSecret?}`, so each organisation can connect its own private App                                                                                         | No                                                  |
| `GITHUB_APP_WEBHOOK_SECRET`                                                                                      | Secret GitHub signs App webhooks with; issue changes then show at once                                                                                                                                                                                | No                                                  |
| `GITHUB_TICKET_LABEL`                                                                                            | The GitHub label that marks an issue as a support ticket, so it appears on the Tickets tab. Every other issue stays on the Kanban boards and project pages                                                                                            | No (default: `ticket`)                              |
| `GITHUB_USER_MAP`                                                                                                | JSON mapping of GitHub username to Azure DevOps display name, e.g. `{"github-username": "DevOps Display Name"}`; overrides usernames people save on their profile                                                                                     | No                                                  |
| `TEAM_THRESHOLD_NEEDS_ATTENTION_PENDING`                                                                         | Pending tickets threshold for "Needs Attention"                                                                                                                                                                                                       | No (default: 5)                                     |
| `TEAM_THRESHOLD_NEEDS_ATTENTION_ASSIGNED`                                                                        | Assigned tickets threshold for "Needs Attention"                                                                                                                                                                                                      | No (default: 15)                                    |
| `TEAM_THRESHOLD_BEHIND_PENDING`                                                                                  | Pending tickets threshold for "Behind"                                                                                                                                                                                                                | No (default: 2)                                     |
| `TEAM_THRESHOLD_BEHIND_ASSIGNED`                                                                                 | Assigned tickets threshold for "Behind"                                                                                                                                                                                                               | No (default: 10)                                    |
| `TEAM_RESPONSE_TIME_SAMPLE`                                                                                      | Tickets per Team page load whose comments are read to measure Avg Response (most recent first); `0` turns measuring off and shows the workload estimate (#179)                                                                                        | No (default: 50)                                    |

## Deployment

### Azure App Service

1. Create Azure App Service (Node.js 20+)
2. Configure environment variables in App Service Configuration
3. Deploy via GitHub Actions (see `.github/workflows/deploy.yml`)
4. Ensure Azure AD redirect URI includes production URL

### Release Process

Every merge to `main` deploys to the test site; a `v*` tag deploys production. Release in three steps:

```bash
# 1. Bump the version in a PR and merge it
bun pm version patch --no-git-tag-version   # or minor / major

# 2. Find the green Deploy to Azure run for the release commit and copy its SHA
gh run list --workflow deploy.yml --branch main --limit 5 --json headSha,conclusion,displayTitle

# 3. Tag exactly that SHA and push the tag to deploy production
SHA=<headSha of the green run> && git fetch origin && git tag vX.Y.Z "$SHA" && git push origin vX.Y.Z
```

Don't use `git push --follow-tags`: it starts production before the test site has run the release commit.

The version is displayed in the sidebar footer, read from `package.json` at build time.

See `/docs/DEPLOYMENT.adoc` for full release documentation.

### Pre-deployment Checklist

- [ ] All environment variables configured
- [ ] Azure AD redirect URIs updated
- [ ] NEXTAUTH_URL set to production URL
- [ ] PAT has correct permissions for DevOps org

## Troubleshooting

See `/docs/TROUBLESHOOTING.adoc` for common issues and solutions.

### Maintaining the Troubleshooting Guide

When you encounter or help resolve an issue that admins or users might face:

1. **Add it to `/docs/TROUBLESHOOTING.adoc`** in the appropriate section
2. Use the table format with clear Problem/Solution columns:
   ```asciidoc
   |**Problem description**
   |Solution with specific steps or commands.
   ```
3. Be specific about error messages and exact solutions
4. Include relevant commands, URLs, or configuration values
5. Group related issues under appropriate section headers

## Contact

- **Project Owner**: KnowAll AI
- **Repository**: https://github.com/knowall-ai/zapdesk
- **Support**: see the support channel listed on https://www.knowall.ai
