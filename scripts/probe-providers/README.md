# Provider probe

A manual diagnostic, not part of CI. It sends the real planner and generator schemas through the
real provider adapters (built by `ProviderGate.createProvider` for a user-trusted custom profile)
to every local server configured in the environment:

| Server    | URL variable    | Model variable (optional) | Adapter           |
| --------- | --------------- | ------------------------- | ----------------- |
| LM Studio | `LMSTUDIO_URL`  | `LMSTUDIO_MODEL`          | OpenAI-compatible |
| llama.cpp | `LLAMACPP_URL`  | `LLAMACPP_MODEL`          | OpenAI-compatible |
| vLLM      | `VLLM_URL`      | `VLLM_MODEL`              | OpenAI-compatible |
| Ollama    | `OLLAMA_URL`    | `OLLAMA_MODEL`            | Ollama            |

OpenAI-compatible URLs may be given with or without `/v1` (for example
`http://127.0.0.1:1234/v1`). Without a model variable the first model the server lists is used.

```sh
LMSTUDIO_URL=http://127.0.0.1:1234 OLLAMA_URL=http://127.0.0.1:11434 pnpm probe:providers
```

One row per server is printed and the full results go to `results/<YYYY-MM-DD>.json`. The exit
code is 0 whenever the probe ran, whatever the servers answered.
