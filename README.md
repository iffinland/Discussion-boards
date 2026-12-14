# Qortal Discussion Boards

Qortal Discussion Boards is a Qortal qApp for managing forum-style conversations on QDN.
It supports main topics, sub-topics, thread replies, role-based moderation, image attachments,
and Qortal-native authentication through `qapp-core`.

## What the app does

- Loads forum structure from QDN resources.
- Loads thread posts on demand instead of pulling the full post set on first render.
- Shows only what can be traced to its QDN publisher (see [Trust model](#trust-model)).
- Supports forum roles backed by a QDN role registry.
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
- A post is deleted by a delete marker from its author or from an Admin, Super Admin, or SysOp.
- Moderators can lock and solve sub-topics, pin posts, and close polls.
- Anyone else's copy of a post counts only for their own like, vote, or tip.
- Roles come only from the registry published by the primary SysOp. Only the SysOp can change it.
- A change is always applied to the newest published version, which is read again before publishing.

Access limits and hidden topics only affect what the app shows. Everything on QDN is public.

## Current architecture notes

- `ForumProvider` connects loading (`useForumDataQuery`, `useForumThreads`) and writing (`useForumCommands`).
- `forumResolver` turns the published copies of an item into the one that is shown.
- `forumRecords` lists and reads documents, and keeps new publications until the node lists them.
- `forumQdnService` loads the forum and threads, and builds the documents to publish.
- `forumSearchIndexService` writes the indexes read by versions before 1.2.0.
- `forumRolesService` reads and publishes the forum role registry.
