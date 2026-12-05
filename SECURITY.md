# Security

## Reporting a problem

Please don't open a public issue for a security problem. Report it privately with the **Report a vulnerability** button on this repository's Security tab, or email support@help.workforcio.com with "Security" in the subject.

Include:

- the gateway version (in `package.json`, or run `node src/cli.mjs self-test` from the install folder);
- the operating system and adapter (Hermes, OpenClaw or custom CLI);
- steps to reproduce, and what an attacker could do with the problem.

## Scope

- The gateway in `src/`, including the update check in `src/updater.mjs`.
- The installers in `install/`.
- The protocol in `docs/connector-protocol.md`.

Problems in the Workforcio web app can go to the same address.
