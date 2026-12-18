# Voice Clip Destination-Machine STT

## Problem & Goal

Users on Desktop/Web and iOS want to record a voice clip, hit Send immediately (with zero client-side transcription or wait), and have the thread's destination machine transcribe the clip locally (defaulting to Parakeet / the machine's selected local GGUF speech model) before delivering the transcript to the agent — across **every** provider and model (Claude Code, Codex, Antigravity, ACP, OpenCode, Cursor, Pi, Muse).

## Upstream Prior Art

Checked `pingdotgg/t3code` open/closed PRs and `upstream/main`:

- Upstream ships local server-side speech (`apps/server/src/speech/SpeechService.ts`, defaulting to `handy-computer/parakeet-unified-en-0.6b-gguf`) and raw audio recording for audio-capable models (`acceptsAudio`) via PRs `#54281`, `#54505`, `#55091`, and `#58229`.
- None of those transcribe sent voice-clip attachments on the destination machine before agent delivery or allow voice clips on non-audio models.

## Options Considered

1. **Gate inside the provider-turn outbox (`provider-turn.start` / `provider-turn.steer`)** — Rejected during pre-ask review: holding a `running` steer effect blocks approvals/questions (`runtime-request.respond`) and model changes on the thread, misses `provider-turn.restart`, and leaves a steer item marked `completed` on STT failure.
2. **Client-side STT before send** — Rejected: fails the core requirement that the client does zero STT and delegates transcription to the thread's destination machine.
3. **Hold run before provider dispatch + dedicated durable `voice-clip.transcribe` outbox lane** — Chosen.

## Decision

- **Per-device 3-way setting** (`VoiceRecordingMode`: `"dictate" | "voice-clip" | "raw-audio"` under **Settings → Voice → Voice recordings**), migrating cleanly from existing raw-audio flags so existing devices preserve prior behavior.
- **Zero SQLite migrations**: transcription state (`pending | completed | failed`, `transcript`, `errorCode`, `modelId`) lives on `ChatFileAttachment.transcription` (excluded from `AgentChatFileAttachment`) and `awaitingVoiceClipTranscription?: true` lives on `OrchestrationV2Run` JSON.
- **Server-owned state & durable lane**:
  - Intake sanitizes incoming clips centrally (only newly claimed valid voice-clip WAVs <= 50 MiB may enter `pending`; forged `completed`/`transcript` is stripped; `queued-run.edit` preserves server-owned state by attachment ID).
  - Idle sends enter `preparing` with `awaitingVoiceClipTranscription: true`; mid-turn sends (including `steer_active` / `restart_active`) park as `queued` with `awaitingVoiceClipTranscription: true` (preserving `steerWhenReadyRunId`) so Stop and approvals are never blocked.
  - A durable, replay-safe `voice-clip.transcribe` effect runs on its own concurrency-1 `"voice"` lane (exempt from per-thread SQL blocking like `thread-title.generate`).
  - `SpeechService.transcribeVoiceClip` waits cooperatively on busy/download state and auto-downloads the machine's selected local model (default Parakeet) only when the sender holds `settings:write`.
  - On completion, `voice-clip.transcription.settle` rewrites `message.text` (preserving `Ultrathink:` prefix and user prose), updates `fleet-index.sqlite` cleanly, triggers initial run-1 thread titling (respecting `titleRenamed`), and releases the run (`preparing → starting` or `queued` release / `queued-message.promote-to-steer`).
  - Voice-clip WAVs are stripped at the two provider-input choke points (`ProviderTurnStartService`, `ProviderTurnControlService`) and missed-run replay so every model receives the finalized transcript rather than raw WAV.
  - Failures stay visible on the audio chip with a localized message and **Retry** (`voice-clip.retry`).

## Implementation

- **Contracts & shared**: `packages/contracts/src/chatAttachment.ts`, `environment.ts`, `orchestrationV2.ts`; `packages/shared/src/speech.ts`.
- **Server**: `apps/server/src/mtalk/voice/VoiceClipTranscriber.ts`, `sanitizeAttachments.ts`; `apps/server/src/speech/SpeechService.ts`; `apps/server/src/orchestration-v2/{CommandPolicy,EffectOutbox,EffectWorker,Orchestrator,ProviderRuntimeRecoveryService,ProviderTurnControlService,ProviderTurnStartService,ThreadImportService,ThreadManagementService,ThreadMessageIntake,runtimeLayer}.ts`; `apps/server/src/server.ts`, `ws.ts`, `environment/ServerEnvironment.ts`, `mtalk/fleet/FleetIndexer.ts`.
- **Client runtime & Web/Desktop**: `packages/client-runtime/src/voice-input/voiceClip.ts`, `operations/commands.ts`, `state/threadCommands.ts`; `apps/web/src/speech/{voiceConsent,voiceInputSession,useEnvironmentSpeechInput}.ts`; `apps/web/src/components/settings/{VoiceSettingsPanel,settingsSearch}.tsx`; `apps/web/src/components/chat/{ChatComposer,VoiceClipTranscriptionStatus,TimelineUserMessageRow,QueuedRunsControl,chatViewSend,useComposerSend,useQueuedRunEdit}.tsx`.
- **Mobile**: `apps/mobile/src/persistence/mobile-preferences.ts`; `apps/mobile/src/features/voice-input/VoiceInputProvider.tsx`; `apps/mobile/src/features/settings/{SettingsVoiceRouteScreen,settings-search}.tsx`; `apps/mobile/src/features/threads/{ThreadComposer,VoiceClipTranscriptionStatus,ThreadFeed,ThreadQueueControl}.tsx`; `apps/mobile/src/state/{thread-outbox-model,threadOutboxDelivery,use-thread-composer-state}.ts`; `apps/mobile/src/lib/attachmentUpload.ts`.
