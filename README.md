# IB Role Selector for DeepSeek Harness

Use models managed by [Inference Brain](https://github.com/mgeldi/inference-brain) as the
**Orchestrator** and optional **Implementer** in a DeepSeek Harness Web conversation. Pick either
an Inference Brain role or a model directly. The picker reads context, vision, load state, and
available thinking levels from Inference Brain.

## Install

Use **DSH Web** with the stock Standard preset and run Inference Brain and DSH as
the same user on the same host. The plugin supports DSH
`>=0.2.3-alpha.3 <0.2.4-0 || >=0.3.0-alpha.1 <0.4.0-0`. Earlier builds use a
different Standard preset. Startup checks the services needed by the selector.

Install the same release on Linux, Windows 11 or macOS.

```sh
dsh plugin --profile web add "github:mgeldi/ib-dsh-roles#v0.2.0" --ignore-scripts
```

The [original v0.1.0 release](https://github.com/mgeldi/ib-dsh-roles/tree/v0.1.0)
remains available for DSH 0.2.3-alpha.3.

With the Inference Brain daemon and its local gateway running, start DSH Web with the
gateway token available to the DSH host. On Linux or macOS, use the following commands.

```sh
HERMESBRAIN_API_KEY="$(ib gateway token)" && export HERMESBRAIN_API_KEY
dsh web
```

On Windows 11, use PowerShell with a current system `curl.exe` that lists
`UnixSockets` in `curl.exe -V`. The plugin uses `whoami.exe` to derive IB's
per-user socket path and `curl.exe` to connect locally without a proxy.

```powershell
$env:HERMESBRAIN_API_KEY = ib gateway token
dsh web
```

Linux is tested with DSH Web. Windows and macOS support is experimental.
The macOS host needs a running IB daemon with its Unix socket. A browser on
another OS needs no host tools.

For a DSH service, provide the token as the `HERMESBRAIN_API_KEY` credential or service
environment variable and restart the DSH service. See the [Inference Brain gateway guide](https://github.com/mgeldi/inference-brain/blob/main/docs/integrations/openai-clients.md)
for token and gateway setup.

## Use it

The picker UI is currently in German.

1. Open a conversation with the **Standard** preset. Select **Inference Brain** in DSH's model picker.
2. Open **Rollen** in the composer. Choose an Orchestrator and,
   if you want to delegate, an Implementer.
3. Choose a thinking level for each role when one is offered, then apply. The last applied pair
   is also the default for new conversations that use Inference Brain.

The Orchestrator can use a separate Implementer or do the work itself. The plugin schedules one
delegated task at a time per conversation. Role changes apply to the next request in the same
conversation. Changing an IB role's target in Inference Brain updates routing on the next
catalog refresh. Thinking levels for local models appear when their runtime advertises them.

### Optional configuration

A custom Inference Brain socket can be set with `INFERENCE_BRAIN_SOCKET` on the DSH host.
Otherwise the plugin uses `$XDG_RUNTIME_DIR/inference-brain/control.sock`, falling back to
`/run/user/<uid>/inference-brain/control.sock`. The plugin reads the gateway address from IB.

Put extra cloud or OpenAI-compatible endpoints in `model-endpoints.yaml` in the DSH home.
Set `apiKeyRef` to a DSH credential or environment variable name. For example:

```yaml
version: 1
endpoints:
  - id: remote
    label: Remote endpoint
    protocol: openai-completions
    baseURL: https://api.example.invalid/v1
    apiKeyRef: REMOTE_API_KEY
    models:
      - id: remote-coder
        label: Remote Coder
        model: coder-v1
        context: 65536
        slots: [orchestrator, implementer]
```

Prompts and attachments for a role are sent to the endpoint selected for that role.
Inference Brain models follow IB's local gateway and model switching. Separate endpoints
use DSH's provider adapter.

### Existing custom profiles

A stock Web install configures IB routing and extends the Standard preset. If your profile
already runs `dsh-hermes-roles` and `dsh-profile-web-hermes`, migrate the existing overlay
instead of enabling both selectors. The new bundle retains the route IDs, role storage domain,
and child preset ID used by the local plugin. Custom presets need their own wiring for role
policy, serial delegation, and compaction. List those preset IDs in `compatiblePresets`
on the `hermes-roles` config row to opt them in.

Remove the bundle using `dsh plugin --profile web remove ib-dsh-roles`.

## Development

```sh
npm run build:client
DSH_HOST_ROOT=/path/to/installed/@deepseek-ai/dsh npm test
```

The tests use the stock DSH runtime, synthetic model data, and temporary sockets. The built
browser entry is checked in so GitHub installs do not need an install-time build. To test a
release tarball in a fresh Web profile, run `node test/public/wiring-smoke.mjs <tarball>` with
the matching `dsh` on your PATH, or set `DSH_BIN` to its location.

[Apache-2.0](LICENSE). See [third-party notices](THIRD-PARTY-NOTICES.md) for the adapted stock preset.
