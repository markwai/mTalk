# Voice input

Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Transcripts land in your draft for review—nothing is sent to an agent until you submit.

## Send a recording

Choose how voice recordings behave under **Settings → Voice → Voice recordings** on this device:

- **Dictate into draft** (default): Transcribes into your draft for review before sending.
- **Send voice clips**: Records a clip for any model and sends the audio straight to the thread's destination machine, which transcribes it locally (auto-downloading its selected speech model, Parakeet by default, if not yet installed) before running the turn.
- **Send raw audio**: Records a message for a model that accepts audio and skips transcription and transcript cleanup.

In either recording mode, press **Send** while recording to stop and send in one step, or press **Stop** to review, remove, or add text before sending. Once sent, the recording stays in the thread for playback.

Dictation still applies to non-composer editors (such as citation or PR comments), and in **Send raw audio** mode models that don't advertise audio support fall back to dictation. You can also attach an existing `.wav` file.

- Codex sends audio to models that advertise audio input.
- [Antigravity](./providers-antigravity.md#skills-and-attachments) supports WAV and other audio formats up to 20 MiB per file.
- [ACP Registry and local ACP agents](./providers-acp.md) that advertise audio prompts receive up to 10 MiB of WAV audio per message. Other files remain available by path.

## Choose where audio goes

These destinations apply to dictation. With **Raw audio**, the WAV can upload to the thread’s environment as soon as it’s attached. The agent receives it when you send the message.

- **Web and desktop**: When Velo runs on the computer you are using (the desktop app, or a browser on `localhost`), the first microphone press picks that computer, downloads its speech model once, and keeps your audio there. Anywhere else, dictation waits until you choose a destination in **Settings → Voice → Transcribe with**, which is also where you change it:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and Velo requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep Velo open while dictating on Android.
  - **Parakeet on iPhone and iPad**: Under **Settings → Voice → Method on this device**, download **Parakeet v3** (about 480 MB, iOS 18+, 25 European languages detected automatically) to transcribe on the device without Apple Speech. Keep the app open until the download finishes; an interrupted download shows **Resume**. Text appears after you finish, and audio never leaves the device. Devices with less than 4 GB of memory can't run it, and some older 4 GB models run it more slowly.
  - The mic stays in every text box that supports dictation. If the destination you chose can't be used right now (an environment is offline, or Parakeet isn't downloaded), tapping it tells you why instead of switching engines.

## Where settings live

To hide the microphone and disable the shortcut, open **Settings → Voice**. On web and desktop, set **Transcribe with** to **Off** and set **Voice recordings** to **Dictate into draft**. If you choose **Send voice clips** or **Send raw audio**, you can still record for supported targets. On mobile, turning off **Enable dictation** disables all modes. Read aloud stays available.

**Settings → Voice** shows what most people change: **Transcribe with**, the model in use (with a **Download** button if it isn't on disk yet), **Language**, **Your dictionary**, **Clean up transcripts**, and **Voice recordings**. Everything else is under **Advanced**: Microphone, Recognition, Models, the project dictionary, and cleanup options. Settings search opens **Advanced** for you.

## Set up a local transcription model

The **Model** line downloads the selected model. To pick another, open **Advanced → Models**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced → Recognition**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (transcribes while you record so the text is ready sooner; turn it off if your machine falls behind).
- **Unload now** in **Advanced → Recognition** frees the loaded model from memory while the engine is idle. The model stays downloaded and selected. Hovering over or focusing the microphone, or returning to a mobile composer, can load it again before you record. Choose **Immediately** to skip automatic preloading.

## Dictate and shortcuts

- You can keep typing, paste text, or mention files in the chat composer while you dictate. Cancelling dictation keeps your edits.
- Press the microphone button or `mod+shift+d` to start (`Esc` discards; max recording length: **5 minutes**). While you record, the microphone becomes **Stop**: press it or the shortcut again to put the transcript in your draft without sending.
- Configure tap vs. hold behavior in **Settings → Voice → Advanced → Dictation shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- Pressing **Send** (or Save/Comment/Submit) while recording finishes transcription and submits automatically.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment under **Advanced → Dictionary** (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices—Velo uses the first connected device in the list. On web and desktop the list is in **Settings → Voice → Advanced → Microphone**; on mobile it is in **Settings → Voice**.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.
