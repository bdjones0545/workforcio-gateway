# Workforcio Gateway

The gateway connects a customer-owned machine to Workforcio using outbound HTTPS only. It never opens a listening port and does not require Tailscale.

This repository holds the gateway's source (`src/`), the installers that set it up (`install/install.sh` for Linux and macOS, `install/install.ps1` for Windows) and the protocol it uses to talk to Workforcio (`docs/connector-protocol.md`), so you can read what will run on your machine before you install it.

## Get started

You need a Workforcio account to connect a machine. [Sign up at workforcio.com](https://workforcio.com/sign-up?utm_source=github&utm_medium=readme&utm_campaign=workforcio-gateway); the Free plan connects one agent on one machine. Then follow the installation steps below.

## Customer installation

Create a gateway in the Workforcio app, choose the operating system and adapter, then run the generated one-time command. The installer:

- verifies the versioned gateway archive before extraction;
- exchanges the 15-minute, single-use code for a revocable machine credential;
- stores the credential with owner-only permissions;
- installs a user-level systemd service, macOS LaunchAgent, or Windows scheduled task;
- starts reporting heartbeats and discovered agents.

## Adapters

### Hermes

The Hermes adapter discovers named profiles with `hermes gateway list` and sends messages to a specific profile. Hermes must already be installed and available in `PATH`.

### OpenClaw

The OpenClaw adapter discovers configured agents with `openclaw agents list --json` and routes each Workforcio conversation to the selected agent through `openclaw agent`. OpenClaw and its gateway must already be installed, configured, and available in `PATH`.

### Custom CLI

The custom adapter invokes one explicitly configured executable with an argument array. `{agentId}` and `{message}` placeholders are replaced without using a shell. Example configuration is in `config.generic.example.json`.

The gateway intentionally does not provide a generic shell-command endpoint. Cloud commands are limited to the `message` command kind and the executable and argument shape are controlled locally by the machine owner.

## Generated images

When an agent creates an image, it can add `[[workforcio-image:/absolute/path/to/image.png]]` to its final response. The gateway accepts PNG, JPEG, WebP, and GIF files up to 4 MB, uploads only those explicitly marked files to Workforcio's private storage, and removes the marker from the visible reply. Hermes receives this instruction automatically.

## Files from users

Files attached in chat are downloaded only after this gateway leases the matching command. They are written to a unique temporary directory, their local paths are added to the agent prompt, and the directory is removed when the command finishes. A gateway cannot download attachments belonging to another machine or organization.

## Manual enrollment

```sh
node src/cli.mjs enroll --url https://workforce-command-production.vercel.app --code YOUR_CODE --token-file /secure/path/token
node src/cli.mjs run --config /secure/path/config.json
```

The credential is written atomically with mode `0600`. Never put it in the JSON configuration, logs, or command arguments.

## Automatic updates

Gateway 0.5.0 and later checks Workforcio's same-origin stable release manifest after startup and every six hours. A release is accepted only when its declared byte size, SHA-256 digest, semantic version, archive contents, and HTTPS origin all match. The gateway stages the verified archive beside the current installation, swaps it atomically, and lets launchd or systemd restart the process. The prior version is retained until the new version reports a successful heartbeat; after three unhealthy starts it is restored automatically. Gateway 0.6.0 streams agent output into the active Workforcio chat while preserving the completed response as the final record. Gateway 0.7.0 uses bounded long-polling so newly queued commands are claimed without the former two-second polling delay. Gateway 0.8.0 runs different agents concurrently while preserving one active command per agent and a configurable machine-wide concurrency cap. Gateway 0.9.0 records privacy-safe agent-start and first-token milestones for end-to-end latency measurement. Gateway 0.10.5 keeps claiming work when an update check, agent listing or heartbeat fails, keeps an agent running through a brief network loss instead of cancelling it on the first failed lease renewal, retries a lost completion report instead of letting the task run again, and timestamps every log line. Gateway 0.10.6 keeps Hermes provider notices such as "Primary auth failed — switching to fallback" out of replies, sends the end of a failed agent's output (with credential-shaped text removed) so the owner can see why it failed, and does not retry an agent whose model login is missing or expired. Gateway 0.10.7 gives a meeting relay (one agent answering another's @mention) four minutes instead of the 90-second Fast Chat limit. Gateway 0.11.0 connects agents that the owner gave Workforcio tools to Workforcio's MCP server: it stores a per-agent tool token in the agent's Hermes profile `.env` (mode 600), registers `mcp_servers.workforcio` with `Authorization: Bearer ${WORKFORCIO_AGENT_TOKEN}`, removes both when the tools are switched off, and in Fast Chat gives those agents only their Workforcio tools. Gateway 0.11.1 passes the MCP server name (`-t workforcio`) for that, which Hermes accepts without printing "Warning: Unknown toolsets" into the reply. Gateway 0.11.2 connects each agent to Workforcio's tools on its own: one profile that fails no longer stops the others, it waits five minutes before trying again instead of issuing a new token every heartbeat, and the log names the agents that failed and why. Gateway 0.11.3 never lets streamed reply text fail a run the agent has finished: it batches the text into at most one progress request every half second, a chunk that fails (for example on the progress rate limit) is logged and sent again with a later batch, and the completion still carries the full reply. A failed "Uploading finished image" status line no longer fails the run either. Gateway 0.11.4 gives a Full Task thirty turns and fifteen minutes instead of ten turns and five, and a run that used every turn without being able to summarize now fails as "ran out of steps" (not retried automatically) instead of replying with the model provider's error. Gateway 0.11.5 lets agents with Workforcio tools use web_search and read_page in Fast Chat, so a quick answer can check current facts and cite them. Gateway 0.11.6 attaches any file Workforcio accepts to a reply, not just images: an agent writes [[workforcio-file:/absolute/path]] (PDF, CSV, text, Markdown, JSON, ZIP, Word, Excel, PowerPoint, MP3, WAV or an image; at most four files of 4 MB each), and [[workforcio-image:…]] keeps working. Gateway 0.11.7 reports the agent runtime's version line (`hermes --version`, read again every six hours) with each heartbeat, so Workforcio can tell when machines run different Hermes builds. Gateway 0.11.8 has Fast Chat call ask_for_full_task when a request needs the terminal or files, so the owner gets a one-tap button to rerun it as a Full Task. Gateway 0.12.0 shows the owner each step an agent takes while it works (the commands it runs, the files and pages it reads): on an agent's first Workforcio message it adds a small workforcio-steps plugin to that Hermes profile, which reports tool calls only during Workforcio messages. Turn it off for an agent with hermes -p <agent> plugins disable workforcio-steps. Gateway 0.12.1 also reports the tokens each Workforcio message used, per model (and the estimated cost where the provider has one): the workforcio-steps plugin reads them from the profile's state.db when the session ends, and the gateway sends them with the reply. Gateway 0.12.2 reports why a Hermes run ended (for example that it used all its steps), so Workforcio can offer Keep going. Gateway 0.12.3 still checks in when it cannot list its agents right after a restart: it reports the agents it saved before the restart (agents.json beside the config), or none, until the listing catches up. Gateway 0.12.4 sends each finished tool call's arguments, the start and end of its result (up to about 2,400 characters) and its error, with credential-shaped text removed, so the owner can replay a run step by step; set "shareToolOutput": false in config.json to keep them on the machine and send only the one-line summaries. Gateway 0.12.5 reports each agent's default model and the providers its Hermes profile has a login or key for (key names only, never values), runs a message on the model Workforcio names (hermes chat --provider P -m M), and fails a run whose model provider failed (expired login, a model that does not exist or this login cannot use, rate limit or credits, outage) with AGENT_AUTH_REQUIRED, AGENT_MODEL_UNAVAILABLE, AGENT_PROVIDER_LIMITED or AGENT_PROVIDER_DOWN and the model that failed, without retrying it on the same model, so Workforcio can run it on the agent's backup model. Gateway 0.12.6 also reports each agent's profile settings so Workforcio can spot an agent set up unlike the rest of the fleet: the toolsets Hermes has on for its CLI (asked of Hermes with hermes -p <agent> tools list --platform cli in the background, and again only when its config.yaml changes), and its terminal backend, tool-loop guardrail warnings, reasoning effort and turn limit as Hermes applies them. Gateway 0.12.7 tells Fast Chat agents to answer what they can themselves (a question, a sum, writing, an instruction on how to reply) and to offer a Full Task only when a request needs their terminal, their files or many steps. Gateway 0.12.8 adds the note Workforcio sends with each message for its mode (Fast Chat, Fast Chat with tools, Full Task), so that wording changes without a gateway release; it keeps its own copy for older servers. Gateway 0.13.0 lets owners and admins read and change each agent's markdown files from Workforcio (Team → Edit → Files): every check-in lists the .md files directly in the agent's Hermes profile, its workspace/ and its memories/ folders (name, size, modification time and SHA-256 only; never links or deeper folders), sends a file's text only when Workforcio asks for it, with credential-shaped text replaced by [hidden by Workforcio], and makes a change Workforcio sends only over the version the owner opened (or as find-and-replace edits the owner approved), keeping the earlier copy in the profile's .workforcio/file-history (the newest 20 per file). Set "shareAgentFiles": false in config.json to keep agents' files on the machine. Gateway 0.14.0 runs each Full Task for as long, and as many steps, as the owner set for that agent in Workforcio (Settings → Permissions → Models: 15 minutes to 2 hours, 30 to 150 steps), sent with each Full Task message; a value that is missing or outside 5–180 minutes and 10–200 steps keeps the default of fifteen minutes and thirty steps, and Fast Chat keeps its own short limits. Gateway 0.14.1 restarts an agent's running Hermes gateway after Workforcio gives it a new tool token or takes it away (tools switched off and on, a renamed profile), because that process reads the token only when it starts and would keep a revoked one: it sends Hermes's own graceful restart (SIGUSR1: running turns finish first) only when the pid file, command line and start time show it is that profile's Hermes gateway and supervisord, systemd or Hermes's --external-supervisor will start it again, and otherwise leaves it running and logs why (harness.gateways_restarted). Gateway 0.14.2 also recognises a Hermes gateway started through a wrapper launcher that runs Hermes in the same process (its command line names the launcher, not hermes): it counts only when the argv Hermes recorded in the pid file is `<launcher> gateway run …`, the live command line without profile flags ends with exactly that argv, and the start time matches. Gateway 0.15.0 shows the owner the jobs each agent already runs on its own schedule (Settings → Routines, and Team → Edit): every check-in reads each Hermes profile's cron/jobs.json (name, schedule, script or agent prompt, enabled or paused, last and next run, last status and failure count, and the first 600 characters of the prompt with credential-shaped text replaced by [hidden by Workforcio]) and sends the jobs only when they changed since Workforcio last stored them, otherwise only their SHA-256 fingerprint. For a job whose results the owner asked to see in the agent's chat, it sends the newest run's saved result from cron/output/<job>/ (its last "## Response" section, or a script's output; at most 6,000 characters, credentials hidden; a "[SILENT]" run is not posted). It never starts, changes or stops a job. Set "shareAgentSchedules": false in config.json to keep agents' jobs on the machine. Gateway 0.16.0 lets the owner move an agent's scheduled job into a Workforcio routine and back. Each job also reports its whole prompt's length, whether a monitor script runs before the agent, and its own model. When Workforcio asks to move a job, the gateway checks on the machine that it can be a routine (an agent prompt with no script or monitor before it, at most 2,000 characters, no credential-shaped text), pauses it with hermes cron pause, reads jobs.json again to make sure it is paused (Hermes exits 0 even for a job it cannot find), and only then sends the job's whole prompt and skills, so Workforcio makes the routine only once the job can no longer run on the machine. Moving back runs hermes cron resume and checks it the same way. A job already paused when asked again is taken as paused by that same move, so a repeated request is safe. It never deletes, edits or runs a job.

Version 0.4.0 and older predate the updater and require one final installer run to enter the automatic update channel.

## Releases

Workforcio develops the gateway in its main application repository and copies each release here. Release archives are served at `/gateway/releases/<version>/` on the Workforcio server, and the installers pin each archive's SHA-256 (`ARCHIVE_SHA256` in `install/install.sh`, `$ArchiveSha256` in `install/install.ps1`) and refuse any other file. To compare a release with this repository, download the archive the installer names, unpack it and diff its `src/` folder against this one.

## Development

The gateway needs Node.js 20 or later and has no npm dependencies.

```sh
npm test
```

The installer tests pack this checkout into a release archive and run the real `install/install.sh` against a local stand-in for Workforcio, with system tools such as `systemctl` and `supervisorctl` stubbed out. They need a POSIX shell and `tar`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The license covers this code, not the Workforcio name or logo.
