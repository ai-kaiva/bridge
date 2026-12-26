# Kaiva Bridge

`npx @kaiva/cli` gives you `kaiva`, one command line for Kaiva Cloud and Kaiva Bridge.
Kaiva Bridge converts your API, database, documents or spreadsheets into a managed MCP server that
Claude, ChatGPT, Cursor, VS Code and other AI clients can use; Kaiva Cloud gives your app
a Postgres database with its own MCP server. This page covers the Kaiva Bridge connector,
`ai.kaiv/bridge`, first; the `kaiva` command line follows. How-to pages for every source and AI client are in
[docs](https://github.com/ai-kaiva/bridge/tree/main/docs).

## Kaiva Bridge as an MCP connector (`ai.kaiv/bridge`)

Kaiva Bridge is also an MCP server itself, so your AI client can create and manage
MCP servers from inside a chat. It is listed in the official MCP Registry as
`ai.kaiv/bridge` and in Claude's connector directory.

- Address: `https://api.kaiv.ai/api/bridge/manage/mcp` (Streamable HTTP)
- Sign-in: OAuth 2.1 with your Kaiva Bridge account (free, no card). No key to copy.
- Tools: `list_my_servers`, `get_server`, `create_server` (drafts a server from an
  OpenAPI spec URL), `create_database` (a Postgres database with a draft MCP server),
  `reintrospect_server` (refreshes a server's tools when the API
  changes), `publish_server` (switches on the named read-only tools and makes the server live), and
  `run_read_tool` (calls a live server's read-only tools through its own address).

The connector creates, publishes and calls in one chat. Publishing switches on only the
read-only tools named and needs the editor, admin or owner role; tools that change data are
switched on in the Kaiva console. Deleting servers, creating keys and
changing members stay in the console.

**VS Code and GitHub Copilot:** click Add to VS Code on [kaiv.ai/bridge](https://kaiv.ai/bridge),
or run *MCP: Add Server* in VS Code with the address above, then sign in when asked.
**Claude:** [claude.ai/directory/kaiva-bridge](https://claude.ai/directory/kaiva-bridge).
**Claude Code:** `claude mcp add --transport http --scope user kaiva-bridge https://api.kaiv.ai/api/bridge/manage/mcp`.
**Cursor and ChatGPT:** the Add menu on kaiv.ai/bridge.

Then ask: "List my Kaiva Bridge servers" or "Create a Kaiva Bridge server from
https://petstore3.swagger.io/api/v3/openapi.json".

## The command-line tool

`kaiva` is one command line for both products, with one sign-in:
[Kaiva Cloud](https://kaiv.ai/cloud) (a Postgres database with its own MCP server) and
[Kaiva Bridge](https://kaiv.ai/bridge) (an OpenAPI spec, a database such as PostgreSQL,
MySQL, MariaDB or SQL Server, documents or a remote MCP server, as a managed MCP server your
agents can call). It drives them over the [Management API](https://kaiv.ai/bridge/docs).
Every setup command is safe to run again.

```bash
npx @kaiva/cli --help
```

`@kaiva/bridge` is the same CLI under its earlier name, with the command `kaiva-bridge`, and
every older command still works: `npx @kaiva/bridge push`, `create`, `databases` and the rest
do exactly what they did.

## For your coding agent

Connect your AI agent to APIs, databases and documents with Kaiva Bridge. Install the
skill so your coding agent can set up managed MCP connections for you. Try public APIs
without an account.

Works with Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot and other compatible
coding agents.

```bash
npx skills add ai-kaiva/bridge
```

## Install

Nothing to install. Node 18+ has everything:

```bash
npx @kaiva/cli help
```

Or install it once with `npm install -g @kaiva/cli` and type `kaiva` instead of
`npx @kaiva/cli` in the commands below.

## Try it with no account

For a public API spec, one command gives you a working MCP server. No account,
no login:

```bash
npx @kaiva/cli bridge try --openapi https://petstore3.swagger.io/api/v3/openapi.json
```

You get the server's address, a key for that one server, and a claim link. The server
offers only the spec's GET operations, and lasts 72 hours or 500 calls. Open the claim
link to keep it in your workspace: it keeps its address and your plan's limits apply.
The key stops working at claim, so connect your AI client again from the console. Then
you can add an API key and switch on other operations. Coding agents can do this
themselves (`--json` prints one JSON object).

In a cloud agent sandbox (Codex cloud, Claude Code on the web), allow the domains
`api.kaiv.ai` and `registry.npmjs.org` first: their network access is off or limited by
default.

## Claude Code plugin

```bash
claude plugin marketplace add ai-kaiva/bridge
claude plugin install kaiva-bridge@kaiva
```

Or copy just the skill: `npx @kaiva/cli bridge skill install`.

## Postgres on your machine, no account

For a Postgres database that only the AI clients on your machine use, [Kaiva Postgres
MCP](https://github.com/ai-kaiva/postgres-mcp) is a free, open-source MCP server that runs
locally and only reads. It replaces the archived `@modelcontextprotocol/server-postgres`:
change the package name and nothing else changes.

```bash
claude mcp add postgres -- npx -y @kaiva/postgres-mcp postgresql://localhost/mydb
# or, from the same plugin marketplace as above (reads DATABASE_URL from your environment)
claude plugin install postgres-mcp@kaiva
```

When you need the same database in Claude.ai or ChatGPT, or for your team, `kaiva bridge push --db`
below serves it from Bridge.

## Auth

```bash
npx @kaiva/cli login
```

One sign-in, for Kaiva Cloud and Kaiva Bridge. The terminal shows a code and opens the
console. Enter the code there and approve it (owner or admin of the workspace). The key is
saved for this machine in `~/.config/kaiva-bridge/credentials.json`, readable only by you,
and both `kaiva` and `kaiva-bridge` use it. `whoami` shows the workspace and key in use;
`logout` revokes the key and removes it.

For CI and scripts, use a **Kaiva CLI key** from the console (Keys & access,
under Kaiva CLI) instead. When set, it is used in place of a saved login:

```bash
export KAIVA_TOKEN=kv_mgmt_...
```

`KAIVA_BRIDGE_TOKEN` works the same way. If both are set, `KAIVA_BRIDGE_TOKEN` wins.

`logout` revokes only a saved login. A key you supply in `KAIVA_TOKEN` or
`KAIVA_BRIDGE_TOKEN` is yours to manage: unset it, and revoke it in the console when it
is no longer needed. Signing in again revokes the login it replaces.

Kaiva CLI keys are refused by the MCP gateway, and Kaiva Bridge keys are refused
by the Management API: the two credential types are never interchangeable.

## Kaiva Cloud

A Postgres database for your app, with its own MCP server over its tables, so your AI
clients can use the same data.

```bash
kaiva cloud create <name>     # a new Postgres database, with its own MCP server
kaiva cloud list              # your databases
kaiva cloud rotate <name>     # a new connection string
kaiva cloud delete <name>     # delete it (asks for your 2FA or emailed code; recoverable for 7 days)
kaiva cloud recover <name>    # bring a deleted database back (within 7 days; asks for your code)
```

`create` waits until the database and its MCP server are ready and writes the connection
string, shown once, to `DATABASE_URL` in `.env` (a new file only you can read, or one line
added to an `.env` that has none; `--env <file>` or `--no-env` choose otherwise). Not signed
in, the database is made without an account for 72 hours, with a claim link.

`delete` and `recover` ask the person who made the key to confirm: the 6-digit code from your
authenticator app if you have 2FA on, otherwise a code we email you. On a terminal you are
asked for it; in a script, run the command again with `--code <code>` (it never waits for
input). With `--json` the result says `confirmation_required` and the method. Over the
Management API, send the code in the `X-Kaiva-Confirm` header. A deleted database can be
recovered for 7 days, with a new connection string.

`kaiva cloud --help` lists every Cloud command, functions (`kaiva cloud fn`) and hosting
(`kaiva cloud deploy`) included.

## Kaiva Bridge

```bash
kaiva bridge push <name> --openapi <url>   # an MCP server for your API
kaiva bridge push <name> --db              # an MCP server for your existing database
kaiva bridge push <name> --graphql <url>   # an MCP server for a GraphQL API
kaiva bridge push <name> --docs <folder>   # an MCP server for your documents
kaiva bridge push <name> --mcp <url>       # an MCP server in front of a remote MCP server
kaiva bridge try --openapi <url>           # try one with no account (72 hours)
kaiva bridge servers                       # your MCP servers
kaiva bridge install <name> --client claude-code|cursor   # add an MCP server to your AI client
kaiva bridge doctor <name>                 # check an MCP server works
```

### Quickstart: source to live server

```bash
# An API spec (only operations that read are exposed with --read-only)
npx @kaiva/cli bridge push my-api --openapi https://api.example.com/openapi.json --read-only

# A database: DATABASE_URL from the environment or .env; Postgres, MySQL, MariaDB or SQL Server
npx @kaiva/cli bridge push shop-db --db --read-only
# → LIVE  https://api.kaiv.ai/api/bridge/mcp/shop-db-a1b2c3d4
# → check  first call: get_orders answered in 84ms (and what the AI is given)

# Documents: PDF, Word, PNG, JPEG, text or Markdown files, or a folder of them
npx @kaiva/cli bridge push handbook --docs ./policies
# waits until each file is read. Then switch on its tools and publish, in the console

npx @kaiva/cli bridge install my-api --client claude-code   # or --client cursor
```

`install` adds the server to Claude Code (this folder's `.mcp.json`, or `--global`)
or Cursor (`~/.cursor/mcp.json`, or `--project`), keeping every other entry. The
client signs in with your Kaiva account the first time; `--key` writes a key for
this one server instead. `--dry-run` shows the change; `uninstall` removes it.
For any other MCP client, `kaiva bridge key <server-id> --label <client> --replace` makes a
Kaiva Bridge key to paste with the endpoint. Run the same commands again and nothing
is duplicated: `push` reuses the server with that name, `install` leaves an
existing entry as it is, and `key --replace` swaps the key with that label.

## Let your coding agent do it

```bash
npx @kaiva/cli bridge skill install    # adds the setup skill to Claude Code (~/.claude/skills)
```

Then ask: "connect my database to Claude Code with Kaiva Bridge". The skill runs
the commands below, asks you before connecting without certificate checks or
exposing operations that write, and confirms with a first tool call.

## Examples

Runnable scripts in [`examples/`](examples):

- [`database-to-claude-code.sh`](examples/database-to-claude-code.sh): a Postgres, MySQL or MariaDB database into Claude Code
- [`openapi-to-cursor.sh`](examples/openapi-to-cursor.sh): an OpenAPI spec into Cursor for this project
- [`call-from-your-app.mjs`](examples/call-from-your-app.mjs): call your MCP server from your own Node app, no dependencies

## Commands

Each is `kaiva <command>` (or `npx @kaiva/cli <command>`). The older forms without `bridge`
(`kaiva-bridge push`, `kaiva push` and so on) do the same.

| Command | What it does |
|---|---|
| `bridge push <name> --openapi <url>` | Create a server and read its tools from an OpenAPI spec; every tool starts off (`--read-only` switches on the ones that only read, and publishes) |
| `bridge push <name> --mcp <url>` | Wrap an existing remote MCP server, choosing which of its tools to offer |
| `bridge push <name> --postgres <conn>` | Read-only tools from a Postgres database |
| `bridge push <name> --mysql <conn>` | Read-only tools from a MySQL or MariaDB database |
| `bridge push <name> --graphql <endpoint>` | Read tools from a GraphQL API's queries (mutations are not offered) |
| `bridge push <name> --sqlserver <conn>` | Read-only tools from a SQL Server or Azure SQL database (`sqlserver://…` or `Server=…;Database=…;User ID=…;Password=…`) |
| `bridge push <name> --docs <files or folders>` | Documents your AI can search and read, page by page; the same file name again replaces that document. `--no-wait` returns once the files are sent |
| `bridge push <name> --db [--db-env NAME]` | The database in `DATABASE_URL` (or NAME), from the environment or `.env.local`/`.env`; the engine is told apart by the address, which never appears on the command line |
| `bridge push … --read-only` | Expose only operations that read; writes stay off until you choose them |
| `bridge push … --no-check` | Skip the setup check every `push` and `try` ends with: one real call, writes switched on, the tool list's size and tables that look private |
| `bridge push … --ca-file <pem>` / `--no-verify-tls` | A database with a self-signed certificate: check it against your provider's CA, or connect without checking |
| `login [--no-browser]` | Approve this machine in the console and save a key for it |
| `whoami` | The workspace, account and key in use |
| `logout` | Revoke this machine's key and remove it |
| `bridge skill install [--project]` | Add the setup skill for coding agents |
| `bridge install <server> --client claude-code\|cursor` | Add a live server to the client's config; `--key`, `--dry-run`, `--global` (Claude Code), `--project` (Cursor) |
| `bridge uninstall <server> --client claude-code\|cursor` | Remove it, and revoke a key `install` added |
| `bridge doctor <server> [--call <tool>]` | Check reachability, sign-in, publication, the MCP handshake and tool list; each step passes, fails with a code and a fix, or says it did not run. `--call` makes one call with a tool that reads. Ends with a receipt for support (no secrets) |
| `bridge servers` | List servers with state and source |
| `bridge publish <server-id>` | Publish a draft server |
| `bridge key <server-id> [--label L] [--replace]` | Mint a server-scoped Kaiva Bridge key (shown once); `--replace` revokes the earlier key with that label |
| `bridge introspect <server-id>` | Re-read the source. Exits 3 if a contract change was held |
| `bridge revisions <server-id>` | Contract history: when it changed and which tool |
| `bridge promote <server-id>` | Publish the held change |
| `bridge reject <server-id>` | Discard it and restore what is being served |
| `bridge auto-publish <server-id> [--off]` | Publish contract changes without review |
| `bridge invoke <server-id> <tool-id> [--args '{"k":"v"}']` | Test-call a tool through the real governed path (audited) |
| `bridge logs [--limit 50]` | Tail the audit log |
| `bridge metrics [--range 24h]` | Workspace KPIs (1h · 24h · 7d · 30d) |

`--json` on `push`, `try`, `key`, `install`, `whoami`, `doctor` and every `cloud` command prints one JSON
result on stdout (progress goes to stderr), for scripts and agents. `KAIVA_BRIDGE_URL` overrides the API base
(defaults to `https://api.kaiv.ai/api/bridge/v1`).

## Try before you sign up

Call a live example server from your browser, no account needed:
**https://app.kaiv.ai/try**

---

MIT © SLATEAI LIMITED · [kaiv.ai/bridge](https://kaiv.ai/bridge)
