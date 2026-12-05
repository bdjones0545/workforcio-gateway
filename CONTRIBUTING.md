# Contributing

Bug reports, fixes and new adapters are welcome.

## How changes land

Workforcio develops the gateway in its main application repository and copies each release here. An accepted pull request is applied there and comes back here with the next gateway release, so it may arrive as part of a release commit rather than as a merge of your branch.

## Before you open a pull request

- Run `npm test`. CI runs it on Node.js 20, 22 and 24.
- Don't add npm dependencies. The gateway runs on customers' machines, and every dependency is more code they have to trust.
- Run programs with an executable and an argument array, never through a shell (see `src/process-runner.mjs`).
- Never log the machine token or a command's lease token.

## Adding an adapter

An adapter connects the gateway to an agent runtime. It has two methods: `agents()` lists the agents on the machine, and `execute(command, { onProgress, onResponseDelta, signal })` runs one message for one agent and returns its reply. `src/generic-cli-adapter.mjs` is the smallest example and `src/openclaw-adapter.mjs` a fuller one. Register the new type in `src/adapter.mjs` and add tests beside the others in `test/`.

## License

By submitting a contribution you agree that it is licensed under the Apache License 2.0, as section 5 of the license describes.
