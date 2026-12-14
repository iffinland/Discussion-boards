# Qortal Discussion Boards

Qortal Discussion Boards is a Qortal qApp for managing forum-style conversations on QDN.
It supports main topics, sub-topics, thread replies, role-based moderation, image attachments,
and Qortal-native authentication through `qapp-core`.

## What the app does

- Loads forum structure from QDN resources.
- Loads thread posts on demand instead of pulling the full post set on first render.
- Shows only what can be traced to its QDN publisher (see [Trust model](#trust-model)).
- Supports forum roles that staff give and take away on QDN.
- Runs inside the Qortal environment with relative asset paths and QDN readiness handling.

## Stack

- React 19
- TypeScript
- Vite
- `qapp-core`
- React Router
- ESLint + Prettier

## Project structure

```text
src/
  components/          Shared UI building blocks
  context/             App-wide forum state orchestration
  features/forum/      Forum feature hooks and feature-level components
  hooks/               Small app-facing hooks
  pages/               Route-level screens
  services/forum/      Verification, roles, rich text, search, and ID helpers
  services/qdn/        QDN reads, writes, readiness, indexes, and roles
  services/qortal/     Qortal bridge and wallet helpers
```

## Qortal-specific rules

- Vite build base is set to `./` for Qortal compatibility.
- Static assets must stay relative-path friendly.
- QDN resources are treated as asynchronous and may require readiness polling.
- Indexes are hints only. They never decide what is shown.

## Environment variables

See [.env.example](/home/iffiolen/VS-Code-Projects/REACT-PROJECTS/Qortal_Discussions_Boards/discussion-boards-2026/.env.example).

- `VITE_QORTAL_QDN_SERVICE`: primary QDN service for forum data.
- `VITE_QORTAL_QDN_IMAGE_SERVICE`: QDN service used for uploaded images.
- `VITE_QORTAL_QDN_IDENTIFIER`: namespace prefix used for forum resources.

## Development

Install dependencies:

```bash
npm install
```

Start the dev server:

```bash
npm run dev
```

Run lint:

```bash
npm run lint
```

Run a TypeScript build check:

```bash
npx tsc -b
```

Run the tests:

```bash
npm test
```

Create a production build:

```bash
npm run build
```

## Utility scripts

- `npm run backup:workspace`
- `npm run restore:workspace`

The backup and restore flow is documented in
[scripts/BACKUP-RESTORE.md](/home/iffiolen/VS-Code-Projects/REACT-PROJECTS/Qortal_Discussions_Boards/discussion-boards-2026/scripts/BACKUP-RESTORE.md).

## Trust model

Anyone can publish any QDN identifier under their own name and write anything into the document.
Only the publisher name and the times reported by the node are reliable, so the app works like this:

- The author of an item is the publisher whose name matches the hash in the item id.
- Post text comes only from its author. Admins can also change topics and sub-topics.
- Everyone publishes only their own likes, votes, tips, and moderation decisions. The app adds them
  up when it reads a thread. Nobody can change or lose what someone else has done.
- A poll counts one vote for each wallet. A vote published after the end of the poll does not count.
- A tip counts only when the referenced payment from its sender to the author of the post exists.
- Moderators can lock and solve sub-topics, pin posts, and close polls. Admins can also hide and pin
  sub-topics and remove posts. For each setting the newest decision counts.
- The SysOp gives every other role, Super Admins give the roles below theirs, and Admins appoint
  Moderators. A role decision counts only while the person who made it still has a higher role.
- A change is always applied to the newest published version, which is read again before publishing.

Access limits and hidden topics only affect what the app shows. Everything on QDN is public.

## Published documents

Every action publishes one file, and every file costs one QDN fee. When an admin creates or changes a
topic or the text of a sub-topic, the topic index is published with it. It makes the first view faster.

| Identifier                   | Published by  | Content                                   |
| ---------------------------- | ------------- | ----------------------------------------- |
| `qdbm-topic-{id}`            | admins        | main topic                                |
| `qdbm-sub-{id}`              | author, admin | sub-topic                                 |
| `qdbm-post-{partition}-{id}` | author        | post, its edits, or its delete marker     |
| `qdbm-act-{sub-topic id}`    | anyone        | own likes and tips in one thread          |
| `qdbm-vote-{post id}`        | anyone        | own vote in one poll                      |
| `qdbm-mod-{sub-topic id}`    | staff         | own moderation decisions in one thread    |
| `qdbm-role-{address}`        | admins        | own decision about the role of one wallet |
| `qdbm-index-topics`          | admins        | topic index for the first view            |

Before 1.3.0 a like, vote, tip, or moderation was a copy of the whole post, and roles were one registry
of the SysOp (`qdbm-roles-default`). The registry is still the starting point for roles. The copies are
still read if they were published before 1 February 2027. Versions before 1.3.0 do not show
likes, votes, tips, moderation, or role changes made with 1.3.0 or later.

## Current architecture notes

- `ForumProvider` connects loading (`useForumDataQuery`, `useForumThreads`) and writing (`useForumCommands`).
- `forumResolver` turns the published copies of an item into the one that is shown.
- `forumRecords` lists and reads documents, and keeps new publications until the node lists them.
- `forumQdnService` loads the forum and threads, and builds the documents to publish.
- `forumActions` describes likes, tips, votes, and moderation, and merges the decisions of staff.
- `paymentService` checks that the payments behind tips exist.
- `forumSearchIndexService` reads and writes the topic index for the first view.
- `forumRolesService` reads role decisions and publishes new ones.
