# Changelog

New work collects under Unreleased and moves into a version when it ships. The same notes are in the app (About, What's new).

## Unreleased

## 0.1.5 (December 2026): every environment on one grid

- **Environments** (Dashboard, instead of Deployments): your APIs down the side, your environments across the top, and in each box whether the app is running and which version API Manager has. Filter to what's stopped, what runs without being in API Manager, or what's in API Manager with no app there. Click an API for its app, Mule version and API Manager instance in every environment.
- **Who has access**: the same grid by client app, showing who has a contract on each API in each environment, and where one is missing. An API's panel lists who uses it. It needs the View Contracts permission, and it only reads: contracts are still made in Exchange.
- Both views export to CSV. Contracts are read in the background while the Dashboard is open, so they're usually there when you look.
- APIs are grouped into Experience, Process and System from their Exchange tags or their names; change an API's layer in its panel if it landed in the wrong one.
- **Tab** after a dash, or after any text, adds a space there instead of moving the whole line. **Enter** after a plain list value, like one in an enum, lines up for the next dash.
- Fixed: signing in from the Dashboard opened the Design Center project list on top of it.

## 0.1.4 (December 2026): the Upgrade check

- **Upgrade check** (Dashboard): moving Mule apps to a new runtime, like 4.4 to 4.9? Scan a folder for every pom.xml at any depth (it asks first and stops the moment you cancel), add pom files, or search a connector by name. Each connector and module shows whether your version runs on the target runtime and its Java (Mule 4.9 runs on Java 17 only), and the lowest and newest versions that do, by connector or by app, with Copy as table.
- Parents and BOMs fill in inherited versions, from among your poms or, when they aren't there, from your organization's Exchange, as a build gets them. Duplicates are settled the way Maven settles them, and said.
- Your organization's own plugins are checked too, snapshots included; when no version of one runs on the target, it says to rebuild and publish it. MUnit isn't in Exchange, so its row shows MuleSoft's note instead.
- A new AI tool, upgrade_check, runs the same check on a folder or a single connector.

## 0.1.3 (November 2026): several projects at once

- **Open a folder in Design Studio** (the side panel's button) now asks which folder instead of always opening the workspace's own, and each project opens in its own tab, so several projects can be open side by side.
- **Open Design Studio** opens another tab when your Design Studio tabs already have projects, so you can pick a second project from the start screen.
- Fixed: Recent projects could list the same folder twice.

## 0.1.2 (November 2026): publish without Design Center, and a safer Publish

- **Publish without Design Center**: a project that isn't in Design Center (a folder, a Git checkout, or any project in the United Kingdom, India and Australia clouds) now publishes straight to Exchange. Exchange checks the spec and builds its RAML and OAS versions as usual, and exchange.json records what was published. Linked projects still publish through Design Center.
- Fixed: Publish could go ahead with an error the last check hadn't seen yet (an edit just before publishing, or a big spec still being checked), and Design Center's publish lets a spec with a wrong example into Exchange. Publish now checks the spec in full first and stops on any error; so does the AI tools' publish.
- Publish has a Sign in button when you aren't signed in, and carries on once you are.
- Sign in with Anypoint now always goes straight to Anypoint, with no sign-in service in between. The old one is retired; if Design Studio asks you to sign in again, it's only once.
- Anypoint doesn't offer Design Center in the United Kingdom, India and Australia clouds: the sign-in form says so when you pick one, and Design Center actions there explain it instead of failing with Anypoint's error.

## 0.1.1 (November 2026): fixes from the first week

- **Indentation you can see**: a faint guide at each indent level shows what sits under what. Enter now indents where you are: one level deeper after a new key (`name:`), the same level after a value, and in line with the item inside a `- ` list.
- **Nested types in the Inspector**: a type's properties show as deep as they go, through objects and lists of lists, each with its own required box.
- **A new type from JSON, anywhere**: name it and paste the JSON in any file with types, libraries included. Inside a type, replacing it is now a choice, never the default.
- **More of the Dashboard for AI agents**: three new read-only tools: what runs in each environment (`deployments`), a published API's endpoints (`api_endpoints`), and what changed between two versions, with the changes that break clients (`version_changes`).
- Fixed: an example file made from the editor couldn't be opened from its `!include` until the tab was reopened; F2 and Shift F12 also missed files created since the tab was opened.
- Fixed: Review changes didn't scroll when several files were open.

## 0.1.0 (November 2026): the first beta

- **Design Center specs, fast**: open RAML, OAS and AsyncAPI projects of any size in seconds. Every edit is checked by AMF, the engine Design Center uses, so errors show as you type. Suggestions for types, traits and `!include` paths are instant, and Design Center's shelf sits under the editor. RAML and OAS are coloured as in Design Center, by resource, method, trait and schema. Work on several projects at once, each in its own window (in VS Code, its own tab).
- **Forms and code in step**: build a new API from the forms, as with Design Center's Guide me through it, or edit any spec with them: resources, methods, types, parameters, security schemes and responses for RAML 1.0 and OAS 3.0 and 3.1, and servers, channels, messages and schemas for AsyncAPI. Switch between forms and code any time, and a form changes only the lines it must. Or start from a secured starter that passes MuleSoft's best-practice and OWASP security rulesets. Check a sample body against any type, and copy an OAS schema as a RAML type. Create a missing example file from its type, or a type from pasted JSON. Rename a type everywhere, find its uses, extract to a library, or delete with cascade.
- **Design Center and Exchange**: sign in with Anypoint, pull your projects, put a project made on your computer into Design Center, see every line a push will send, push with the branch lock, work on branches and merge with conflict help. Publish to Exchange with a suggested version, manage Exchange dependencies, and see what changed since the last version. Connections start read only.
- **Governance, docs and a local mock**: check your API against the rulesets it depends on, read it as documentation, try any method on a local mock that answers like Design Center's, and see every type's uses on the API map.
- **Your organization at a glance**: the Dashboard shows every API in Exchange with its versions, endpoints and what changed between them, whether API Governance covers it and what conforms, what is managed and deployed in each environment, and who published what. Health checks the addresses you choose, with the method, headers and status codes your APIs need. Open an API in Design Center or pull it here in one click, and export every endpoint to Excel. It only reads, and shows only what your Anypoint permissions allow.
- **AI tools**: Copilot's agent mode can use Design Studio's tools directly, with nothing to set up: open projects, edit specs, run AMF's checks and governance, try the mock and work with Design Center, while you watch every change. Claude Code, Cursor and other agents can connect too, over MCP.
- **API Design Academy**: 46 lessons, from how computers talk (HTTP, JSON, integration, MuleSoft) to all of RAML (types, resource types, traits, security schemes, fragments, libraries), Design Center, Exchange, APIkit and API Manager, with exam-style practice for the MuleSoft Developer I and II certifications. Every lesson has something to try or answer, and AMF checks what you write.
- **Made to fit**: pick the editor and interface fonts, text sizes and line spacing, where new projects go, and Design Center or Design Studio colours. It can follow your VS Code theme.
