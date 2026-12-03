# Architecture

The CLI owns the interaction loop and local tool execution. Weave Router selects the model for each request.

```mermaid
flowchart LR
    Terminal["Terminal or JSON Lines"] --> Coordinator["Coordinator"]
    Coordinator --> Router["Weave Router"]
    Coordinator --> Workspace["Workspace tools and approvals"]
    Coordinator --> Queue["Subagent queue"]
    Queue --> Workers["Read-only subagents"]
    Workers --> Router
    Workers --> ReadTools["Read-only workspace tools"]
    Workers --> Coordinator
    Coordinator --> History["Local session history"]
```

| Module | Responsibility |
| --- | --- |
| [src/cli.ts](../src/cli.ts) | Startup, sign-in, workspace selection, and interactive or one-shot execution. |
| [src/terminal.tsx](../src/terminal.tsx) | Ink UI, composer, command picker, approvals, transcripts, and subagent navigation. |
| [src/session.ts](../src/session.ts) | Tool loop, cancellation, delegation scheduling, and turn usage. |
| [src/router.ts](../src/router.ts) | Streamed Messages API, routing headers, model catalog, and explicit model selection. |
| [src/tools.ts](../src/tools.ts) | Tool definitions and dispatch. |
| [src/workspace.ts](../src/workspace.ts), [src/sandbox.ts](../src/sandbox.ts) | Path and command execution boundaries. |
| [src/history.ts](../src/history.ts), [src/store.ts](../src/store.ts) | Bounded retained context and local session persistence. |

The coordinator chooses which investigations to delegate and passes a routing preference for each assignment. Subagents use separate Router threads and can explore with read-only tools. Up to eight run concurrently, with further assignments queued. The coordinator receives reports in assignment order and retains edit and command ownership.
