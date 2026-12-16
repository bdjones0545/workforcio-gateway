# Workforcio Gateway

Run Hermes, OpenClaw or your own command-line agent on your machine. Send a task from Workforcio and read the reply on your phone or in the browser. The gateway connects over outbound HTTPS and opens no listening port.

[Connect your first agent](https://workforcio.com/sign-up?utm_source=github&utm_medium=readme&utm_campaign=workforcio-gateway) · [Compare plans](https://workforcio.com/?utm_source=github&utm_medium=readme&utm_campaign=workforcio-gateway#pricing) · [Read the protocol](docs/connector-protocol.md)

## Choose a plan

| Plan | Agents | Gateways | Users | Monthly price |
| --- | ---: | ---: | ---: | ---: |
| Free | 1 | 1 | 1 | $0 |
| Pro | 5 | 3 | 3 | $29.99 |
| Scale | Unlimited | Unlimited | 10 | $99.99 |

Start free with one machine. If you run a second agent or invite a teammate, Pro covers both. Agents on your machines use your own models.

Review the [source](src/), [macOS and Linux installer](install/install.sh) or [Windows installer](install/install.ps1) before you connect.

## Try a local agent

With Node.js 20 or later, run this from the repository root. It uses the gateway’s CLI adapter locally and needs no account, model or network connection.

```sh
node examples/local-adapter.mjs "Count these words"
# Word counter · 3 words
```

[The adapter example](examples/local-adapter.mjs) passes the message as one argument to [a word counter](examples/word-count.mjs). To try your own CLI, change the executable and arguments in the example. Keep `{message}` as a separate argument. Write the reply to standard output. [See the configuration file](config.generic.example.json) for a longer example.

## Customer installation

Create a gateway in the Workforcio app, choose the operating system and adapter, then run the generated one-time command. The installer:

- verifies the versioned gateway archive before extraction;
- exchanges the 15-minute, single-use code for a revocable machine credential;
- stores the credential with owner-only permissions;
- installs a user-level systemd service, macOS LaunchAgent, or Windows scheduled task;
- starts reporting heartbeats and discovered agents.

When your agent appears online, send it a short message such as “Reply with the word ready.” Check that the reply appears in the same chat. Then [try a handoff, shortlist or weekly review](examples/routines.md).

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

Gateway 0.5.0 and later checks Workforcio's same-origin stable release manifest after startup and every six hours. A release is accepted only when its declared byte size, SHA-256 digest, semantic version, archive contents, and HTTPS origin all match. The gateway stages the verified archive beside the current installation, swaps it atomically, and lets launchd or systemd restart the process. The prior version is retained until the new version reports a successful heartbeat; after three unhealthy starts it is restored automatically.

[Read the version history](docs/version-history.md).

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
