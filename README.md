# email

Read mail and prepare drafts, from the command line or from TypeScript, for
Fastmail and iCloud accounts. An app can also send a saved Fastmail draft. The
command line cannot send.

`email` runs a pinned copy of [Himalaya](https://github.com/pimalaya/himalaya)
for the mail protocols. Apps use this package and never call Himalaya
themselves.

## Install

Needs Node 24.12 or later, on an Apple silicon Mac or 64-bit Intel Linux.

```sh
pnpm add @dungle-scrubs/email
```

Then download Himalaya 3.0.0. The download is kept only when it matches the
checksum in this package:

```sh
pnpm exec email setup
```

## Accounts

List the accounts in `~/.config/email/config.json`:

```json
{
  "accounts": {
    "work": {
      "provider": "fastmail",
      "address": "me@example.com",
      "name": "My Name",
      "credential": ["security", "find-generic-password", "-w", "-s", "email-work"]
    },
    "home": {
      "provider": "icloud",
      "address": "me@icloud.com",
      "login": "me",
      "credential": ["security", "find-generic-password", "-w", "-s", "email-home"]
    }
  }
}
```

`credential` is a command that prints the secret, or writes it to file
descriptor 3 when the password manager refuses to print it. The secret itself
never goes in this file. The command runs once per client, and the secret stays in memory.

- **Fastmail** takes an API token. Give it access to email without permission
  to send. To send, add `sendCredential`, a command for a second token that
  also has permission to submit mail. Only `send` uses it.
- **iCloud** takes an app-specific password. `login` is the part of the Apple
  Account's iCloud address before the `@`.

An app that holds its own IMAP connections (see below) also needs an app
password for each Fastmail account: add `mailCredential`, a command that prints
it. iCloud reuses `credential`. Both sign in as the address unless `mailLogin`
names another login.

`email check --account work` signs in and reports whether the server accepted
it.

## Command line

Inside a project, run these as `pnpm exec email ...`, or install the
package globally with `pnpm add -g @dungle-scrubs/email`.

```sh
email search --with sarah@example.com --since 2026-12-01
email read <id>
email conversations sarah@example.com
email draft --to sarah@example.com --subject "Terms" --text-file reply.txt
email draft --in-reply-to <id> --text-file reply.txt
email mark-read <id>
```

Pass `--account` when there is more than one. `--json` prints the result, or
`{"error":{"code","message"}}`, on stdout. `email --help` lists every option
and exit code.

An iCloud ID belongs to the mailbox it was found in. `read` and
`--in-reply-to` look in the inbox unless `--mailbox` names another one. At
Fastmail they find a message by its ID alone. `mark-read` always needs
`--mailbox` for a message outside the inbox.

## TypeScript

```ts
import { openEmail } from "@dungle-scrubs/email";

const email = await openEmail();
if (!email.ok) throw email.error;
const found = await email.value.search({ account: "work", with: "sarah@example.com" });
```

Every call returns `{ ok: true, value }` or `{ ok: false, error }`, and
`error.code` is one of `not-set-up`, `not-found`, `invalid`, `failed` or
`unclear`, which means a write may have happened, in whole or in part.

## Behavior

### Search

Search covers every mailbox except trash and junk, newest first. `complete` is
false when more messages match than were returned, or some could not be read.

### Conversations

At Fastmail, threads are the ones Fastmail shows, and `receivedAt` is when its
server took each message in. Elsewhere, messages are in one thread when a chain
of shared message IDs joins them, and `receivedAt` is null.

`missing` lists the messages of a thread that the search did not find, such as
deleted ones or ones that leave out the address.

### Quoted mail

`textWithoutQuote` leaves out the earlier mail quoted at the end of a message,
and the "On <date> <name> wrote:" line above it. It is the whole text when nothing else
would be left.

### Drafts

A reply goes to the sender's Reply-To address, or From without one. A reply to
a message you sent goes to its recipients. If the answer to a save is lost,
the draft is looked up before anything is reported, and `unclear` means it was
not found. A draft is never saved a second time on its own.

`discard({ account, id })` moves an unsent draft to Trash. It refuses any other
message.

### Attachments

```ts
await email.value.draft({
  account: "work",
  attachments: [{ content: await readFile("terms.pdf"), name: "terms.pdf", type: "application/pdf" }],
  subject: "Terms",
  text: "The terms are attached.",
  to: ["sarah@example.com"],
});
```

A draft takes up to 20 files and 25 MB in all. The files come as bytes. This
package opens no path or link for them.

`read` and `conversations` list the files of a message, each with an `id`.
`attachment({ account, id, attachmentId })` returns the bytes of one. Its name
and type are what the sender wrote, so treat them as untrusted.

### Sending

`send({ account, id })` sends a saved Fastmail draft exactly as it is, then
moves it to Sent. Changing a draft at Fastmail gives it a new ID, so the ID you
checked is the text that goes out.

Each draft is submitted at most once, ever. The attempt is recorded on disk
first, so this holds after a crash or a restart. If Fastmail's answer is lost,
its own list of sent mail decides:

- `ok`: it was sent. `filed` is false when it could not be moved out of Drafts.
- `failed`: nothing was sent. A draft Fastmail refused can be sent later. One
  canceled at Fastmail needs a new draft.
- `unclear`: nobody could confirm it. It will not be tried again. Look in Sent.

Calling `send` again for the same draft reports what happened the first time.
It never sends a second copy.

### Sending over SMTP

An app that keeps its own drafts and its own record of what it sent can submit a
finished message to any SMTP server:

```ts
import { smtpSend } from "@dungle-scrubs/email/smtp";

const result = await smtpSend(
  { body, from: "me@example.com", recipients: ["sarah@example.com"] },
  { host: "smtp.example.com", port: 465, security: "tls", auth: { user, pass } },
);
```

`body` is the whole message, headers included. Each call makes one attempt, and the
caller must prevent a second one:

- `accepted`: the server took the message.
- `rejected`: the server refused it, at `stage`. `reply` holds only its codes.
- `uncertain`: the message went out and no clear answer came back. Do not send it
  again without a person deciding.

An error means nothing was sent. The password is used only over a verified TLS
connection.

### Held IMAP connections

An app that names messages by folder and UID can hold its own connection. Each
session can do one job and nothing else:

`openMailAccounts()` reads `config.json`, runs each mail credential command
once, and returns the accounts with their IMAP and SMTP servers, ready for the
sessions below. Accounts without mail access are listed in `skipped`. A command
that gives no secret fails the whole call.

```ts
import {
  openMailAccounts,
  openMutating,
  openPurge,
  openReadOnly,
  openSeenSession,
  openSendSession,
} from "@dungle-scrubs/email/imap";
```

- `openReadOnly` lists folders, reads messages and waits for new ones. It never
  changes the mailbox, not even the seen flag. `fetchSentRecipients` collects
  the addresses in Sent the same way.
- `openSeenSession` marks one message read. A refusal is an error.
- `openSendSession` finds the Sent folder and adds a copy of a sent message.
- `openMutating` moves one message at a time to Archive, Trash or Junk, and puts
  one back in the inbox. Where the server cannot move, it copies first and
  removes the original only once the server confirms the copy.
- `openPurge` deletes one inbox message for good. The caller passes the ID of its
  own record of the purge, `x-` and 12 hex digits.

`commandSink` collects the commands a session sends. The seen session requires it.
Check them with the matching law: `findReadOnlyViolation`,
`findSeenSessionViolation`, `findSendSessionViolation`,
`findMutatingSessionViolation` or `findPurgeSessionViolation`. Each returns the reason and the first command outside
that session's job, or null. The command can name a folder.

`onEvent` hears what a connection does, with counts and message numbers but
without addresses, passwords or mail. It must not throw.

### Fastmail over JMAP

`@dungle-scrubs/email/jmap` reaches a Fastmail account through its API with
an API token instead of an app password. `openJmapReadOnly` lists mailboxes,
reads messages, follows changes from a state and waits for the server's push.
It never changes the mailbox; reading a body over JMAP does not mark it read.

```ts
import { findJmapReadOnlyViolation, jmapCallSink, openJmapReadOnly } from "@dungle-scrubs/email/jmap";

const { calls, sink } = jmapCallSink();
const session = await openJmapReadOnly(
  { name: "work", sessionUrl: "https://api.fastmail.com/jmap/session", token },
  { sink },
);
```

A session opened over `https` refuses to go on when the server's answer names
an API, download, upload or push address that is not `https`, or redirects a
request to one. A redirected API call or upload is refused wherever it leads.

The sink hears every call before it is sent: method names, argument names,
ids and patch keys, never addresses or text. `findJmapReadOnlyViolation`
checks that record and returns the first call outside the read-only set, or
null.

`openJmapSeen` marks one message read and nothing else. `addSeen(id)` sets
the message's `$seen` keyword and answers `set`, or `gone` when the server
holds no such message. `keywords(id)` reads back the keywords the server
holds. It takes the same account and sink. `findJmapSeenViolation` allows
the read-only set plus `Email/set` calls that set `keywords/$seen` to true on
one id, the same id for the whole session. It refuses any other patch key, a
second id, and any create or destroy.

`openJmapMutating` moves one message at a time between mailboxes.
`resolveTarget("archive" | "trash" | "spam")` gives the id of the mailbox with
that role. `move(id, from, to)` reads the message's mailboxes and then removes
`from` and adds `to` in one update, and `putBackToInbox(id, from)` does the
same toward the Inbox. Both refuse a message that is gone or no longer lies in
`from`, and a move that already landed answers as moved without sending
anything. `findJmapMutatingViolation` allows the read-only set plus
`Email/set` calls that update one id with exactly two patch keys, one mailbox
removed and another added. It refuses a keyword change, a create and a
destroy.

`openJmapPurge(account, actionId, { sink })` destroys one message for good:
`destroy(id)` answers `destroyed`, or `gone` when the server holds no such
message, and a second `destroy` is refused before it is sent. It takes a
minted purge record id, as the IMAP purge session does.
`findJmapPurgeViolation` allows the read-only set plus one `Email/set` whose
`destroy` lists one id.

`openJmapSend` sends one message on a token that may send; it does not open on
one that may not. `listIdentities()` returns a read-only list of
`JmapSendIdentity` records. Each has an `id`, an `email` and a
`name` (or null for a missing name). To embed a file in HTML, give the
attachment a bare `cid` such as `logo@example.test` and use
`src="cid:logo@example.test"` in the HTML.

Set `exactIdentity: true` in the send options to require the sender's address
to match an identity, ignoring case. Otherwise a domain wildcard can match.

`send(message, { saveSent, beforeSubmit })` uploads the files, then makes
the message and submits it in one request. The server moves
that message to Sent, or destroys it when `saveSent` is false, so there is
never a second copy. It answers one of these:

- `accepted`: the server returned `emailId` and `submissionId`. You get both
  even when the copy stayed in Drafts and `filed` is false.
- `rejected`: nothing was sent. `reason` is a JMAP error type, `unknown`,
  `no-identity`, `no-drafts-mailbox`, `no-sent-mailbox`, `upload-limit` (one file),
  `attachment-limit` (all files), `request-limit` (the serialized request exceeds
  the advertised limit), or what `beforeSubmit` answered. A JMAP limit refusal
  from the server returns `limit`. The session tries to remove a refused draft
  only after verifying it created that draft. Cleanup can fail.
- `uncertain`: the answer was lost, or does not say for certain that nothing
  was sent, as with `serverFail` or a bare HTTP status. The message may be on
  its way. Do not send it again without asking a person.

The session checks the serialized request size before calling `beforeSubmit`.
If the callback throws, the error propagates and nothing is sent. For session,
API and upload failures before submission, `JmapError.status` gives the HTTP
error status when available. `JmapError.type` gives a recognized error type
such as `serverFail` or `request-limit`, or `undefined` for an unknown type.

`findJmapSendViolation` allows the read-only set, `Identity/get`, uploads, one
message made and submitted in one request, and one message destroyed after
that. The submission may not name recipients of its own.

`@dungle-scrubs/email/mime` has the helpers the read-only session uses to pick
and decode the text of a message.

### Untrusted content

`html` and `text` are what the sender wrote. Clean the HTML before showing it.

## Files

| Path                   | Holds                                          |
| ---------------------- | ---------------------------------------------- |
| `~/.config/email`      | The account settings                           |
| `~/.local/share/email` | The pinned Himalaya                            |
| `~/.local/state/email` | The settings Himalaya reads, and a mark for each draft sent |

The matching `XDG_*_HOME` variables move them.

## Development

`pnpm install`, then `pnpm check` for lint, types, build, tests and the
[oracles](https://github.com/TanStack/oracles) over `src/rules`. The tests run
the real Himalaya on made-up mailboxes in a temporary folder.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/).
A `feat:` or `fix:` commit on `main` opens a release pull request, and
merging that publishes the version to npm.

## License

[MIT](LICENSE)
