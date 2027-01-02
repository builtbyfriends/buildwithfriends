# Braid Hub

A page to watch what Braid runs, and an API for the agents that ask about it. One program serves both. It reads Braid's own folders and never writes to them, except that it fetches the trunk of a repo that has `fetch` (seconds) in `hub.json`.

- **Runs:** what runs now with its live log, the locks, every earlier run with its jobs and steps, and a button to start a workflow.
- **Changes:** what needs a person, what is on its way to `main`, and what is open, each with its checks and its diff.
- **Source:** the code, as `packages/source` shows it in the app: browse, search, go back in time, and see who wrote a line and why. An address keeps the file, the version and the lines.
- **Agents:** the keys that agents use. A new key is shown once, because the hub only keeps its hash.

## Layout

| Folder | What it is                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `src`  | The server: settings, keys, readers of runs and changes, the API                                                               |
| `wire` | The types and words that the server and the pages share                                                                        |
| `app`  | The pages, which run in the browser as WebAssembly. Source keeps its state in `packages/source`, and `source_*.blood` draws it |
| `web`  | The styles, with the values of `packages/seven`, and the browser half of the web framework                                     |

`web/dom.js` is `blood-dom.min.js` from [blood-web](https://github.com/anomalyco/blood-web) at the revision that `package.blood` pins. `web/dom.LICENSE` is its license. Replace both files when the revision changes.

## Build and run

The pages need a `wasm-ld`. When it isn't in the `PATH`, `BLOOD_WASM_LD` says where it is.

```bash
services/braid-hub/tools/build.sh
blood build braid_hub.main -o braid-hub --release
./braid-hub --config hub.json --web services/braid-hub/web/dist serve
```

`hub.example.json` has every setting. Relative paths in it start at its own folder. Without `access`, people sign in with the key that `braid-hub --config hub.json key` prints. Without `runner.command`, the hub shows runs and can't start any. The token for `sharedServer` comes from the environment variable that `tokenEnv` names.

Only one hub should have `runner.command` for a runtime folder, because a real run deploys.

On Fly (`fly.toml`, deployed from the repository root with `fly deploy -c services/braid-hub/fly.toml --dockerfile services/braid-hub/Dockerfile .`), `tools/start-fly.sh` writes `hub.json` and clones the public GitHub repos that `BRAID_PUBLIC_REPOS` names. The gateway's `BRAID_KEY` comes from `braid-hub --config /data/hub.json agent add gateway --reads-only` there.

`tools/start.sh` starts it as a service, from a folder with the program, the built pages as `web`, and `hub.json`. It takes `BRAID_API_TOKEN` from the file that `BRAID_ENV_FILE` names.

## API

`POST /api/<operation>` with `Authorization: Bearer <key>` and a JSON body. Keys that only read can call `list_runs`, `get_run`, `get_run_log`, `list_repos`, `list_changes` and `get_change`. `packages/core/src/changes/braid.ts` reads it for the app. `GET /health` answers without a key.

## Test

```bash
blood test services/braid-hub/src/access_tests.blood
```

It covers who Cloudflare Access lets in. For the rest, run the hub with a `runner.command` that only writes logs, and use the pages.
