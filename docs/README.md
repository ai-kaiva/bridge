# Kaiva Bridge docs

Kaiva Bridge converts an API, a database, documents, spreadsheets or a remote MCP server into a managed MCP
server that Claude, ChatGPT, Cursor, VS Code, Codex and any other AI client can use. Each server gets one
address, for example `https://api.kaiv.ai/api/bridge/mcp/my-api-a1b2c3d4`, over Streamable HTTP.

## Contents

- [Create an MCP server from an API](#create-an-mcp-server-from-an-api)
- [Create an MCP server from a database](#create-an-mcp-server-from-a-database)
- [Documents and spreadsheets as an MCP server](#documents-and-spreadsheets-as-an-mcp-server)
- [A remote MCP server behind Bridge](#a-remote-mcp-server-behind-bridge)
- [Connect an AI client to a Kaiva Bridge MCP server](#connect-an-ai-client-to-a-kaiva-bridge-mcp-server)
- [Call a Kaiva Bridge MCP server from your code](#call-a-kaiva-bridge-mcp-server-from-your-code)
- [Kaiva Bridge Management API](#kaiva-bridge-management-api)
- [The Kaiva connector: create MCP servers from Claude or ChatGPT](#the-kaiva-connector-create-mcp-servers-from-claude-or-chatgpt)
- [Errors and fixes](#errors-and-fixes)
- [Kaiva Bridge FAQ](#kaiva-bridge-faq)

The website docs are at [kaiv.ai/bridge/docs](https://kaiv.ai/bridge/docs).

## Create an MCP server from an API

Give Kaiva Bridge an OpenAPI 3 or Swagger spec and it hosts an MCP server with one tool per operation, keeping the
spec's descriptions and parameter rules. A GraphQL API works too: each query becomes a tool. Your API's credentials
stay with Bridge; your AI client only gets the tools.

### Try it with no account

For a public API spec, one command gives you a live MCP server, a key for that one server and a claim link:

```bash
npx @kaiva/cli bridge try --openapi https://petstore3.swagger.io/api/v3/openapi.json
```

`--openapi` also takes a link to the API's docs page (Redoc, Scalar or Swagger UI): Bridge follows it to the spec.
Add `--json` for one JSON object with `mcpUrl`, `apiKey`, `claimUrl`, `expiresAt` and `tools`.

A server made this way offers only the spec's GET operations, accepts no credentials, and lasts 72 hours or 500
calls. Open the claim link to keep it in your workspace at the same address, under your plan.

Without the CLI, the same thing over HTTP:

```bash
curl -s https://api.kaiv.ai/api/bridge/claimable \
  -H "Content-Type: application/json" \
  -d '{"specUrl": "https://petstore3.swagger.io/api/v3/openapi.json"}'
```

### Create one in your workspace

Sign in once, then push the spec. `--read-only` switches on only the operations that read (GET); the others stay
off until you choose them.

```bash
npx @kaiva/cli login
npx @kaiva/cli bridge push my-api --openapi https://api.example.com/openapi.json --read-only
# → LIVE  https://api.kaiv.ai/api/bridge/mcp/my-api-a1b2c3d4
```

A spec with no public URL: upload or paste it in the console, send it as text over the
[Management API](#kaiva-bridge-management-api) (`sourceContent` with `apiBase`), or try it with no account:

```bash
npx @kaiva/cli bridge try --spec-file ./openapi.yaml
```

A GraphQL API (its queries become tools; mutations are not offered):

```bash
npx @kaiva/cli bridge push countries --graphql https://countries.trevorblades.com/graphql --read-only
```

In the console, choose New MCP server → API and link the spec by URL, paste it, or upload the file.

Running `push` again with the same name updates that server from its source and keeps the tools you chose.

### Your API's credentials

Add a bearer token, a username and password, or an API key sent as a header or a query parameter. It is stored
encrypted and sent only to your API, never to an AI client. In the console: the server's Settings tab. Over the
[Management API](#kaiva-bridge-management-api), the `auth` field:

```json
{ "type": "bearer", "token": "..." }
{ "type": "basic", "username": "...", "password": "..." }
{ "type": "header", "name": "X-API-Key", "value": "..." }
{ "type": "query", "name": "api_key", "value": "..." }
```

### Which tools are on

New tools start switched off. `--read-only` switches on the ones that read. Switch others on in the console
(Servers → the server → Tools), or with the Management API:

```bash
curl -X PATCH https://api.kaiv.ai/api/bridge/v1/servers/<server-id>/tools/<tool-id> \
  -H "Authorization: Bearer $KAIVA_TOKEN" -H "Content-Type: application/json" \
  -d '{"exposed": true}'
```

### When the API changes

Re-read the spec from the server's page, or:

```bash
npx @kaiva/cli bridge introspect <server-id>
```

New operations arrive switched off. A tool whose meaning changed is held until you publish or reject the change,
so AI clients keep the version they had. `introspect` exits with code 3 when a change is held.

```bash
npx @kaiva/cli bridge promote <server-id>   # publish the held change
npx @kaiva/cli bridge reject <server-id>    # discard it and keep what is served
```

## Create an MCP server from a database

Connect PostgreSQL, MySQL, MariaDB or SQL Server (including Azure SQL) and each table gets tools your AI client can
query. Every database tool reads; nothing an AI client calls can change data.

### Connect it

In a project whose `DATABASE_URL` is in the environment, `.env.local` or `.env`, `--db` reads it and works out the
engine from the address. The address never appears on the command line:

```bash
npx @kaiva/cli login
npx @kaiva/cli bridge push shop-db --db --read-only
# → LIVE  https://api.kaiv.ai/api/bridge/mcp/shop-db-a1b2c3d4
# → check  first call: get_orders answered in 84ms
```

Another variable: `--db-env OTHER_URL`. Or pipe the connection string in, so it stays out of your shell history:

```bash
printf %s "$DATABASE_URL" | npx @kaiva/cli bridge push shop-db --postgres --secret-stdin --read-only
printf %s "$MYSQL_URL" | npx @kaiva/cli bridge push shop-db --mysql --secret-stdin --read-only      # MySQL or MariaDB
printf %s "$MSSQL_URL" | npx @kaiva/cli bridge push shop-db --sqlserver --secret-stdin --read-only  # sqlserver://… or Server=…;Database=…
```

In the console, choose New MCP server → Database and paste a connection string or enter the host and login. The console
gives you a ready-to-copy read-only database login to create first. The database must be reachable from the internet.

### MySQL and MariaDB

```bash
printf %s "$MYSQL_URL" | npx @kaiva/cli bridge push shop-db --mysql --secret-stdin --read-only
```

The connection string looks like `mysql://user:password@host:3306/database`, or `mariadb://…` on the same port. MariaDB
uses the same connection, which handles its differences itself.

A login that can only read, to create first:

```sql
CREATE USER 'bridge_ro'@'%' IDENTIFIED BY 'choose-a-password';
GRANT SELECT ON `your_database`.* TO 'bridge_ro'@'%';
```

### SQL Server and Azure SQL

```bash
printf %s "$MSSQL_URL" | npx @kaiva/cli bridge push shop-db --sqlserver --secret-stdin --read-only
```

Bridge takes `sqlserver://user:password@host:1433/database`, or SQL Server's own form as SQL Server Management Studio and
the Azure portal give it: `Server=tcp:host,1433;Initial Catalog=database;User ID=user;Password=…`.

A login that can only read, to create first:

```sql
-- SQL Server: a login, then a user for it in the database
CREATE LOGIN bridge_ro WITH PASSWORD = 'choose-a-password';
USE [your_database];
CREATE USER bridge_ro FOR LOGIN bridge_ro;
ALTER ROLE db_datareader ADD MEMBER bridge_ro;

-- Azure SQL: in the database itself, instead of the lines above
-- CREATE USER bridge_ro WITH PASSWORD = 'choose-a-password';
-- ALTER ROLE db_datareader ADD MEMBER bridge_ro;
```

### What your AI client gets

| Tool | What it does |
|---|---|
| `get_<table>` | Reads matching rows, with filters and only the columns asked for |
| `summarize_<table>` | Counts and aggregates matching rows in the database, without downloading them |

### Certificates

A database with a self-signed certificate can be checked against your provider's CA, or connected without checking
(the connection is still encrypted):

```bash
npx @kaiva/cli bridge push shop-db --db --read-only --ca-file ./provider-ca.pem
npx @kaiva/cli bridge push shop-db --db --read-only --no-verify-tls
```

### A Postgres database on your machine, no account

For a Postgres database used only by AI clients on your own machine (Claude Code, Cursor, Claude Desktop), Kaiva
Postgres MCP is a free, open-source MCP server that runs locally and only reads. It replaces the archived
`@modelcontextprotocol/server-postgres`: change the package name and nothing else changes.

```bash
claude mcp add postgres -- npx -y @kaiva/postgres-mcp postgresql://localhost/mydb
```

### A new database for your app

To create a new Postgres database with its own MCP server, use Kaiva Cloud:

```bash
npx @kaiva/cli cloud create my-app
```

It writes the connection string to `DATABASE_URL` in `.env`. An `.env` that already has `DATABASE_URL` is left as it
is, and the string is printed once instead.

## Documents and spreadsheets as an MCP server

### Documents

Drop in PDFs, Word files, images or notes and Bridge hosts them as an MCP server. Your AI client can search them and
read any page, and every answer says which document and page it came from.

```bash
npx @kaiva/cli login
npx @kaiva/cli bridge push handbook --docs ./policies
# waits until each file is read. Then switch on its tools and publish, in the console
```

`--docs` takes files or folders. Bridge accepts PDF, Word (.docx), PNG, JPEG, plain text and Markdown, up to 25 MB
and 500 pages a file. Scans and screenshots are read as well as typed documents, and tables stay as tables. Its
tools appear when the first file is ready; `--no-wait` returns once the files are sent. In the console: New
server → Documents.

| Tool | What it does |
|---|---|
| `search_documents` | Finds the passages that answer a question, each with its document and page; can be limited to one document |
| `read_document` | Reads one page of a document in full, in reading order |
| `list_documents` | Lists the documents and how many pages each has |
| saved searches | A search you save in the console becomes a tool of its own |

These tools only read, and start switched off: switch on the ones you want, then publish.

**Updating a document:** upload a file with the same name. Search keeps using the current version until the new one
is fully read, then switches in one step.

**Storage:** Bridge keeps only the text and tables it reads, in your workspace, and deletes each original file once
it is read. Free includes 200 pages of documents and Pro 20,000.

Over the [Management API](#kaiva-bridge-management-api):

```bash
# create a documents server
curl -X POST https://api.kaiv.ai/api/bridge/v1/documents/servers \
  -H "Authorization: Bearer $KAIVA_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "handbook"}'

# upload one file (the same file name replaces that document)
curl -X POST https://api.kaiv.ai/api/bridge/v1/documents/servers/<server-id>/documents \
  -H "Authorization: Bearer $KAIVA_TOKEN" \
  -F "file=@./policies/leave.pdf"
```

### Spreadsheets

Upload a CSV exported from your spreadsheet and Bridge hosts it as an MCP server your AI client can search, count
and summarise. In the console: New MCP server → Spreadsheet, check the columns Bridge found, then import.

| Tool | What it does |
|---|---|
| `search_<table>` | Returns the rows that match its filters |
| `count_<table>` | Says how many rows match, without returning them |
| `summarize_<table>` | Totals, averages, highest and lowest, and counts per group, worked out in the database |
| saved views | A filtered view you save in the console becomes a tool of its own |

These tools only read, and start switched off: switch on the ones you want, then publish.

Upload a new file to replace the data. The import is all or nothing, so your AI client sees the old rows or the new
ones, never a mix.

## A remote MCP server behind Bridge

Put an MCP server you already run, or a third-party one, behind a Bridge address, with the same keys, sign-in and
call log as your other servers. You choose which of its tools to offer.

```bash
npx @kaiva/cli login
npx @kaiva/cli bridge push vendor-tools --mcp https://mcp.example.com/mcp
```

If it needs a token, pipe it in so it stays out of your shell history:

```bash
printf %s "$TOKEN" | npx @kaiva/cli bridge push vendor-tools --mcp https://mcp.example.com/mcp --secret-stdin
```

Bridge works with servers that use Streamable HTTP or the older SSE connection, and finds `/mcp` and `/sse` on the
same host. In the console: New MCP server → MCP server, with its URL and its token if it needs one.

Your AI client gets the same tools the server offers, called through Bridge.

## Connect an AI client to a Kaiva Bridge MCP server

Every Bridge server has one address, shown on its Connect tab in the console:

```
https://api.kaiv.ai/api/bridge/mcp/<your-server>
```

It is a standard MCP server over Streamable HTTP, so Claude, ChatGPT, Cursor, VS Code, Codex, Windsurf, Cline, Zed
and any other AI client that speaks Streamable HTTP can use it. A client either signs in with your Kaiva account
(no key to copy), or sends a Kaiva Bridge key (`kv_live_...`) as `Authorization: Bearer <key>`.

A Kaiva Bridge key calls one server. Create it on the server's Connect tab, or with the CLI. Use one label per client;
`--replace` revokes the earlier key with that label:

```bash
npx @kaiva/cli bridge key <server-id> --label codex --replace
```

The key is shown once. Keep it out of git.

### Claude (claude.ai and Claude Desktop)

Open Settings → Connectors, click Add, then Add custom connector. Paste the server's address as the connector URL
and click Add, then Connect, and sign in with your Kaiva account. Leave the advanced settings (client ID and secret)
empty. A connector added on claude.ai is in Claude Desktop too.

### Claude Code

```bash
claude mcp add --transport http your-server https://api.kaiv.ai/api/bridge/mcp/your-server
# with a key instead of signing in:
claude mcp add --transport http your-server https://api.kaiv.ai/api/bridge/mcp/your-server \
  --header "Authorization: Bearer kv_live_..."
```

Or let the CLI write the project's `.mcp.json` (`--global` for every project):

```bash
npx @kaiva/cli bridge install your-server --client claude-code
```

Run `/mcp` in Claude Code, choose the server and sign in.

### ChatGPT

On the web, open chatgpt.com/plugins, click +, then Add custom MCP server. Give it a name, paste the server's
address as the Server URL, choose OAuth, tick I understand and want to continue, and click Create as a plugin.
Install it and sign in with your Kaiva account. In a chat, type @ and choose the plugin.

OpenAI lists custom MCP servers for ChatGPT Pro, Business, Enterprise and Edu. After you switch tools on or off in
Bridge, refresh the plugin from its details page in ChatGPT.

### Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "your-server": {
      "url": "https://api.kaiv.ai/api/bridge/mcp/your-server"
    }
  }
}
```

Then open Cursor's Settings → MCP and click Connect next to the server to sign in with your Kaiva account. With a
key instead:

```json
{
  "mcpServers": {
    "your-server": {
      "url": "https://api.kaiv.ai/api/bridge/mcp/your-server",
      "headers": { "Authorization": "Bearer kv_live_..." }
    }
  }
}
```

Or: `npx @kaiva/cli bridge install your-server --client cursor` (`--project` for this folder's file).

### VS Code (GitHub Copilot agent mode)

`.vscode/mcp.json`. VS Code nests servers under `servers`, not `mcpServers`:

```json
{
  "servers": {
    "your-server": {
      "type": "http",
      "url": "https://api.kaiv.ai/api/bridge/mcp/your-server"
    }
  }
}
```

Or open the Command Palette, run MCP: Add Server, choose HTTP and paste the address. VS Code opens a browser to sign
in with your Kaiva account; no key is stored in the file. With a key instead, add
`"headers": { "Authorization": "Bearer kv_live_..." }` next to `url`.

MCP in VS Code needs the GitHub Copilot extension, signed in, and agent mode in Copilot Chat. MCP: List Servers
shows whether it connected.

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.your-server]
url = "https://api.kaiv.ai/api/bridge/mcp/your-server"
http_headers = { "Authorization" = "Bearer kv_live_..." }
```

### Any other client

Give it the address and, if it does not offer sign-in, the header `Authorization: Bearer kv_live_...`. For your own
code, see [Call an MCP server from your code](#call-a-kaiva-bridge-mcp-server-from-your-code).

### Check the connection

```bash
npx @kaiva/cli bridge doctor your-server
npx @kaiva/cli bridge doctor your-server --call get_orders --args '{"limit": 1}'
```

`doctor` checks the address, sign-in, that the server is live with tools switched on, the MCP handshake and the
tool list. Each step passes, fails with a code and a fix, or says it did not run. A client usually needs restarting
before it lists a new server's tools. Error codes: [Errors and fixes](#errors-and-fixes).

## Call a Kaiva Bridge MCP server from your code

A Bridge server is a standard MCP server over Streamable HTTP. Your code sends JSON-RPC requests to its address
with a Kaiva Bridge key (`kv_live_...`, made on the server's Connect tab or with
`npx @kaiva/cli bridge key <server-id> --label my-app --replace`).

```bash
export KAIVA_MCP_URL=https://api.kaiv.ai/api/bridge/mcp/your-server
export KAIVA_MCP_KEY=kv_live_...
```

### Plain HTTP (curl)

```bash
curl -s "$KAIVA_MCP_URL" \
  -H "Authorization: Bearer $KAIVA_MCP_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"my-app","version":"1.0.0"}}}'

curl -s "$KAIVA_MCP_URL" \
  -H "Authorization: Bearer $KAIVA_MCP_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

curl -s "$KAIVA_MCP_URL" \
  -H "Authorization: Bearer $KAIVA_MCP_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_orders","arguments":{"limit":5}}}'
```

The answer is JSON, or one server-sent event (`data: {...}`) carrying the same JSON-RPC message. A tool's result is in
`result.content[0].text`; `result.isError` is true when the tool refused or failed, with an error code and a message
that says the fix (see [Errors and fixes](#errors-and-fixes)).

### Node, no dependencies

[`examples/call-from-your-app.mjs`](../examples/call-from-your-app.mjs) lists the tools and calls one, with Node's
built-in `fetch`:

```bash
node examples/call-from-your-app.mjs                          # lists tools, calls the first tool with no inputs
node examples/call-from-your-app.mjs get_orders '{"limit":5}' # calls a tool you name
```

### TypeScript or JavaScript, with the MCP SDK

`npm install @modelcontextprotocol/sdk`, then:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const transport = new StreamableHTTPClientTransport(new URL(process.env.KAIVA_MCP_URL!), {
  requestInit: { headers: { Authorization: `Bearer ${process.env.KAIVA_MCP_KEY}` } },
});
const client = new Client({ name: "my-app", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
const result = await client.callTool({ name: "get_orders", arguments: { limit: 5 } });
```

### Python, with the MCP SDK

`pip install mcp` (Python 3.10 or later), then:

```python
import asyncio, os
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

url = os.environ["KAIVA_MCP_URL"]
headers = {"Authorization": f"Bearer {os.environ['KAIVA_MCP_KEY']}"}

async def main():
    async with streamablehttp_client(url, headers=headers) as (read, write, _):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            result = await session.call_tool("get_orders", {"limit": 5})
            print(result.content[0].text)

asyncio.run(main())
```

### The OpenAI Responses API

Add the server to the `tools` array. The key goes in `authorization` without the `Bearer` prefix; the API adds it.

```json
{
  "model": "gpt-5",
  "tools": [{
    "type": "mcp",
    "server_label": "your-server",
    "server_url": "https://api.kaiv.ai/api/bridge/mcp/your-server",
    "authorization": "kv_live_...",
    "require_approval": "never"
  }],
  "input": "..."
}
```

### Gemini

Inside the `async with ClientSession(...)` block of the Python example above, pass the session to the Gemini SDK as
a tool:

```python
from google import genai
from google.genai import types

res = await genai.Client().aio.models.generate_content(
    model="gemini-2.5-flash", contents="...",
    config=types.GenerateContentConfig(tools=[session]))
```

### Claude Managed Agents

Name the server in the agent's `mcp_servers` and keep the key in a vault as a `static_bearer` credential for that
address. The full steps: [kaiv.ai/bridge/docs/claude-managed-agents](https://kaiv.ai/bridge/docs/claude-managed-agents).

## Kaiva Bridge Management API

The REST API behind the CLI and the console: create servers, switch tools on, publish, make keys and test-call a
tool from your own scripts or CI.

- Base URL: `https://api.kaiv.ai/api/bridge/v1`
- Full description (OpenAPI 3.1): [kaiv.ai/bridge/openapi.json](https://kaiv.ai/bridge/openapi.json)
- Errors return `{ "error": "<code>", "message": "<what to do>" }` with the HTTP status.
- Every request is scoped to the key's workspace.

### Authentication

Create a **Kaiva CLI key** (`kv_mgmt_...`) in the console under Keys & access (admin or owner role) and send it as a
bearer token:

```bash
export KAIVA_TOKEN=kv_mgmt_...
curl https://api.kaiv.ai/api/bridge/v1/servers -H "Authorization: Bearer $KAIVA_TOKEN"
```

Kaiva CLI keys work only here, and Kaiva Bridge keys (`kv_live_...`) only on MCP addresses: the two are never
interchangeable. A Kaiva CLI key can create Kaiva Bridge keys, but never another Kaiva CLI key. The CLI reads the same
key from `KAIVA_TOKEN` (or `KAIVA_BRIDGE_TOKEN`) in place of a saved login.

### From a spec to a live MCP server

```bash
API=https://api.kaiv.ai/api/bridge/v1
H="Authorization: Bearer $KAIVA_TOKEN"

# 1. Create the server (sourceType: openapi, graphql, postgres, mysql, sqlserver or mcp)
curl -s -X POST $API/servers -H "$H" -H "Content-Type: application/json" \
  -d '{"name": "my-api", "sourceType": "openapi", "sourceUrl": "https://api.example.com/openapi.json",
       "auth": {"type": "bearer", "token": "YOUR_API_TOKEN"}}'

# 2. Read the source and register its tools (they start switched off)
curl -s -X POST $API/servers/<server-id>/introspect -H "$H"

# 3. See the tools, with their ids and inputs
curl -s $API/servers/<server-id> -H "$H"

# 4. Switch a tool on
curl -s -X PATCH $API/servers/<server-id>/tools/<tool-id> -H "$H" -H "Content-Type: application/json" \
  -d '{"exposed": true}'

# 5. Publish: the MCP address goes live with the tools that are on
curl -s -X POST $API/servers/<server-id>/publish -H "$H"

# 6. A Kaiva Bridge key for an AI client or your app (shown once)
curl -s -X POST $API/keys -H "$H" -H "Content-Type: application/json" \
  -d '{"label": "my-app", "serverIds": ["<server-id>"]}'

# 7. Test-call a tool
curl -s -X POST $API/servers/<server-id>/tools/<tool-id>/invoke -H "$H" -H "Content-Type: application/json" \
  -d '{"arguments": {"limit": 5}}'
```

For a spec with no public URL, send it as text: `"sourceContent": "<the spec>"` with `"apiBase": "https://api.example.com"`
instead of `sourceUrl`. For a database, `sourceUrl` is the connection string.

### Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/servers` | List servers in the workspace |
| POST | `/servers` | Create a server: `{ name, sourceType, sourceUrl or sourceContent, apiBase?, auth? }` |
| GET | `/servers/{id}` | Server detail with its tools and input schemas |
| DELETE | `/servers/{id}` | Delete a server |
| POST | `/servers/{id}/introspect` | Read the source and register its tools |
| PATCH | `/servers/{id}/tools/{toolId}` | Switch one tool on or off: `{ exposed: true or false }` |
| POST | `/servers/{id}/publish` | Publish; the MCP address goes live |
| POST | `/servers/{id}/tools/{toolId}/invoke` | Test-call a tool: `{ arguments: {...} }` |
| GET | `/servers/{id}/revisions` | Contract history: when the tools changed |
| POST | `/servers/{id}/revisions/{revId}/promote` | Publish a held change |
| POST | `/servers/{id}/revisions/{revId}/reject` | Discard a held change and keep what is served |
| POST | `/documents/servers` | Create a documents server: `{ name }` |
| POST | `/documents/servers/{id}/documents` | Upload one file (multipart, field `file`); the same file name replaces that document |
| GET | `/documents/servers/{id}` | Its documents and how each is getting on (queued, page n of m, ready, failed) |
| GET | `/keys` | List Kaiva Bridge keys |
| POST | `/keys` | Create a Kaiva Bridge key: `{ label, serverIds: [id] }` (shown once) |
| DELETE | `/keys/{id}` | Revoke a key |
| GET | `/audit?limit=100` | Call log, newest first |
| GET | `/metrics?range=24h` | Workspace numbers for 1h, 24h, 7d or 30d |

The no-account endpoint sits outside this base and needs no key: `POST https://api.kaiv.ai/api/bridge/claimable`
(see [Try it with no account](#try-it-with-no-account)).

The CLI does all of this in one command: `npx @kaiva/cli bridge push my-api --openapi <url> --read-only`.

## The Kaiva connector: create MCP servers from Claude or ChatGPT

Kaiva has its own MCP server, the Kaiva connector. Add it to Claude, ChatGPT, Claude Code, Cursor or VS Code and ask it, in a chat,
to create an MCP server from your API, publish it with its read-only tools and answer from them.

- Address: `https://api.kaiv.ai/api/bridge/manage/mcp` (Streamable HTTP)
- Sign-in: OAuth 2.1 with your Kaiva account (free, no card). No key to copy.
- Listed in Claude's connector directory ([claude.ai/directory/kaiva-bridge](https://claude.ai/directory/kaiva-bridge))
  and in the official MCP Registry as `ai.kaiv/bridge`.

### Add it

**Claude:** Settings → Connectors. Find Kaiva in the directory, or choose Add custom connector and paste the address.

**ChatGPT:** chatgpt.com/plugins → + → Add custom MCP server, paste the address, choose OAuth.

**Claude Code:**

```bash
claude mcp add --transport http --scope user kaiva-bridge https://api.kaiv.ai/api/bridge/manage/mcp
```

**Cursor** (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "kaiva-bridge": { "url": "https://api.kaiv.ai/api/bridge/manage/mcp" } } }
```

**VS Code:** MCP: Add Server → HTTP, with the address above.

### Its tools

| Tool | What it does |
|---|---|
| `list_my_servers` | Lists the MCP servers in your workspace |
| `get_server` | Shows one server: its state, its tools, which are switched on and which only read, and its MCP address |
| `create_server` | Creates a draft server from a public URL to an OpenAPI 3 spec, one tool per operation, all switched off |
| `create_database` | Creates a Postgres database (Kaiva Cloud) with a draft MCP server over its tables |
| `reintrospect_server` | Re-reads a server's spec after the API changes; new operations arrive switched off |
| `publish_server` | Makes a server live with the read-only tools you name; needs the editor, admin or owner role |
| `run_read_tool` | Calls a read-only tool on a live server, signed in as you |

Switching on tools that change data, creating keys, changing members and deleting servers stay in the console at
[app.kaiv.ai](https://app.kaiv.ai).

### Try asking

```
Create an MCP server from https://petstore3.swagger.io/api/v3/openapi.json.
Publish it with the tools that find pets, then show me the available pets.
List my Kaiva servers.
The billing API added new endpoints. Refresh that server.
```

## Errors and fixes

Every refusal from a Kaiva Bridge MCP server carries a code and a message that says what to do. A refused connection
(the key, the address) comes back as an HTTP error with `{ "error", "message" }`. A refused or failed tool call comes
back as a tool result with `isError: true` and the same fields as JSON text. `npx @kaiva/cli bridge doctor <server>` checks each step and
names the fix.

### Connecting

| Code | What happened | Fix |
|---|---|---|
| `invalid_key` (401) | No key was sent, or the key is mistyped, revoked or expired | Send a current key from the server's Connect tab as `Authorization: Bearer <key>`, or sign in when your AI client offers it |
| `wrong_key_type` | A Kaiva CLI key (`kv_mgmt_`) was sent to an MCP address | Use a Kaiva Bridge key (`kv_live_`) from the server's Connect tab, or sign in |
| `key_not_scoped_to_server` | The key belongs to another server | Create a key from this server |
| `not_signed_in_for_this_server` | You signed in for a different server | Connect to this one and sign in again |
| `server_not_found` (404) | No server at this address in your workspace | Check the address on the Connect tab; the server may be deleted or in another Kaiva account |
| `server_not_published` (404) | The server is still a draft | Publish it in the console or with `npx @kaiva/cli bridge publish <server-id>` |
| `rate_limited` (429) | Too many requests from one address | Wait a minute and try again |

### Calling a tool

| Code | What happened | Fix |
|---|---|---|
| `tool_not_permitted` | The server does not serve a tool by that name, or it is switched off | Call `tools/list` for the tools served; switch the tool on in the console (Servers → the server → Tools) |
| `invalid_arguments` | Arguments do not match the tool's inputs (`invalid_fields` names them) | Fix those fields and call again |
| `upstream_rejected` | Your API refused the request (`invalid_fields` lists the inputs its answer mentions, when it does) | Check those inputs; with none listed, run the tool on the Test tab to see the reason your API gives |
| `upstream_payment_required` | Your API asked for payment | Check your account's credit or plan with the API provider |
| `upstream_auth_failed` | Your API refused the key, or needs one | Enter the key again on the server's Settings tab |
| `upstream_forbidden` | Your API did not allow this action | Check what the key may do with the API provider |
| `upstream_rate_limited` | Your API is limiting requests (`retry_after_seconds` says how long) | Retry after that many seconds |
| `response_too_large` | The answer is over the plan's limit for one response | Ask for less: filters, fewer columns, a smaller page |
| `monthly_limit_reached` | The workspace used its tool calls for this month | Upgrade the plan, or wait until the 1st |
| `spending_limit_reached` | The workspace reached the spending limit it set | Raise it under Usage & billing |
| `payment_failing` | The workspace's last payment failed | Update the payment method under Usage & billing |
| `db_login` | The database refused Bridge's login: its password or access changed | Update the connection in Kaiva Bridge; retrying will not help |
| `account_not_connected` | The tool acts for a user who has not connected their account (`connect_url` included) | Give them the link, then retry |
| `connector_read_only` | A tool that changes data was called through the Kaiva connector | Call it at the server's own address after switching it on in the console |

### The CLI

| Exit code | Meaning |
|---|---|
| 0 | Done (after `push`: the server is live) |
| 3 | `introspect` or `push` found a tool whose meaning changed and held it for review. Release it with `npx @kaiva/cli bridge promote <server-id>`, or keep what is served with `reject` |

**A client does not list new tools:** restart it (Claude Code: `/mcp`; Claude Desktop: quit fully and reopen;
ChatGPT: refresh the plugin from its details page).

**A database certificate error:** run the same `push` again with `--ca-file <provider-ca.pem>`, or `--no-verify-tls`
to connect without checking (still encrypted).

**In a cloud agent sandbox** (Codex cloud, Claude Code on the web): allow the domains `api.kaiv.ai` and
`registry.npmjs.org`.

## Kaiva Bridge FAQ

**What does Kaiva Bridge do?**
It converts an API (OpenAPI, Swagger or GraphQL), a database (PostgreSQL, MySQL, MariaDB or SQL Server), documents,
spreadsheets or a remote MCP server into a managed MCP server with one address that any AI client can use.

**Is it free?**
There is a Free plan; signing up needs no card. A public API spec can be tried with no account at all:
`npx @kaiva/cli bridge try --openapi <spec-url>`. Plans and limits: [kaiv.ai/pricing](https://kaiv.ai/pricing).

**Which AI clients work with it?**
Claude, ChatGPT, Cursor, VS Code, Claude Code, Codex, Gemini, Windsurf, Cline, Zed and any other AI client that
speaks MCP over Streamable HTTP. See [Connect an AI client](#connect-an-ai-client-to-a-kaiva-bridge-mcp-server).

**Which transport does it use?**
Streamable HTTP. Bridge can also sit in front of a remote MCP server that uses the older SSE connection.

**Do I need to write code?**
No. Use the console at [app.kaiv.ai](https://app.kaiv.ai), one CLI command (`npx @kaiva/cli bridge push`), or ask a
coding agent with the setup skill (`npx skills add ai-kaiva/bridge`).

**Where are my API's credentials kept?**
With Bridge, stored encrypted and sent only to your API. AI clients get the tools, never the credentials.

**Which tools are switched on?**
New tools start switched off; you choose which to offer. `--read-only` switches on only the tools that read.
Documents, spreadsheet and database tools only read.

**How does an AI client sign in?**
Either with your Kaiva account over OAuth (Claude, ChatGPT, Cursor, VS Code and Claude Code offer this), or with a
Kaiva Bridge key (`kv_live_...`) for one server, sent as `Authorization: Bearer <key>`.

**What happens when my API changes?**
Re-read the spec (`npx @kaiva/cli bridge introspect <server-id>`). New operations arrive switched off, and a tool
whose meaning changed is held until you publish or reject the change.

**Can I script everything?**
Yes, with the [Management API](#kaiva-bridge-management-api) and a Kaiva CLI key, or the CLI with `--json`.

**Can I keep a Postgres database on my machine only?**
Yes: Kaiva Postgres MCP (`npx -y @kaiva/postgres-mcp <connection-url>`) is free, open source, runs locally and
only reads.

**Is the CLI open source?**
Yes, under the MIT license: [github.com/ai-kaiva/bridge](https://github.com/ai-kaiva/bridge). It has no
dependencies and needs Node 18 or later.
