# ZapDesk Scripts

This directory contains utility scripts for the ZapDesk project.

## capture-screenshots.mjs

Takes 1280x720 screenshots of the main pages from a browser you have already signed in to (Chrome or Edge started with `--remote-debugging-port=9222`), because ZapDesk's Microsoft sign-in cannot be scripted. Capture from the KnowAllTest demo organization only. See `.claude/skills/capture-app-screenshots.md` for setup and options.

```bash
node scripts/capture-screenshots.mjs --org KnowAllTest --only reporting --range 30
```

## create-backlog.mjs

Creates a realistic backlog of work items in Azure DevOps for demo/testing purposes. Supports multiple process templates (Agile, Scrum, T-Minus-15) with template-specific work item types and hierarchies.

### Prerequisites

1. **Azure DevOps Personal Access Token (PAT)**
   - Go to https://dev.azure.com/{your-org}/_usersSettings/tokens
   - Click "New Token"
   - Set name: "ZapDesk Backlog Creator"
   - Set organization: Select your organization
   - Set expiration: Choose appropriate duration
   - Set scopes: **Work Items (Read, Write)**
   - Click "Create" and copy the token

2. **Environment Variable**
   Set your Personal Access Token as an environment variable:

   ```bash
   export AZURE_DEVOPS_PAT="your_personal_access_token_here"
   ```

   Or add to `.env.local` in the project root:

   ```bash
   AZURE_DEVOPS_PAT=your_personal_access_token_here
   ```

### Supported Templates

| Template       | Work Item Hierarchy                         | File                         |
| -------------- | ------------------------------------------- | ---------------------------- |
| **Agile**      | Epic → Feature → User Story → Task/Bug      | `dummy-agile-backlog.mjs`    |
| **Scrum**      | Epic → Feature → PBI → Task/Bug/Impediment  | `dummy-scrum-backlog.mjs`    |
| **T-Minus-15** | Epic → Feature → Task/Bug/Enhancement/Issue | `dummy-tminus15-backlog.mjs` |

### Usage

**Set up PAT** (in `.env.local` or export directly):

```bash
export AZURE_DEVOPS_PAT="your_token_here"
```

**Dry Run (Preview)** - See what would be created:

```bash
node scripts/create-backlog.mjs -o KnowAllTest -p "ABC Inc (Agile)" -t agile --dry-run
```

**Create Backlog** - Actually create the work items:

```bash
node scripts/create-backlog.mjs -o KnowAllTest -p "ABC Inc (Agile)" -t agile
```

**Delete and Recreate** - Remove all existing dummy items and recreate fresh:

```bash
node scripts/create-backlog.mjs -o KnowAllTest -p "ABC Inc (Agile)" -t agile --delete-existing
```

**Show Help:**

```bash
node scripts/create-backlog.mjs --help
```

### Upsert Behavior

The script uses GUID markers embedded in work item descriptions for reliable matching:

```html
<!-- BACKLOG-GUID:abc123-def456-... -->
```

- **Matching**: Work items are matched by GUID marker in description
- **Update**: If a matching GUID is found, the existing item is updated
- **Create**: If no match is found, a new work item is created with a new GUID
- **State**: Items are created in "New" state, then transitioned to target state (Azure DevOps doesn't allow creating directly in Closed/Active state)

This allows you to safely re-run the script to:

- Add new work items to an existing backlog
- Update descriptions, priorities, or effort estimates
- Maintain consistent item identity across runs

### What Gets Created

The Agile backlog creates a Website Support Epic with 12 monthly blocks (~243 items):

```
Website Support (Epic)
├── Support Setup (Feature) - Enabler
│   └── User Story with setup tasks
├── Block 1-3: Completed months (Features) - Closed state
│   └── "As a user, I want to be supported" (User Story)
│       └── 35-40 support tickets each (Tasks, Bugs, User Stories)
├── Block 4: Current month (Feature) - Active state
│   └── User Story with ~5 active tickets
└── Block 5-12: Future months (Features) - New state
    └── Monthly checkpoint tasks only
```

**Tagging:**

- All items tagged with `dummy` for identification
- Only support tickets tagged with `ticket` (appear in ZapDesk)
- Website build items are NOT tagged with `ticket`

**States:**

- Blocks 1-3: Closed (completed work)
- Block 4: Active (current work)
- Blocks 5-12: New (future work)

### Output

The script will display progress as it creates items:

```
🚀 Azure DevOps Backlog Creator

Template: Agile
Organization: KnowAllTest
Project: ABC Inc (Agile)
Top-level items: 3
Total work items: 170

Creating backlog items...

Creating Epic: Corporate Website Launch
✓ Created Epic #100: Corporate Website Launch
  Creating Feature: Website Foundation & Infrastructure
  ✓ Created Feature #101: Website Foundation & Infrastructure
    Creating User Story: Set up development environment and tooling
    ✓ Created User Story #102: Set up development environment and tooling
      Creating Task: Configure Next.js project with TypeScript
      ✓ Created Task #103: Configure Next.js project with TypeScript
      ...
```

After completion, you can view the backlog at:

```
https://dev.azure.com/{your-org}/{your-project}/_workitems
```

### Troubleshooting

**Authentication Error**

- Verify your PAT is correct and not expired
- Ensure the PAT has "Work Items (Read, Write)" scope
- Check that the organization name is correct

**Project Not Found**

- Verify the project name exactly matches (case-sensitive)
- Ensure your PAT has access to the project
- Check that you have permissions to create work items in the project

**Work Item Type Not Found**

- Ensure your project uses the correct process template for the backlog you're creating
- Agile backlog requires Agile template
- Scrum backlog requires Scrum template
- T-Minus-15 backlog requires T-Minus-15 template

**Backlog File Not Found**

- Ensure the corresponding backlog file exists (e.g., `dummy-agile-backlog.mjs`)
- Some templates may not have backlog data created yet

### Customization

To modify the backlog content, edit the corresponding backlog file:

- `scripts/dummy-agile-backlog.mjs` - Agile template
- `scripts/dummy-scrum-backlog.mjs` - Scrum template
- `scripts/dummy-tminus15-backlog.mjs` - T-Minus-15 template

The data structure is:

```javascript
{
  type: 'Epic',  // or 'Feature', 'User Story', 'Task', 'Bug', etc.
  title: 'Epic title',
  description: 'HTML-formatted description',
  priority: 1,  // 1=Urgent, 2=High, 3=Normal, 4=Low
  tags: ['ticket', 'other-tags'],
  storyPoints: 5,  // For User Stories/PBIs
  remainingWork: 8,  // For Tasks (hours)
  children: [...]  // Nested work items
}
```

### Safety

- The script includes a `--dry-run` mode to preview changes
- Always test with dry-run first before creating items
- Work items can be deleted from Azure DevOps if needed
- Consider using a test project for initial testing

## Backlog Files

| File                         | Description                                          | Status      |
| ---------------------------- | ---------------------------------------------------- | ----------- |
| `dummy-agile-backlog.mjs`    | Corporate marketing website backlog (Agile template) | ✅ Complete |
| `dummy-scrum-backlog.mjs`    | Software development backlog (Scrum template)        | 📝 Planned  |
| `dummy-tminus15-backlog.mjs` | Software development backlog (T-Minus-15 template)   | 📝 Planned  |

## Other Scripts

- `generate-icons.mjs` - Generate icon assets
- `generate-logo.js` - Generate logo assets

## zendesk-export.mjs and zendesk-import.ts

Move tickets out of Zendesk into Azure DevOps: export everything read-only, review it, then import one Task per ticket.

Both read one config file. It holds the real organisation, mapping and secret paths, so keep it **outside this repository**. Keep the export folder outside it too, because the export is customer data. `scripts/zendesk-import.config.example.json` shows the shape; `scripts/zendesk-import.config.json` is git-ignored in case one is put here by mistake.

| Key                                                        | What it is                                                                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `devopsOrg`, `devopsPatFile`                               | The Azure DevOps organisation, and a file holding a PAT with Work Items (Read & Write)                                        |
| `exportDir`                                                | Where the export is written and the import reads it                                                                           |
| `zendeskSubdomain`, `zendeskClientId`, `zendeskSecretFile` | A Zendesk OAuth client (client credentials, scope `read`) and the file holding its secret                                     |
| `zendeskImageHosts`                                        | Hosts serving pictures pasted into Zendesk comments: the subdomain, and any host-mapped domain                                |
| `projects`                                                 | Requester email domain → DevOps project. Tickets from other domains are skipped                                               |
| `assignees`                                                | Zendesk assignee name → DevOps identity. Tickets assigned to anyone else are skipped, so this also picks the subset to import |
| `workItemType`                                             | What to create; `Task` by default                                                                                             |

The PAT needs the Work Items (Read & Write), Project and Team (Read) and Service Hooks (Read) scopes. Scopes aren't enough on their own: the account that owns the PAT also needs these permissions in each target project (Project settings → Permissions, or on the area path), or the import stops with a permission error:

- **Bypass rules on work item updates**: every write uses `bypassRules=true`, so a Task can be created already Closed or Pending and keep its original created date.
- **Suppress notifications for work item updates**: every write uses `suppressNotifications=true`.
- **View subscriptions** for service hooks, which Project Collection Administrators have, so the import can check that no hook fires.

```bash
node scripts/zendesk-export.mjs --config ../private/zendesk.json      # read-only; writes raw/, attachments/, zendesk-export.xlsx
bun scripts/zendesk-import.ts --config ../private/zendesk.json 46 21  # dry run: validates, writes nothing
bun scripts/zendesk-import.ts --config ../private/zendesk.json --commit 46 21
bun scripts/zendesk-import.ts --config ../private/zendesk.json all    # every ticket in the export
```

The import never emails a customer, and checks that in code rather than relying on whoever runs it:

- It writes to DevOps directly, never through ZapDesk's API, whose routes send mail.
- It never adds the `email` or `email-from:` tags, so later replies from ZapDesk don't mail the requester either.
- Every write carries `suppressNotifications=true`, and only the configured work item type is created. `src/lib/zendesk-import.ts` refuses any write that breaks either rule.
- Before writing, it lists the organisation's service hooks (which `suppressNotifications` doesn't stop) and stops if any would fire for that work item type in a target project, or belongs to a project it can't identify.

Each ticket keeps its title, first message, every later comment in order (opened with the original author and date, since DevOps shows the importer as the author), attachments, state, assignee, priority and original created date. Pictures pasted into comments are downloaded during the import over HTTPS, with the Zendesk token sent only to the configured hosts, then uploaded to DevOps and relinked. The export also keeps copies of them. The requester's name and address open the description. On a ticket tagged `zendesk-import` ZapDesk reads these lines back for display (#712): the requester is the Zendesk requester, and each comment shows under its original author and time, internal notes marked as such. Nothing is rewritten in DevOps, and ZapDesk refuses a new comment that opens with the import's header.

Each ticket is tagged `ticket`, so ZapDesk lists it, and `zendesk-import` and `zendesk:<id>`, so the import can be found, or removed, by tag. `ticket` carries no address, so ZapDesk still has no customer to email. A rerun skips a ticket whose comments and files are all there, and stops at one that is only partly imported, so nothing is skipped or written twice: delete that Task and run again.

States: new → New, open → Active, pending → Pending, hold → Blocked, solved and closed → Closed (the T-Minus-15 Task has no Resolved).
