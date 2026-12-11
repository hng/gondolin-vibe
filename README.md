# gondolin-vibe

Run [Mistral Vibe](https://github.com/mistralai/mistral-vibe) and all of its tools inside a [Gondolin](https://github.com/earendil-works/gondolin) micro-VM.

The agent's `read_file`, `write_file`, `edit`, `grep` and `bash` calls run in the guest, not on your machine. It sees a normal Vibe install; every command and file operation happens in the sandbox. The directory you start in is mounted at `/workspace`, so its edits land on your host; anything it writes elsewhere in the guest filesystem is discarded when the VM exits, apart from the host directories you add with `--mount`.

Inspired by the [Gondolin extension for pi](https://github.com/earendil-works/pi/tree/c4031cfac9e6cea7141c73dc2548c5c2eef301fd/packages/coding-agent/examples/extensions/gondolin), which sandboxes pi's built-in tools the same way.

Your skills, plugins and `config.toml` cross into the VM — read-only, plus a session store kept on your host. `.env`, `hooks.toml` and host session history stay out of the guest.

Experimental (0.1.0): behaviour and options may still change.

## Requirements

- Node.js >= 22.19
- QEMU (`brew install qemu`) or the krun backend
- `uv` (https://astral.sh/uv) — fetches the Linux CPython and the Vibe wheel set
- To build the guest image: docker or podman, and `mke2fs` on PATH (`brew install e2fsprogs`)

## Install

```bash
npm install -g gondolin-vibe
gondolin-vibe --setup         # one-time, needs network
gondolin-vibe                 # run Vibe in a VM
```

From a checkout, install the working copy instead of the registry version:

```bash
npm install -g .               # global install (copies)
npm link                       # or: live link, edits apply immediately
```

`--setup` prepares a Linux runtime and a guest image under `~/.cache/gondolin-vibe`, logging each step. It skips anything already built, so re-running is cheap — but it does not refresh what is already there. See [Updating](#updating).

The Linux CPython archive is checked against the release's published `SHA256SUMS` before it is unpacked, and both the interpreter and the wheel set are installed into a staging directory and swapped into place, so a failed or interrupted run cannot masquerade as a finished one.

## Usage

```bash
# credentials come from the environment, not the macOS keychain
export MISTRAL_API_KEY=...

# interactive TUI, in a VM
gondolin-vibe

# pass anything to vibe
gondolin-vibe -p "run the test suite and fix what fails"
gondolin-vibe --resume

# work on another project
gondolin-vibe --workspace ~/src/other

# plus a second directory, read-only, and a checkout shadowing a subdirectory
gondolin-vibe --mount ~/src/shared:ro --mount ~/src/lib:/workspace/vendor

# without starting Vibe: probe the guest, or show the invocation
gondolin-vibe --check
gondolin-vibe --print-cmd
```

Anything the wrapper does not recognise, and everything after `--`, is passed to `vibe` unchanged.

## Options

| Option | Meaning | Default |
|---|---|---|
| `--workspace DIR` | host directory mounted at `/workspace` | current directory |
| `--mount HOST[:GUEST][:ro]` | also mount a host directory; `GUEST` defaults to `/mnt/<name>`, is absolute, and a path under `/workspace` shadows that subtree (repeatable) | |
| `--vibe-home DIR` | host Vibe home to read config, skills and plugins from | `$VIBE_HOME` or `~/.vibe` |
| `--no-vibe-home` | share nothing from the host Vibe home | |
| `--no-config` | do not share `config.toml` | shared |
| `--writable-skills` | share skills read-write | read-only |
| `--writable-plugins` | share plugins read-write | read-only |
| `--sessions DIR` | session store to use | per project, under the runtime |
| `--shared-sessions` | one session store for every project | per project |
| `--ephemeral-sessions` | no session store; history dies with the VM | off |
| `--no-trust` | do not pass `--trust` for `/workspace` | trusted |
| `--image REF` | Gondolin guest image | `ubuntu-base:latest` |
| `--memory SIZE` | VM memory | `4G` |
| `--cpus N` | VM CPUs | `4` |
| `--rootfs-size SIZE` | guest root disk | `8G` |
| `--runtime DIR` | prepared Linux runtime | `~/.cache/gondolin-vibe` |
| `--net-hosts LIST` | comma-separated egress allowlist | all hosts |
| `--setup` | prepare the runtime and guest image, then exit | |
| `--check` | boot the guest and print what it sees, then exit | |
| `--print-cmd` | print image, mounts, env and argv as JSON, then exit (credential values replaced by `<redacted>`) | |
| `-h`, `--help` | usage | |

## What the VM can see

| Guest path | Host source | Mode |
|---|---|---|
| `/workspace` | the directory you start in | read-write |
| `/mnt/<name>`, or the `--mount` guest path | extra host directories from `--mount` | read-write, or read-only with `:ro` |
| `~/.vibe/config.toml` | your `config.toml`, read at startup | in memory |
| `~/.vibe/AGENTS.md` | the sandbox notice the wrapper writes | in memory |
| `~/.vibe/skills` | host skills | read-only |
| `~/.vibe/plugins` | installed plugins | read-only |
| `~/.agents/skills` | shared Agent Skills | read-only |
| `~/.vibe/logs` | VM session store | read-write |

- Nothing else from your Vibe home crosses. The guest's `HOME` is `/root` with its own guest-local `~/.vibe`, so caches, history and `vibehistory` die with the VM.
- `config.toml` is read once at startup and served in memory, because Gondolin cannot mount a single file. Guest writes to it never reach your host.
- `~/.vibe/AGENTS.md` is written by the wrapper, never read from your host. Vibe has no hook that can rewrite its system prompt, but it renders this file into the prompt as user-level instructions — so that is where the agent is told it runs in a VM, that `/workspace` is your directory mounted in, and that everything else is scratch space. It is written even with `--no-vibe-home` and `--no-config`, since it comes from the wrapper rather than from your Vibe home.
- `hooks.toml` is not shared on purpose: hooks are host tooling that does not exist in the guest.
- `--trust` is passed for `/workspace`, so the project's own `.vibe/config.toml`, skills and hooks load inside the VM.
- Extra `--mount` paths are listed in the sandbox notice too, so the agent knows which of them are your files and which are read-only.
- The guest root disk is copy-on-write: changes outside `/workspace`, the read-only mounts and the session store are discarded when Vibe exits.

## What isolation covers

- The guest cannot read `~/.vibe/.env`, `hooks.toml` or any host session history, and cannot write anything in your Vibe home.
- Credentials come from the environment, not the macOS keychain, which the guest does not have. Export `MISTRAL_API_KEY` before launching; the wrapper forwards `*_API_KEY`, `*_TOKEN`, `*_SECRET` and `VIBE_ACTIVE_MODEL`, and drops Vibe's internal variables. `--print-cmd` prints that environment with the forwarded values replaced by `<redacted>`, so its output is safe to paste into an issue.
- Egress is open by default. Restrict it with `--net-hosts api.mistral.ai,github.com,pypi.org`.
- For keys that never enter the VM, Gondolin's HTTP layer terminates TLS and holds the real value host-side, substituting placeholders in the guest (its `createHttpHooks`).

## Sessions

VM sessions use their own store, never `~/.vibe/logs`:

```
~/.cache/gondolin-vibe/sessions/<project>-<hash>/    # one store per project root
```

`-c` and `/sessions` therefore stay per project, and you resume them with `gondolin-vibe --resume`. Host and VM history never see each other. `--shared-sessions` trades the split for a single store; `--ephemeral-sessions` keeps nothing on disk.

## Updating

`--setup` skips whatever already exists, so updating is explicit:

| To update | Run |
|---|---|
| the npm package only | `npm i -g gondolin-vibe@latest` |
| Mistral Vibe itself | `rm -rf ~/.cache/gondolin-vibe/site && gondolin-vibe --setup` |
| the Linux CPython | `rm -rf ~/.cache/gondolin-vibe/python && gondolin-vibe --setup` |
| the guest rootfs (base OS updates) | free the image tag, e.g. `gondolin image tag ubuntu-base:latest ubuntu-base:prev`, then `gondolin-vibe --setup` |

- Do not delete `~/.cache/gondolin-vibe` as a shortcut: the session store lives inside it, so you would lose every VM session. Removing `site/` drops only the wheel set and removing `python/` drops only the interpreter; the shims are rewritten on the next `--setup`.
- Vibe cannot be updated from inside a session — the runtime is mounted read-only and the guest disk is discarded on exit, so it has to happen on the host.
- Which Vibe you are running: `gondolin-vibe --version`, which reaches `vibe --version` in the guest. `--check` instead reports the guest OS and CPython.
- Resuming after an update works because history is host-side, subject to Vibe's own session-format compatibility between versions.
- Relocation: `GONDOLIN_VIBE_RUNTIME`, `GONDOLIN_VIBE_IMAGE` and `GONDOLIN_VIBE_OCI_BASE` override the defaults. A different runtime also means different sessions.
- Pinning (optional): `GONDOLIN_VIBE_PBS_RELEASE` and `GONDOLIN_VIBE_VERSION` pin the downloads. Both float to the newest upstream release by default, and the CPython archive is checksum-verified against its release either way.

## Limitations

- No browser sign-in flow: OAuth on the host needs the browser and a loopback callback the guest cannot reach. Use an API key.
- The guest cannot read the macOS keychain.
- Host `/sessions` does not list VM sessions; resume them with `gondolin-vibe --resume`.
- Clipboard integration (OSC 52 / `pbcopy`) and some terminal integrations are untested in the guest; `Ctrl+V` image paste is macOS-host-only.
- `MCP servers` declared in your shared `config.toml` are forwarded as configuration, but their commands usually do not exist in the guest, so they report connection failures at startup. Use `--no-config` to avoid the noise.
- First boot after `gondolin-vibe --setup` starts QEMU; later boots are fast (about 100 ms for the Alpine base image in testing).

## Troubleshooting

- `no Vibe runtime at <dir> - run gondolin-vibe --setup first` — `--setup` has not run, or the runtime was deleted.
- `checksum mismatch for <asset>` — the downloaded CPython archive does not match the release's `SHA256SUMS`. Re-run `--setup`; if it keeps failing, do not proceed, because either the download or the release itself is suspect.
- `no python-build-standalone asset for ...` or `unexpected archive layout: no python/ in ...` — upstream changed how its archives are named or packed. Pin a known-good release with `GONDOLIN_VIBE_PBS_RELEASE=<tag>`.
- `needs mke2fs (e2fsprogs) on PATH` — `brew install e2fsprogs`, or run inside `nix shell nixpkgs#e2fsprogs -c ...`.
- `needs docker or podman` while building the image — install one, or import a prebuilt image with `gondolin image import`.
- `Invalid API key` — credentials reach the guest only through the environment; the keychain is not available.
- Anything unexpected about mounts, skills, config or sessions — `gondolin-vibe --check` prints what the guest actually sees.

## Tested

macOS arm64 with QEMU and docker 27.4: the Ubuntu guest with glibc CPython, the TUI under a PTY, headless and real turns reaching the API, and isolation asserted from inside the guest. Sessions have not been exercised long enough to characterise performance or tool-call behaviour under load. Linux x86_64 is untested.

Why this is a launcher rather than a plugin, and how the mounts and entry-point shims are built, are documented in the header comments of `bin/gondolin-vibe.mjs` and `setup.mjs`.
